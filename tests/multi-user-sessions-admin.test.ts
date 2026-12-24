import { createUserSession, changeOwnPasswordAtomic } from '../src/worker/repository';
import { afterEach, describe, expect, it } from 'vitest';
import { getKeyRing } from '../src/worker/crypto';
import {
  MIGRATION_0002_SQL,
  applyMigrationSql,
  createTestHarness,
  createTestPng,
  extractSetCookiePair,
  type TestHarness,
} from './helpers/testEnv';

const DAY_MS = 24 * 60 * 60 * 1000;

let harness: TestHarness | null = null;

afterEach(async () => {
  if (harness) {
    await harness.dispose();
    harness = null;
  }
});

describe('Multi-user sessions, sliding renewal, revocation, login rate limits, admin controls & v1->v2 upgrade', () => {
  it('enforces 7-day sliding idle renewal on real actions only, ignores background polling, and caps at 30 days', async () => {
    harness = await createTestHarness();
    const alice = await harness.createUserAndLogin({ email: 'alice@example.com' });

    // Session A: only background polls for 7 days -> must NOT renew, expires at Day 7 + 1s!
    const t0 = harness.nowMs;
    harness.nowMs = t0 + 5 * DAY_MS;

    const syncRes = await harness.sessionRequest('/api/v1/sync', { cookie: alice.cookie });
    expect(syncRes.status).toBe(200);
    expect(syncRes.headers.get('Set-Cookie')).toBeNull();

    const bgListRes = await harness.sessionRequest('/api/v1/clips', {
      cookie: alice.cookie,
      activity: 'background',
    });
    expect(bgListRes.status).toBe(200);
    expect(bgListRes.headers.get('Set-Cookie')).toBeNull();

    const sessCheckDay5 = (await (
      await harness.sessionRequest('/api/v1/session', { cookie: alice.cookie })
    ).json()) as { session: { idleExpiresAt: number; absoluteExpiresAt: number } };
    expect(sessCheckDay5.session.idleExpiresAt).toBe(t0 + 7 * DAY_MS);

    // Advance past 7 days idle -> expired!
    harness.nowMs = t0 + 7 * DAY_MS + 1000;
    const expiredRes = await harness.sessionRequest('/api/v1/sync', { cookie: alice.cookie });
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.headers.get('Set-Cookie')).toContain('Max-Age=0');

    // Session B: active interactive usage slides 7-day window forward up to 30-day hard cap
    const loginRes = await harness.sessionRequest('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'alice@example.com',
        password: 'UserPass!2026Changed',
        deviceAlias: 'Active-Mac',
      }),
    });
    expect(loginRes.status).toBe(200);
    const activeCookie = extractSetCookiePair(loginRes);
    const activeData = (await loginRes.json()) as { csrfToken: string; session: { createdAt: number; absoluteExpiresAt: number } };
    const startMs = activeData.session.createdAt;
    expect(activeData.session.absoluteExpiresAt).toBe(startMs + 30 * DAY_MS);

    // Jump forward in 5-day increments with real interactive actions -> stays alive up to Day 28!
    for (const day of [5, 10, 15, 20, 25, 28]) {
      harness.nowMs = startMs + day * DAY_MS;
      const interactiveRes = await harness.sessionRequest('/api/v1/clips', {
        cookie: activeCookie,
        activity: 'interactive',
      });
      expect(interactiveRes.status, `day ${day}`).toBe(200);
      expect(interactiveRes.headers.get('Set-Cookie'), `day ${day} refreshed cookie`).toContain('__Host-cb_session=');
    }

    // At Day 28, idleExpiresAt must be capped at startMs + 30d (NOT startMs + 35d!)
    const day28Sess = (await (
      await harness.sessionRequest('/api/v1/session', { cookie: activeCookie })
    ).json()) as { session: { idleExpiresAt: number; absoluteExpiresAt: number } };
    expect(day28Sess.session.idleExpiresAt).toBe(startMs + 30 * DAY_MS);

    // At Day 30 + 1s -> absolute max reached, session expires even though last active was 2 days ago!
    harness.nowMs = startMs + 30 * DAY_MS + 1000;
    const absExpired = await harness.sessionRequest('/api/v1/session', { cookie: activeCookie });
    expect(absExpired.status).toBe(401);
  });

  it('enforces forced first-time password change, immediate revocation on password change/disable/force-logout, and preserves clips on admin reset', async () => {
    harness = await createTestHarness();
    const admin = await harness.getAdminSession();

    // 1. Admin creates user Alice with temporary password
    const createRes = await harness.adminRequest('/admin/api/users', {
      method: 'POST',
      accessToken: admin.accessToken,
      csrfToken: admin.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'alice@example.com',
        temporaryPassword: 'TempInit!2026User',
        maxItems: 2,
        maxBytes: 2 * 1024 * 1024,
        defaultTtlSeconds: 600,
        maxTtlSeconds: 3600,
      }),
    });
    expect(createRes.status).toBe(201);
    const aliceId = ((await createRes.json()) as { user: { id: string } }).user.id;

    // 2. Alice logs in with temp password -> mustChangePassword=true blocks clipboard endpoints
    const login1 = await harness.sessionRequest('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'TempInit!2026User', deviceAlias: 'Dev-1' }),
    });
    expect(login1.status).toBe(200);
    const cookie1 = extractSetCookiePair(login1);
    const data1 = (await login1.json()) as { user: { mustChangePassword: boolean }; csrfToken: string };
    expect(data1.user.mustChangePassword).toBe(true);

    const blockedClips = await harness.sessionRequest('/api/v1/clips', { cookie: cookie1 });
    expect(blockedClips.status).toBe(403);
    expect(((await blockedClips.json()) as { error: { code: string } }).error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    // Alice changes password -> old cookie1 is immediately revoked, new cookie2 works!
    const changeRes = await harness.sessionRequest('/api/v1/auth/change-password', {
      method: 'POST',
      cookie: cookie1,
      csrfToken: data1.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: 'TempInit!2026User',
        newPassword: 'AliceOwn!2026Secret',
      }),
    });
    expect(changeRes.status).toBe(200);
    const cookie2 = extractSetCookiePair(changeRes);
    const data2 = (await changeRes.json()) as { user: { mustChangePassword: boolean }; csrfToken: string; session: { id: string } };
    expect(data2.user.mustChangePassword).toBe(false);
    expect((await harness.sessionRequest('/api/v1/session', { cookie: cookie1 })).status).toBe(401);

    // 3. Per-user TTL limit (maxTtlSeconds=3600) & quota (maxItems=2) enforced!
    const badTtl = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: cookie2,
      csrfToken: data2.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'too long ttl', deviceAlias: 'Dev-1', ttlSeconds: 86400, idempotencyKey: 'idem-ttl-bad' }),
    });
    expect(badTtl.status).toBe(400);
    expect(((await badTtl.json()) as { error: { code: string } }).error.code).toBe('TTL_EXCEEDS_USER_LIMIT');

    // Create 2 valid clips for Alice (text + image)
    expect(
      (
        await harness.sessionRequest('/api/v1/clips/text', {
          method: 'POST',
          cookie: cookie2,
          csrfToken: data2.csrfToken,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'Alice private secret note', deviceAlias: 'Dev-1', ttlSeconds: 3600, idempotencyKey: 'idem-a-1' }),
        })
      ).status,
    ).toBe(201);

    const imgForm = new FormData();
    imgForm.append('image', new Blob([createTestPng(40, 40)], { type: 'image/png' }), 'a.png');
    imgForm.append('thumbnail', new Blob([createTestPng(20, 20)], { type: 'image/png' }), 't.png');
    imgForm.append('deviceAlias', 'Dev-1');
    imgForm.append('ttlSeconds', '600');
    imgForm.append('idempotencyKey', 'idem-a-2');
    expect(
      (
        await harness.sessionRequest('/api/v1/clips/image', {
          method: 'POST',
          cookie: cookie2,
          csrfToken: data2.csrfToken,
          body: imgForm,
        })
      ).status,
    ).toBe(201);

    // 3rd clip hits Alice's custom maxItems=2 quota
    const overQuota = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: cookie2,
      csrfToken: data2.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '3rd clip', deviceAlias: 'Dev-1', ttlSeconds: 600, idempotencyKey: 'idem-a-3' }),
    });
    expect(overQuota.status).toBe(409);

    // 4. Alice logs in on a 2nd device; admin inspects sessions and revokes 2nd device only
    const loginDev2 = await harness.sessionRequest('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'AliceOwn!2026Secret', deviceAlias: 'Dev-2' }),
    });
    const cookieDev2 = extractSetCookiePair(loginDev2);
    const dev2SessionId = ((await loginDev2.json()) as { session: { id: string } }).session.id;

    const sessionsRes = await harness.adminRequest(`/admin/api/users/${aliceId}/sessions`, {
      accessToken: admin.accessToken,
    });
    expect(sessionsRes.status).toBe(200);
    const activeSessions = ((await sessionsRes.json()) as { sessions: Array<{ id: string; isActive: boolean }> }).sessions.filter(
      (s) => s.isActive,
    );
    expect(activeSessions).toHaveLength(2);

    const revokeDev2 = await harness.adminRequest(`/admin/api/users/${aliceId}/sessions/${dev2SessionId}`, {
      method: 'DELETE',
      accessToken: admin.accessToken,
      csrfToken: admin.csrfToken,
    });
    expect(revokeDev2.status).toBe(200);
    expect((await harness.sessionRequest('/api/v1/session', { cookie: cookieDev2 })).status).toBe(401);
    expect((await harness.sessionRequest('/api/v1/session', { cookie: cookie2 })).status).toBe(200);

    // 5. Admin disables Alice -> cookie2 immediately revoked, login rejected with generic 401
    const disableRes = await harness.adminRequest(`/admin/api/users/${aliceId}`, {
      method: 'PATCH',
      accessToken: admin.accessToken,
      csrfToken: admin.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(disableRes.status).toBe(200);
    expect((await harness.sessionRequest('/api/v1/session', { cookie: cookie2 })).status).toBe(401);

    const disabledLogin = await harness.sessionRequest('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'AliceOwn!2026Secret' }),
    });
    expect(disabledLogin.status).toBe(401);
    expect(((await disabledLogin.json()) as { error: { code: string } }).error.code).toBe('INVALID_CREDENTIALS');

    // Re-enable Alice, then admin resets Alice's password -> revokes sessions, forces password change, and PRESERVES historical clips!
    await harness.adminRequest(`/admin/api/users/${aliceId}`, {
      method: 'PATCH',
      accessToken: admin.accessToken,
      csrfToken: admin.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });

    const okReset = await harness.adminRequest(`/admin/api/users/${aliceId}/reset-password`, {
      method: 'POST',
      accessToken: admin.accessToken,
      csrfToken: admin.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ temporaryPassword: 'ResetTemp!2026New' }),
    });
    expect(okReset.status).toBe(200);

    // Logging in with reset temp password still blocks clips until password is changed
    const postResetLogin = await harness.sessionRequest('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'ResetTemp!2026New' }),
    });
    const prCookie1 = extractSetCookiePair(postResetLogin);
    const prCsrf1 = ((await postResetLogin.json()) as { csrfToken: string }).csrfToken;
    expect((await harness.sessionRequest('/api/v1/clips', { cookie: prCookie1 })).status).toBe(403);

    const prChange = await harness.sessionRequest('/api/v1/auth/change-password', {
      method: 'POST',
      cookie: prCookie1,
      csrfToken: prCsrf1,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'ResetTemp!2026New', newPassword: 'AliceFinal!2026Pass' }),
    });
    const prCookie2 = extractSetCookiePair(prChange);
    const listAfterReset = (await (
      await harness.sessionRequest('/api/v1/clips', { cookie: prCookie2 })
    ).json()) as { items: unknown[]; usage: { itemCount: number; totalBytes: number } };
    expect(listAfterReset.items).toHaveLength(2);
    expect(listAfterReset.usage.itemCount).toBe(2);
    expect(listAfterReset.usage.totalBytes).toBeGreaterThan(0);
  });

  it('prevents admin self-lockout, privilege escalation, and exposes no admin clip-browsing API', async () => {
    harness = await createTestHarness();
    const admin = await harness.getAdminSession();
    const alice = await harness.createUserAndLogin({ email: 'alice@example.com' });

    // Cannot disable super_admin
    const disableSelf = await harness.adminRequest(`/admin/api/users/${admin.adminId}`, {
      method: 'PATCH',
      accessToken: admin.accessToken,
      csrfToken: admin.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(disableSelf.status).toBe(400);
    expect(((await disableSelf.json()) as { error: { code: string } }).error.code).toBe(
      'CANNOT_DISABLE_SUPER_ADMIN',
    );

    // Cannot escalate Alice to super_admin
    const escalate = await harness.adminRequest(`/admin/api/users/${alice.userId}`, {
      method: 'PATCH',
      accessToken: admin.accessToken,
      csrfToken: admin.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'super_admin' }),
    });
    expect(escalate.status).toBe(400);
    expect(((await escalate.json()) as { error: { code: string } }).error.code).toBe(
      'ROLE_CHANGE_FORBIDDEN',
    );

    // Cannot create ordinary user with SUPER_ADMIN_EMAIL
    const dupSuper = await harness.adminRequest('/admin/api/users', {
      method: 'POST',
      accessToken: admin.accessToken,
      csrfToken: admin.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: harness.superAdminEmail,
        temporaryPassword: 'TempSuper!2026Pass',
      }),
    });
    expect(dupSuper.status).toBe(409);

    // Cannot reset super_admin via ordinary user reset-password
    const resetSuper = await harness.adminRequest(`/admin/api/users/${admin.adminId}/reset-password`, {
      method: 'POST',
      accessToken: admin.accessToken,
      csrfToken: admin.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ temporaryPassword: 'TempSuper!2026Pass' }),
    });
    expect(resetSuper.status).toBe(400);
    expect(((await resetSuper.json()) as { error: { code: string } }).error.code).toBe('USE_ADMIN_RECOVERY');

    // No admin endpoints exist to browse other users' clips
    expect(
      (await harness.adminRequest(`/admin/api/users/${alice.userId}/clips`, { accessToken: admin.accessToken })).status,
    ).toBe(404);
    expect(
      (await harness.adminRequest('/admin/api/clips', { accessToken: admin.accessToken })).status,
    ).toBe(404);
  });

  it('rate-limits failed logins and returns identical anti-enumeration errors', async () => {
    harness = await createTestHarness({ LOGIN_EMAIL_MAX_FAILS: '3', LOGIN_IP_MAX_FAILS: '10' });
    await harness.createUserAndLogin({ email: 'alice@example.com' });

    // Non-existent email vs wrong password return identical status + error body
    const nonExistent = await harness.sessionRequest('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.1' },
      body: JSON.stringify({ email: 'ghost@example.com', password: 'WrongPassword!123' }),
    });
    const wrongPass1 = await harness.sessionRequest('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.2' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'WrongPassword!123' }),
    });
    expect(nonExistent.status).toBe(401);
    expect(wrongPass1.status).toBe(401);
    expect(await nonExistent.text()).toBe(await wrongPass1.text());

    // 2 more failures trigger email rate limit (max=3)
    for (let i = 0; i < 2; i += 1) {
      const r = await harness.sessionRequest('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.2' },
        body: JSON.stringify({ email: 'alice@example.com', password: 'WrongPassword!123' }),
      });
      expect(r.status).toBe(401);
    }

    const lockedRes = await harness.sessionRequest('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.2' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'UserPass!2026Changed' }),
    });
    expect(lockedRes.status).toBe(429);
    expect(Number(lockedRes.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('upgrades a legacy 0001_init.sql database via 0002_multi_user.sql preserving owner user ID and encrypted historical clips', async () => {
    // 1. Start with ONLY 0001_init.sql (pre-upgrade production database state)
    harness = await createTestHarness({}, { applyV2Migration: false });
    const legacyUserId = 'usr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const legacyTextClipId = 'clp_11111111111111111111111111111111';
    const legacyImgClipId = 'clp_22222222222222222222222222222222';
    const createdAt = harness.nowMs - 60_000;
    const expiresAt = harness.nowMs + 86_400_000;

    // Seed legacy owner row & encrypted text + image clips using v1 AAD format
    const keyRing = getKeyRing(harness.env.CLIP_ENC_KEYS!);
    const legacyPlaintext = '历史数据回归：升级前保存的 SQL 与中文记录 ✅';
    const legacyTextBytes = new TextEncoder().encode(legacyPlaintext);
    const legacyPng = createTestPng(64, 48);
    const legacyThumb = createTestPng(32, 24);

    const encText = await keyRing.encryptBlob({
      plaintext: legacyTextBytes,
      userId: legacyUserId,
      clipId: legacyTextClipId,
      blobKind: 'text',
      expiresAt,
    });
    const encImg = await keyRing.encryptBlob({
      plaintext: legacyPng,
      userId: legacyUserId,
      clipId: legacyImgClipId,
      blobKind: 'image',
      expiresAt,
    });
    const encThumb = await keyRing.encryptBlob({
      plaintext: legacyThumb,
      userId: legacyUserId,
      clipId: legacyImgClipId,
      blobKind: 'thumb',
      expiresAt,
    });

    const totalPayload = legacyTextBytes.byteLength + legacyPng.byteLength + legacyThumb.byteLength;

    await harness.db.batch([
      harness.db
        .prepare(
          `INSERT INTO users (id, auth_issuer, auth_subject, email, revision, item_count, total_bytes, max_items, max_bytes, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, 5, 2, ?5, 100, 52428800, ?6, ?6)`,
        )
        .bind(legacyUserId, harness.issuer, 'sub-legacy-owner', harness.superAdminEmail, totalPayload, createdAt),
      harness.db
        .prepare('UPDATE site_stats SET total_items = 2, total_payload_bytes = ?1, updated_at = ?2 WHERE id = 1')
        .bind(totalPayload, createdAt),
      harness.db
        .prepare(
          `INSERT INTO clips (id, user_id, kind, device_alias, idempotency_key, payload_bytes, text_char_count, mime_type, ttl_seconds, created_at, expires_at)
           VALUES (?1, ?2, 'text', 'Old-Mac', 'idem-legacy-1', ?3, ?4, 'text/plain', 86400, ?5, ?6)`,
        )
        .bind(legacyTextClipId, legacyUserId, legacyTextBytes.byteLength, Array.from(legacyPlaintext).length, createdAt, expiresAt),
      harness.db
        .prepare(
          `INSERT INTO clip_blobs (clip_id, user_id, blob_kind, key_version, nonce, ciphertext)
           VALUES (?1, ?2, 'text', ?3, ?4, ?5)`,
        )
        .bind(legacyTextClipId, legacyUserId, encText.keyVersion, encText.nonce, encText.ciphertext),
      harness.db
        .prepare(
          `INSERT INTO clips (id, user_id, kind, device_alias, idempotency_key, payload_bytes, mime_type, image_width, image_height, image_bytes, thumb_mime_type, thumb_width, thumb_height, thumb_bytes, ttl_seconds, created_at, expires_at)
           VALUES (?1, ?2, 'image', 'Old-Mac', 'idem-legacy-2', ?3, 'image/png', 64, 48, ?4, 'image/png', 32, 24, ?5, 86400, ?6, ?7)`,
        )
        .bind(legacyImgClipId, legacyUserId, legacyPng.byteLength + legacyThumb.byteLength, legacyPng.byteLength, legacyThumb.byteLength, createdAt, expiresAt),
      harness.db
        .prepare(
          `INSERT INTO clip_blobs (clip_id, user_id, blob_kind, key_version, nonce, ciphertext)
           VALUES (?1, ?2, 'image', ?3, ?4, ?5)`,
        )
        .bind(legacyImgClipId, legacyUserId, encImg.keyVersion, encImg.nonce, encImg.ciphertext),
      harness.db
        .prepare(
          `INSERT INTO clip_blobs (clip_id, user_id, blob_kind, key_version, nonce, ciphertext)
           VALUES (?1, ?2, 'thumb', ?3, ?4, ?5)`,
        )
        .bind(legacyImgClipId, legacyUserId, encThumb.keyVersion, encThumb.nonce, encThumb.ciphertext),
    ]);

    // 2. Apply incremental migration 0002_multi_user.sql on top of populated v1 DB!
    await applyMigrationSql(harness.db, MIGRATION_0002_SQL);

    // 3. Same email with DIFFERENT Access subject MUST be rejected (no email-only takeover!)
    const rogueSubToken = await harness.issueAccessToken({
      sub: 'sub-different-subject',
      email: harness.superAdminEmail,
    });
    expect((await harness.adminRequest('/admin/api/session', { accessToken: rogueSubToken })).status).toBe(403);

    // 4. Genuine owner with original Access subject binds to exact legacy user ID & preserves all clips!
    const genuineToken = await harness.issueAccessToken({
      sub: 'sub-legacy-owner',
      email: harness.superAdminEmail,
    });
    const adminSess = await harness.getAdminSession(genuineToken);
    expect(adminSess.status).toBe(200);
    expect(adminSess.adminId).toBe(legacyUserId);

    // Set owner's personal password via Access recovery & sign in to personal space
    const recoverRes = await harness.adminRequest('/admin/api/recovery/password', {
      method: 'POST',
      accessToken: genuineToken,
      csrfToken: adminSess.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        newPassword: 'OwnerNewPass!2026',
        deviceAlias: 'Upgraded-Mac',
        signInToPersonalSpace: true,
      }),
    });
    expect(recoverRes.status).toBe(200);
    const ownerCookie = extractSetCookiePair(recoverRes);

    // Verify BOTH legacy text and legacy image clips decrypt cleanly with original data!
    const textDetail = await harness.sessionRequest(`/api/v1/clips/${legacyTextClipId}`, {
      cookie: ownerCookie,
    });
    expect(textDetail.status).toBe(200);
    expect(((await textDetail.json()) as { clip: { text: string } }).clip.text).toBe(legacyPlaintext);

    const imgBinary = await harness.sessionRequest(`/api/v1/clips/${legacyImgClipId}/image`, {
      cookie: ownerCookie,
    });
    expect(imgBinary.status).toBe(200);
    expect(new Uint8Array(await imgBinary.arrayBuffer())).toEqual(legacyPng);
  });
});

it('rejects stale login and revoked password-change requests at commit time', async () => {
  harness = await createTestHarness();
  const { userId } = await harness.createUserAndLogin({ email: 'race@example.com' });
  const db = harness.db;
  const row = await db.prepare('SELECT s.id, u.password_hash FROM users u JOIN user_sessions s ON u.id=s.user_id WHERE u.id=? AND s.revoked_at IS NULL').bind(userId).first<{id:string; password_hash:string}>();
  const params = { db, userId: userId as Parameters<typeof createUserSession>[0]['userId'], nowMs: harness.nowMs, deviceLabel: 'test', userAgent: 'test' };
  await expect(createUserSession({ ...params, expectedHash: 'stale' })).rejects.toMatchObject({ status: 401 });
  await db.prepare('UPDATE user_sessions SET revoked_at=? WHERE user_id=?').bind(harness.nowMs, userId).run();
  await expect(changeOwnPasswordAtomic({ ...params, sessionId: row!.id, expectedHash: row!.password_hash, newPasswordHash: 'unused' })).rejects.toMatchObject({ status: 401 });
  expect(await db.prepare('SELECT password_hash FROM users WHERE id=?').bind(userId).first('password_hash')).toBe(row!.password_hash);
  expect(await db.prepare('SELECT count(*) FROM user_sessions WHERE user_id=? AND revoked_at IS NULL').bind(userId).first('count(*)')).toBe(0);
});
