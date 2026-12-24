import { afterEach, describe, expect, it } from 'vitest';
import { clearJwksCacheForTests } from '../src/worker/auth';
import {
  buildEncKeysJson,
  createTestHarness,
  createTestPng,
  createTestRsaAuthority,
  generateRandomKeyBase64,
  type TestHarness,
} from './helpers/testEnv';

let harness: TestHarness | null = null;

afterEach(async () => {
  if (harness) {
    await harness.dispose();
    harness = null;
  }
});

describe('Authentication, fail-closed config, cross-account isolation & encryption security', () => {
  it('fails closed when Access, SUPER_ADMIN_EMAIL, APP_ORIGIN, or encryption secret is missing or invalid', async () => {
    harness = await createTestHarness();
    const adminToken = await harness.issueAccessToken({
      sub: 'sub-super-admin',
      email: harness.superAdminEmail,
    });

    const cases: Array<{ name: string; envOverride: Record<string, string>; expectedStatus: number; code: string }> = [
      { name: 'missing ACCESS_TEAM_DOMAIN', envOverride: { ACCESS_TEAM_DOMAIN: '' }, expectedStatus: 503, code: 'AUTH_NOT_CONFIGURED' },
      { name: 'missing ACCESS_AUD', envOverride: { ACCESS_AUD: '' }, expectedStatus: 503, code: 'AUTH_NOT_CONFIGURED' },
      { name: 'missing SUPER_ADMIN_EMAIL', envOverride: { SUPER_ADMIN_EMAIL: '' }, expectedStatus: 503, code: 'AUTH_NOT_CONFIGURED' },
      { name: 'invalid SUPER_ADMIN_EMAIL', envOverride: { SUPER_ADMIN_EMAIL: 'not-an-email' }, expectedStatus: 503, code: 'AUTH_CONFIG_INVALID' },
      { name: 'invalid ACCESS_TEAM_DOMAIN', envOverride: { ACCESS_TEAM_DOMAIN: 'localhost' }, expectedStatus: 503, code: 'AUTH_CONFIG_INVALID' },
      { name: 'missing CLIP_ENC_KEYS', envOverride: { CLIP_ENC_KEYS: '' }, expectedStatus: 503, code: 'ENCRYPTION_NOT_CONFIGURED' },
      { name: 'invalid CLIP_ENC_KEYS', envOverride: { CLIP_ENC_KEYS: 'not-a-32-byte-key' }, expectedStatus: 503, code: 'ENCRYPTION_CONFIG_INVALID' },
      { name: 'missing APP_ORIGIN', envOverride: { APP_ORIGIN: '' }, expectedStatus: 503, code: 'ORIGIN_CONFIG_INVALID' },
    ];

    for (const tc of cases) {
      const adminRes = await harness.adminRequest('/admin/api/session', {
        accessToken: adminToken,
        envOverride: tc.envOverride,
      });
      expect(adminRes.status, `${tc.name} (admin)`).toBe(tc.expectedStatus);
      expect(((await adminRes.json()) as { error: { code: string } }).error.code, tc.name).toBe(tc.code);

      const userRes = await harness.sessionRequest('/api/v1/session', {
        envOverride: tc.envOverride,
      });
      expect(userRes.status, `${tc.name} (user)`).toBe(tc.expectedStatus);
    }

    // Wrong / unprotected host origin rejected
    const wrongHostRes = await harness.adminRequest('/admin/api/session', {
      accessToken: adminToken,
      urlOriginOverride: 'https://clip-bridge.workers.dev',
      origin: null,
    });
    expect(wrongHostRes.status).toBe(403);
    expect(((await wrongHostRes.json()) as { error: { code: string } }).error.code).toBe(
      'ORIGIN_HOST_MISMATCH',
    );
  });

  it('strictly verifies Cloudflare Access JWT on /admin/api/* and rejects non-admin emails or session cookies', async () => {
    harness = await createTestHarness();
    const alice = await harness.createUserAndLogin({ email: 'alice@example.com' });

    // Missing Access token on /admin/api/* (even with valid user session cookie!)
    const cookieOnlyAdmin = await harness.sessionRequest('/admin/api/overview', {
      cookie: alice.cookie,
    });
    expect(cookieOnlyAdmin.status).toBe(401);

    const nowSec = Math.floor(harness.nowMs / 1000);

    // Expired Access JWT
    const expiredToken = await harness.issueAccessToken({
      sub: 'sub-super-admin',
      email: harness.superAdminEmail,
      iat: nowSec - 7200,
      exp: nowSec - 100,
    });
    expect((await harness.adminRequest('/admin/api/session', { accessToken: expiredToken })).status).toBe(401);

    // Wrong issuer
    const wrongIss = await harness.authority.signJwt({
      iss: 'https://attacker.cloudflareaccess.com',
      aud: [harness.aud],
      sub: 'sub-super-admin',
      email: harness.superAdminEmail,
      iat: nowSec - 10,
      exp: nowSec + 3600,
    });
    expect((await harness.adminRequest('/admin/api/session', { accessToken: wrongIss })).status).toBe(401);

    // Wrong audience
    const wrongAud = await harness.authority.signJwt({
      iss: harness.issuer,
      aud: ['other-aud'],
      sub: 'sub-super-admin',
      email: harness.superAdminEmail,
      iat: nowSec - 10,
      exp: nowSec + 3600,
    });
    expect((await harness.adminRequest('/admin/api/session', { accessToken: wrongAud })).status).toBe(401);

    // Tampered signature
    const rogueAuthority = await createTestRsaAuthority(harness.authority.kid);
    const rogueToken = await rogueAuthority.signJwt({
      iss: harness.issuer,
      aud: [harness.aud],
      sub: 'sub-super-admin',
      email: harness.superAdminEmail,
      iat: nowSec - 10,
      exp: nowSec + 3600,
    });
    expect((await harness.adminRequest('/admin/api/session', { accessToken: rogueToken })).status).toBe(401);

    // alg: none downgrade
    const noneAlg = await harness.authority.signJwt(
      {
        iss: harness.issuer,
        aud: [harness.aud],
        sub: 'sub-super-admin',
        email: harness.superAdminEmail,
        iat: nowSec - 10,
        exp: nowSec + 3600,
      },
      { alg: 'none' },
    );
    expect((await harness.adminRequest('/admin/api/session', { accessToken: noneAlg })).status).toBe(401);

    // Valid Access JWT for a NON-super-admin email -> 403 ADMIN_FORBIDDEN
    const nonAdminToken = await harness.issueAccessToken({
      sub: 'sub-bob-access',
      email: 'bob@example.com',
    });
    const nonAdminRes = await harness.adminRequest('/admin/api/session', {
      accessToken: nonAdminToken,
    });
    expect(nonAdminRes.status).toBe(403);
    expect(((await nonAdminRes.json()) as { error: { code: string } }).error.code).toBe('ADMIN_FORBIDDEN');

    // Public self-registration endpoint is disabled
    const regRes = await harness.sessionRequest('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@example.com', password: 'Password!2026Strong' }),
    });
    expect(regRes.status).toBe(403);
  });

  it('prevents account takeover when super-admin email identity is recreated with a different Access subject', async () => {
    harness = await createTestHarness();

    const ownerOld = await harness.issueAccessToken({
      sub: 'sub-owner-original',
      email: harness.superAdminEmail,
    });
    const s1 = await harness.getAdminSession(ownerOld);
    expect(s1.status).toBe(200);

    // Recreated Access identity with same email but new subject must NOT take over old account
    const ownerRecreated = await harness.issueAccessToken({
      sub: 'sub-owner-recreated',
      email: harness.superAdminEmail,
    });
    const conflictRes = await harness.adminRequest('/admin/api/session', {
      accessToken: ownerRecreated,
    });
    expect(conflictRes.status).toBe(403);
    expect(((await conflictRes.json()) as { error: { code: string } }).error.code).toBe(
      'IDENTITY_CONFLICT',
    );
  });

  it('does not depend on legacy ALLOWED_EMAILS for ordinary users and strictly isolates User A and User B', async () => {
    // Even if legacy ALLOWED_EMAILS only lists owner@example.com, admin-created alice & bob work!
    harness = await createTestHarness({ ALLOWED_EMAILS: 'owner@example.com' });

    const alice = await harness.createUserAndLogin({ email: 'alice@example.com' });
    const bob = await harness.createUserAndLogin({ email: 'bob@example.com' });

    const createTextRes = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: alice.cookie,
      csrfToken: alice.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Alice 私有 SQL: SELECT 1;',
        deviceAlias: 'Alice-Mac',
        ttlSeconds: 86400,
        idempotencyKey: 'idem-alice-text-01',
      }),
    });
    expect(createTextRes.status).toBe(201);
    const textClipId = ((await createTextRes.json()) as { clip: { id: string } }).clip.id;

    const form = new FormData();
    form.append('image', new Blob([createTestPng(120, 80)], { type: 'image/png' }), 'shot.png');
    form.append('thumbnail', new Blob([createTestPng(40, 27)], { type: 'image/png' }), 'thumb.png');
    form.append('deviceAlias', 'Alice-Mac');
    form.append('ttlSeconds', '86400');
    form.append('idempotencyKey', 'idem-alice-img-01');

    const createImgRes = await harness.sessionRequest('/api/v1/clips/image', {
      method: 'POST',
      cookie: alice.cookie,
      csrfToken: alice.csrfToken,
      body: form,
    });
    expect(createImgRes.status).toBe(201);
    const imgClipId = ((await createImgRes.json()) as { clip: { id: string } }).clip.id;

    // Bob lists clips -> empty
    const listB = await harness.sessionRequest('/api/v1/clips', { cookie: bob.cookie });
    expect(listB.status).toBe(200);
    expect(((await listB.json()) as { items: unknown[] }).items).toHaveLength(0);

    // Bob probing Alice's clips gets identical 404 as unknown clip
    const fakeId = 'clp_0123456789abcdef0123456789abcdef';
    const bOnFake = await harness.sessionRequest(`/api/v1/clips/${fakeId}`, { cookie: bob.cookie });
    const bOnAliceText = await harness.sessionRequest(`/api/v1/clips/${textClipId}`, { cookie: bob.cookie });
    const bOnAliceImg = await harness.sessionRequest(`/api/v1/clips/${imgClipId}`, { cookie: bob.cookie });
    const bOnAliceThumb = await harness.sessionRequest(`/api/v1/clips/${imgClipId}/thumb`, { cookie: bob.cookie });
    const bOnAliceFullImg = await harness.sessionRequest(`/api/v1/clips/${imgClipId}/image`, { cookie: bob.cookie });
    const bDeleteAlice = await harness.sessionRequest(`/api/v1/clips/${textClipId}`, {
      method: 'DELETE',
      cookie: bob.cookie,
      csrfToken: bob.csrfToken,
    });

    const fakeBody = await bOnFake.text();
    expect(bOnFake.status).toBe(404);
    expect(bOnAliceText.status).toBe(404);
    expect(await bOnAliceText.text()).toBe(fakeBody);
    expect(bOnAliceImg.status).toBe(404);
    expect(bOnAliceThumb.status).toBe(404);
    expect(bOnAliceFullImg.status).toBe(404);
    expect(bDeleteAlice.status).toBe(404);

    // Unauthenticated direct image request -> 401
    expect((await harness.sessionRequest(`/api/v1/clips/${imgClipId}/image`, {})).status).toBe(401);

    // Alice reads own image with strict security headers
    const aReadImg = await harness.sessionRequest(`/api/v1/clips/${imgClipId}/image`, { cookie: alice.cookie });
    expect(aReadImg.status).toBe(200);
    expect(aReadImg.headers.get('Content-Type')).toBe('image/png');
    expect(aReadImg.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(aReadImg.headers.get('X-Frame-Options')).toBe('DENY');
    expect(aReadImg.headers.get('Cache-Control')).toContain('no-store');
    expect(aReadImg.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(aReadImg.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('enforces Origin, Sec-Fetch-Site, CSRF scope binding, and rejects CORS preflight', async () => {
    harness = await createTestHarness();
    const alice = await harness.createUserAndLogin({ email: 'alice@example.com' });
    const bob = await harness.createUserAndLogin({ email: 'bob@example.com' });
    const adminSess = await harness.getAdminSession();

    const payload = JSON.stringify({
      text: 'hello',
      deviceAlias: 'Dev',
      ttlSeconds: 3600,
      idempotencyKey: 'idem-csrf-01',
    });

    // Missing Origin
    expect(
      (
        await harness.sessionRequest('/api/v1/clips/text', {
          method: 'POST',
          cookie: alice.cookie,
          csrfToken: alice.csrfToken,
          origin: null,
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Cross-origin Origin
    expect(
      (
        await harness.sessionRequest('/api/v1/clips/text', {
          method: 'POST',
          cookie: alice.cookie,
          csrfToken: alice.csrfToken,
          origin: 'https://evil.example.org',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Cross-site Sec-Fetch-Site
    expect(
      (
        await harness.sessionRequest('/api/v1/clips/text', {
          method: 'POST',
          cookie: alice.cookie,
          csrfToken: alice.csrfToken,
          secFetchSite: 'cross-site',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Missing CSRF token
    expect(
      (
        await harness.sessionRequest('/api/v1/clips/text', {
          method: 'POST',
          cookie: alice.cookie,
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Bob's CSRF token on Alice's session
    expect(
      (
        await harness.sessionRequest('/api/v1/clips/text', {
          method: 'POST',
          cookie: alice.cookie,
          csrfToken: bob.csrfToken,
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Session CSRF token cannot be reused on admin mutations
    expect(
      (
        await harness.adminRequest('/admin/api/users', {
          method: 'POST',
          accessToken: adminSess.accessToken,
          csrfToken: alice.csrfToken,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'c@example.com', temporaryPassword: 'StrongTemp!2026' }),
        })
      ).status,
    ).toBe(403);

    // OPTIONS preflight rejected
    const optRes = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'OPTIONS',
      cookie: alice.cookie,
    });
    expect(optRes.status).toBe(405);
    expect(optRes.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('encrypts blobs with AES-GCM + AAD binding, supports versioned key rotation, and emits zero sensitive logs', async () => {
    const keyV1 = generateRandomKeyBase64();
    const keyV2 = generateRandomKeyBase64();
    harness = await createTestHarness({ CLIP_ENC_KEYS: keyV1 });

    const alice = await harness.createUserAndLogin({
      email: 'alice@example.com',
      newPassword: 'SuperSecretUserPass!2026',
    });

    const secretMarker = 'CONFIDENTIAL_PLAIN_TEXT_CHECK_998877';
    const create1 = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: alice.cookie,
      csrfToken: alice.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: secretMarker,
        deviceAlias: 'MacBook',
        ttlSeconds: 3600,
        idempotencyKey: 'idem-enc-v1',
      }),
    });
    expect(create1.status).toBe(201);
    const clip1Id = ((await create1.json()) as { clip: { id: string } }).clip.id;

    // Raw DB stores ciphertext only, and user password is a PBKDF2 hash (not plaintext)
    const blobRow = await harness.db
      .prepare('SELECT key_version, nonce, ciphertext FROM clip_blobs WHERE clip_id = ?1')
      .bind(clip1Id)
      .first<{ key_version: string; nonce: number[]; ciphertext: number[] }>();
    expect(blobRow?.key_version).toBe('v1');
    expect(blobRow?.nonce.length).toBe(12);
    expect(Buffer.from(blobRow!.ciphertext).toString('utf8')).not.toContain(secretMarker);

    const userRow = await harness.db
      .prepare('SELECT password_hash FROM users WHERE id = ?1')
      .bind(alice.userId)
      .first<{ password_hash: string }>();
    expect(userRow?.password_hash.startsWith('pbkdf2_sha256$50000$')).toBe(true);
    expect(userRow?.password_hash).not.toContain('SuperSecretUserPass!2026');

    // Rotate encryption key to v2 while retaining v1
    harness.env = {
      ...harness.env,
      CLIP_ENC_KEYS: buildEncKeysJson('v2', { v1: keyV1, v2: keyV2 }),
    };

    const read1 = await harness.sessionRequest(`/api/v1/clips/${clip1Id}`, { cookie: alice.cookie });
    expect(read1.status).toBe(200);
    expect(((await read1.json()) as { clip: { text: string } }).clip.text).toBe(secretMarker);

    const create2 = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: alice.cookie,
      csrfToken: alice.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Rotated v2 payload',
        deviceAlias: 'MacBook',
        ttlSeconds: 3600,
        idempotencyKey: 'idem-enc-v2',
      }),
    });
    expect(create2.status).toBe(201);
    const clip2Id = ((await create2.json()) as { clip: { id: string } }).clip.id;
    const blobRow2 = await harness.db
      .prepare('SELECT key_version FROM clip_blobs WHERE clip_id = ?1')
      .bind(clip2Id)
      .first<{ key_version: string }>();
    expect(blobRow2?.key_version).toBe('v2');

    // Tampering with expires_at breaks AAD check
    await harness.db
      .prepare('UPDATE clips SET expires_at = expires_at + 60000 WHERE id = ?1')
      .bind(clip1Id)
      .run();
    const tamperedRead = await harness.sessionRequest(`/api/v1/clips/${clip1Id}`, { cookie: alice.cookie });
    expect(tamperedRead.status).toBe(500);
    expect(((await tamperedRead.json()) as { error: { code: string } }).error.code).toBe('DECRYPTION_FAILED');

    // Zero sensitive data in structured logs
    const serializedLogs = JSON.stringify(harness.logs);
    expect(serializedLogs).not.toContain(secretMarker);
    expect(serializedLogs).not.toContain('SuperSecretUserPass!2026');
    expect(serializedLogs).not.toContain(alice.cookie);
    expect(serializedLogs).not.toContain(keyV1);
    expect(serializedLogs).not.toContain(keyV2);
  });

  it('refreshes JWKS when Access rotates signing keys with a new kid', async () => {
    harness = await createTestHarness();
    clearJwksCacheForTests();
    const tokenV1 = await harness.issueAccessToken({
      sub: 'sub-super-admin',
      email: harness.superAdminEmail,
    });
    expect((await harness.adminRequest('/admin/api/session', { accessToken: tokenV1 })).status).toBe(200);
    expect(harness.jwksFetchCount).toBe(1);

    harness.nowMs += 10_000;
    const rotatedAuthority = await createTestRsaAuthority('kid-v2');
    harness.jwksKeys = [harness.authority.publicJwk, rotatedAuthority.publicJwk];
    const nowSec = Math.floor(harness.nowMs / 1000);
    const tokenV2 = await rotatedAuthority.signJwt({
      iss: harness.issuer,
      aud: [harness.aud],
      sub: 'sub-super-admin',
      email: harness.superAdminEmail,
      iat: nowSec - 5,
      exp: nowSec + 3600,
    });

    const res = await harness.adminRequest('/admin/api/session', { accessToken: tokenV2 });
    expect(res.status).toBe(200);
    expect(harness.jwksFetchCount).toBe(2);
  });
});
