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
  it('fails closed when Access auth or encryption secret is missing or invalid', async () => {
    harness = await createTestHarness();
    const token = await harness.issueUserToken({ sub: 'sub-alice', email: 'alice@example.com' });

    const cases: Array<{ name: string; envOverride: Record<string, string>; expectedStatus: number; code: string }> = [
      { name: 'missing APP_ORIGIN', envOverride: { APP_ORIGIN: '' }, expectedStatus: 503, code: 'ORIGIN_CONFIG_INVALID' },
      { name: 'insecure APP_ORIGIN', envOverride: { APP_ORIGIN: 'http://clip.example.com' }, expectedStatus: 503, code: 'ORIGIN_CONFIG_INVALID' },
      { name: 'missing ACCESS_TEAM_DOMAIN', envOverride: { ACCESS_TEAM_DOMAIN: '' }, expectedStatus: 503, code: 'AUTH_NOT_CONFIGURED' },
      { name: 'missing ACCESS_AUD', envOverride: { ACCESS_AUD: '' }, expectedStatus: 503, code: 'AUTH_NOT_CONFIGURED' },
      { name: 'invalid ACCESS_TEAM_DOMAIN', envOverride: { ACCESS_TEAM_DOMAIN: 'localhost' }, expectedStatus: 503, code: 'AUTH_CONFIG_INVALID' },
      { name: 'missing CLIP_ENC_KEYS', envOverride: { CLIP_ENC_KEYS: '' }, expectedStatus: 503, code: 'ENCRYPTION_NOT_CONFIGURED' },
      { name: 'invalid CLIP_ENC_KEYS', envOverride: { CLIP_ENC_KEYS: 'not-a-32-byte-key' }, expectedStatus: 503, code: 'ENCRYPTION_CONFIG_INVALID' },
    ];

    for (const tc of cases) {
      const res = await harness.authedRequest('/api/v1/session', {
        token,
        envOverride: tc.envOverride,
      });
      expect(res.status, tc.name).toBe(tc.expectedStatus);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code, tc.name).toBe(tc.code);
    }

    // Wrong / unprotected host origin must be rejected when APP_ORIGIN is set
    const wrongHostRes = await harness.authedRequest('/api/v1/session', {
      token,
      urlOriginOverride: 'https://clip-bridge.workers.dev',
      origin: null,
    });
    expect(wrongHostRes.status).toBe(403);
    expect(((await wrongHostRes.json()) as { error: { code: string } }).error.code).toBe(
      'ORIGIN_HOST_MISMATCH',
    );
  });

  it('rejects missing, expired, tampered, wrong-issuer, wrong-audience, and alg-downgraded JWTs', async () => {
    harness = await createTestHarness();

    // Missing token
    const noToken = await harness.authedRequest('/api/v1/session', { token: '' });
    expect(noToken.status).toBe(401);

    // Expired token
    const nowSec = Math.floor(harness.nowMs / 1000);
    const expiredToken = await harness.issueUserToken({
      sub: 'sub-alice',
      email: 'alice@example.com',
      iat: nowSec - 7200,
      exp: nowSec - 100,
    });
    expect((await harness.authedRequest('/api/v1/session', { token: expiredToken })).status).toBe(401);

    // Wrong issuer
    const wrongIss = await harness.authority.signJwt({
      iss: 'https://attacker.cloudflareaccess.com',
      aud: [harness.aud],
      sub: 'sub-alice',
      email: 'alice@example.com',
      iat: nowSec - 10,
      exp: nowSec + 3600,
    });
    expect((await harness.authedRequest('/api/v1/session', { token: wrongIss })).status).toBe(401);

    // Wrong audience
    const wrongAud = await harness.authority.signJwt({
      iss: harness.issuer,
      aud: ['other-aud'],
      sub: 'sub-alice',
      email: 'alice@example.com',
      iat: nowSec - 10,
      exp: nowSec + 3600,
    });
    expect((await harness.authedRequest('/api/v1/session', { token: wrongAud })).status).toBe(401);

    // Tampered signature (signed by different RSA key)
    const rogueAuthority = await createTestRsaAuthority(harness.authority.kid);
    const rogueToken = await rogueAuthority.signJwt({
      iss: harness.issuer,
      aud: [harness.aud],
      sub: 'sub-alice',
      email: 'alice@example.com',
      iat: nowSec - 10,
      exp: nowSec + 3600,
    });
    expect((await harness.authedRequest('/api/v1/session', { token: rogueToken })).status).toBe(401);

    // alg: none downgrade
    const noneAlg = await harness.authority.signJwt(
      {
        iss: harness.issuer,
        aud: [harness.aud],
        sub: 'sub-alice',
        email: 'alice@example.com',
        iat: nowSec - 10,
        exp: nowSec + 3600,
      },
      { alg: 'none' },
    );
    expect((await harness.authedRequest('/api/v1/session', { token: noneAlg })).status).toBe(401);

    // Defense-in-depth ALLOWED_EMAILS check
    const validBob = await harness.issueUserToken({ sub: 'sub-bob', email: 'bob@example.com' });
    const allowlistBlocked = await harness.authedRequest('/api/v1/session', {
      token: validBob,
      envOverride: { ALLOWED_EMAILS: 'alice@example.com' },
    });
    expect(allowlistBlocked.status).toBe(403);
  });

  it('prevents account takeover when an email identity is recreated with a new subject', async () => {
    harness = await createTestHarness();

    const aliceOld = await harness.issueUserToken({ sub: 'sub-alice-original', email: 'alice@example.com' });
    const s1 = await harness.getSessionAndCsrf(aliceOld);
    expect(s1.status).toBe(200);

    // Recreated identity with same email but new Access subject must NOT take over old account
    const aliceRecreated = await harness.issueUserToken({ sub: 'sub-alice-recreated', email: 'alice@example.com' });
    const conflictRes = await harness.authedRequest('/api/v1/session', { token: aliceRecreated });
    expect(conflictRes.status).toBe(403);
    expect(((await conflictRes.json()) as { error: { code: string } }).error.code).toBe(
      'IDENTITY_CONFLICT',
    );

    // Existing subject presenting a different email must also be rejected
    const subjectChangedEmail = await harness.issueUserToken({
      sub: 'sub-alice-original',
      email: 'other@example.com',
    });
    const mismatchRes = await harness.authedRequest('/api/v1/session', { token: subjectChangedEmail });
    expect(mismatchRes.status).toBe(403);
    expect(((await mismatchRes.json()) as { error: { code: string } }).error.code).toBe(
      'IDENTITY_MISMATCH',
    );
  });

  it('strictly isolates User A and User B across list, detail, thumb, image, and delete with identical 404s', async () => {
    harness = await createTestHarness();

    const tokenA = await harness.issueUserToken({ sub: 'sub-a', email: 'alice@example.com' });
    const tokenB = await harness.issueUserToken({ sub: 'sub-b', email: 'bob@example.com' });
    const sessionA = await harness.getSessionAndCsrf(tokenA);
    const sessionB = await harness.getSessionAndCsrf(tokenB);

    // User A creates a text clip and an image clip
    const createTextRes = await harness.authedRequest('/api/v1/clips/text', {
      method: 'POST',
      token: tokenA,
      csrfToken: sessionA.csrfToken,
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

    const createImgRes = await harness.authedRequest('/api/v1/clips/image', {
      method: 'POST',
      token: tokenA,
      csrfToken: sessionA.csrfToken,
      body: form,
    });
    expect(createImgRes.status).toBe(201);
    const imgClipId = ((await createImgRes.json()) as { clip: { id: string } }).clip.id;

    // User B lists clips -> must be empty
    const listB = await harness.authedRequest('/api/v1/clips', { token: tokenB });
    expect(listB.status).toBe(200);
    expect(((await listB.json()) as { items: unknown[] }).items).toHaveLength(0);

    // User B tries to read A's text detail, image detail, thumb, image binary, and delete
    const fakeId = 'clp_0123456789abcdef0123456789abcdef';
    const bOnFake = await harness.authedRequest(`/api/v1/clips/${fakeId}`, { token: tokenB });
    const bOnAliceText = await harness.authedRequest(`/api/v1/clips/${textClipId}`, { token: tokenB });
    const bOnAliceImg = await harness.authedRequest(`/api/v1/clips/${imgClipId}`, { token: tokenB });
    const bOnAliceThumb = await harness.authedRequest(`/api/v1/clips/${imgClipId}/thumb`, { token: tokenB });
    const bOnAliceFullImg = await harness.authedRequest(`/api/v1/clips/${imgClipId}/image`, { token: tokenB });
    const bDeleteAlice = await harness.authedRequest(`/api/v1/clips/${textClipId}`, {
      method: 'DELETE',
      token: tokenB,
      csrfToken: sessionB.csrfToken,
    });

    const fakeBody = await bOnFake.text();
    expect(bOnFake.status).toBe(404);
    expect(bOnAliceText.status).toBe(404);
    expect(await bOnAliceText.text()).toBe(fakeBody); // Identical response for unknown vs other user's clip!
    expect(bOnAliceImg.status).toBe(404);
    expect(bOnAliceThumb.status).toBe(404);
    expect(bOnAliceFullImg.status).toBe(404);
    expect(bDeleteAlice.status).toBe(404);

    // Unauthenticated direct image request must be rejected (401)
    const anonImg = await harness.authedRequest(`/api/v1/clips/${imgClipId}/image`, { token: '' });
    expect(anonImg.status).toBe(401);

    // User A can still read both clips cleanly and receives strict security headers
    const aReadImg = await harness.authedRequest(`/api/v1/clips/${imgClipId}/image`, { token: tokenA });
    expect(aReadImg.status).toBe(200);
    expect(aReadImg.headers.get('Content-Type')).toBe('image/png');
    expect(aReadImg.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(aReadImg.headers.get('X-Frame-Options')).toBe('DENY');
    expect(aReadImg.headers.get('Cache-Control')).toContain('no-store');
    expect(aReadImg.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(aReadImg.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('enforces Origin, Sec-Fetch-Site, CSRF binding, and rejects CORS preflight', async () => {
    harness = await createTestHarness();
    const tokenA = await harness.issueUserToken({ sub: 'sub-a', email: 'alice@example.com' });
    const tokenB = await harness.issueUserToken({ sub: 'sub-b', email: 'bob@example.com' });
    const sessionA = await harness.getSessionAndCsrf(tokenA);
    const sessionB = await harness.getSessionAndCsrf(tokenB);

    const payload = JSON.stringify({
      text: 'hello',
      deviceAlias: 'Dev',
      ttlSeconds: 3600,
      idempotencyKey: 'idem-csrf-01',
    });

    // Missing Origin
    expect(
      (
        await harness.authedRequest('/api/v1/clips/text', {
          method: 'POST',
          token: tokenA,
          csrfToken: sessionA.csrfToken,
          origin: null,
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Cross-origin Origin
    expect(
      (
        await harness.authedRequest('/api/v1/clips/text', {
          method: 'POST',
          token: tokenA,
          csrfToken: sessionA.csrfToken,
          origin: 'https://evil.example.org',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Cross-site Sec-Fetch-Site
    expect(
      (
        await harness.authedRequest('/api/v1/clips/text', {
          method: 'POST',
          token: tokenA,
          csrfToken: sessionA.csrfToken,
          secFetchSite: 'cross-site',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Missing CSRF token
    expect(
      (
        await harness.authedRequest('/api/v1/clips/text', {
          method: 'POST',
          token: tokenA,
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // User B's CSRF token used with User A's session
    expect(
      (
        await harness.authedRequest('/api/v1/clips/text', {
          method: 'POST',
          token: tokenA,
          csrfToken: sessionB.csrfToken,
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // OPTIONS preflight rejected without CORS allow headers
    const optRes = await harness.authedRequest('/api/v1/clips/text', {
      method: 'OPTIONS',
      token: tokenA,
    });
    expect(optRes.status).toBe(405);
    expect(optRes.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('encrypts blobs with AES-GCM + AAD binding, supports versioned key rotation, and emits zero sensitive logs', async () => {
    const keyV1 = generateRandomKeyBase64();
    const keyV2 = generateRandomKeyBase64();
    // First deploy using single raw base64 key (automatically treated as v1)
    harness = await createTestHarness({ CLIP_ENC_KEYS: keyV1 });

    const token = await harness.issueUserToken({ sub: 'sub-a', email: 'alice@example.com' });
    const session = await harness.getSessionAndCsrf(token);

    const secretMarker = 'CONFIDENTIAL_PLAIN_TEXT_CHECK_998877';
    const create1 = await harness.authedRequest('/api/v1/clips/text', {
      method: 'POST',
      token,
      csrfToken: session.csrfToken,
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

    // Verify raw D1 database does NOT contain plaintext
    const blobRow = await harness.db
      .prepare('SELECT key_version, nonce, ciphertext FROM clip_blobs WHERE clip_id = ?1')
      .bind(clip1Id)
      .first<{ key_version: string; nonce: number[]; ciphertext: number[] }>();
    expect(blobRow).not.toBeNull();
    expect(blobRow!.key_version).toBe('v1');
    expect(blobRow!.nonce.length).toBe(12);
    const cipherAscii = Buffer.from(blobRow!.ciphertext).toString('utf8');
    expect(cipherAscii).not.toContain(secretMarker);

    // Rotate encryption key to v2 while retaining v1 for existing clips
    harness.env = {
      ...harness.env,
      CLIP_ENC_KEYS: buildEncKeysJson('v2', { v1: keyV1, v2: keyV2 }),
    };

    // Old clip encrypted under v1 is still readable!
    const read1 = await harness.authedRequest(`/api/v1/clips/${clip1Id}`, { token });
    expect(read1.status).toBe(200);
    expect(((await read1.json()) as { clip: { text: string } }).clip.text).toBe(secretMarker);

    // New clip encrypts under v2 (even with existing v1-signed CSRF token!)
    const create2 = await harness.authedRequest('/api/v1/clips/text', {
      method: 'POST',
      token,
      csrfToken: session.csrfToken,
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

    // Tampering with expires_at in DB breaks AAD integrity check on decrypt!
    await harness.db
      .prepare('UPDATE clips SET expires_at = expires_at + 60000 WHERE id = ?1')
      .bind(clip1Id)
      .run();
    const tamperedRead = await harness.authedRequest(`/api/v1/clips/${clip1Id}`, { token });
    expect(tamperedRead.status).toBe(500);
    expect(((await tamperedRead.json()) as { error: { code: string } }).error.code).toBe(
      'DECRYPTION_FAILED',
    );

    // Verify structured logs NEVER contain plaintext body, JWT, or encryption key
    const serializedLogs = JSON.stringify(harness.logs);
    expect(serializedLogs).not.toContain(secretMarker);
    expect(serializedLogs).not.toContain(token);
    expect(serializedLogs).not.toContain(keyV1);
    expect(serializedLogs).not.toContain(keyV2);
  });

  it('refreshes JWKS when Access rotates signing keys with a new kid', async () => {
    harness = await createTestHarness();
    clearJwksCacheForTests();
    const tokenV1 = await harness.issueUserToken({ sub: 'sub-a', email: 'alice@example.com' });
    expect((await harness.authedRequest('/api/v1/session', { token: tokenV1 })).status).toBe(200);
    expect(harness.jwksFetchCount).toBe(1);

    // Advance past min refresh gap and rotate Access signing key
    harness.nowMs += 10_000;
    const rotatedAuthority = await createTestRsaAuthority('kid-v2');
    harness.jwksKeys = [harness.authority.publicJwk, rotatedAuthority.publicJwk];
    const nowSec = Math.floor(harness.nowMs / 1000);
    const tokenV2 = await rotatedAuthority.signJwt({
      iss: harness.issuer,
      aud: [harness.aud],
      sub: 'sub-a',
      email: 'alice@example.com',
      iat: nowSec - 5,
      exp: nowSec + 3600,
    });

    const res = await harness.authedRequest('/api/v1/session', { token: tokenV2 });
    expect(res.status).toBe(200);
    expect(harness.jwksFetchCount).toBe(2);
  });
});
