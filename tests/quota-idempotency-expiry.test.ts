import { afterEach, describe, expect, it } from 'vitest';
import { detectSuspectedSecrets } from '../src/client/secretGuard';
import { createTestHarness, createTestPng, type TestHarness } from './helpers/testEnv';

let harness: TestHarness | null = null;

afterEach(async () => {
  if (harness) {
    await harness.dispose();
    harness = null;
  }
});

describe('Idempotency, quotas, rate limits, expiry, cron cleanup & client secret guard', () => {
  it('handles idempotent replays without double counting and blocks resurrection after delete', async () => {
    harness = await createTestHarness({ RATE_LIMIT_PER_MINUTE: '2' });
    const user = await harness.createUserAndLogin({ email: 'idem@example.com' });

    const makeBody = (key: string, text: string) =>
      JSON.stringify({ text, deviceAlias: 'Mac', ttlSeconds: 3600, idempotencyKey: key });

    const [r1, r2] = await Promise.all([
      harness.sessionRequest('/api/v1/clips/text', {
        method: 'POST',
        cookie: user.cookie,
        csrfToken: user.csrfToken,
        headers: { 'Content-Type': 'application/json' },
        body: makeBody('idem-dup-001', 'SELECT * FROM demo;\n\tWHERE ok = 1; 🚀'),
      }),
      harness.sessionRequest('/api/v1/clips/text', {
        method: 'POST',
        cookie: user.cookie,
        csrfToken: user.csrfToken,
        headers: { 'Content-Type': 'application/json' },
        body: makeBody('idem-dup-001', 'SELECT * FROM demo;\n\tWHERE ok = 1; 🚀'),
      }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([200, 201]);
    const b1 = (await r1.json()) as { clip: { id: string } };
    const b2 = (await r2.json()) as { clip: { id: string } };
    expect(b1.clip.id).toBe(b2.clip.id);

    const r3 = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: makeBody('idem-unique-002', '第二条中文内容'),
    });
    expect(r3.status).toBe(201);

    const r4 = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: makeBody('idem-unique-003', '第三条触发限流'),
    });
    expect(r4.status).toBe(429);
    expect(Number(r4.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);

    const delRes = await harness.sessionRequest(`/api/v1/clips/${b1.clip.id}`, {
      method: 'DELETE',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
    });
    expect(delRes.status).toBe(200);

    const resurrectRes = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: makeBody('idem-dup-001', 'SELECT * FROM demo;\n\tWHERE ok = 1; 🚀'),
    });
    expect(resurrectRes.status).toBe(409);
    expect(((await resurrectRes.json()) as { error: { code: string } }).error.code).toBe(
      'CLIP_ALREADY_DELETED',
    );
  });

  it('enforces atomic per-user quotas under concurrency and preserves history until explicitly deleted', async () => {
    harness = await createTestHarness({
      USER_MAX_ITEMS: '2',
      RATE_LIMIT_PER_MINUTE: '20',
    });
    const user = await harness.createUserAndLogin({ email: 'quota@example.com', maxItems: 2 });

    const results = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        harness!.sessionRequest('/api/v1/clips/text', {
          method: 'POST',
          cookie: user.cookie,
          csrfToken: user.csrfToken,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: `clip-${i}`,
            deviceAlias: 'Dev',
            idempotencyKey: `idem-race-${i}`,
          }),
        }),
      ),
    );

    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(2);
    expect(statuses.filter((s) => s === 409)).toHaveLength(2);

    const clipCountRow = await harness.db.prepare('SELECT COUNT(*) AS cnt FROM clips').first<{ cnt: number }>();
    const blobCountRow = await harness.db.prepare('SELECT COUNT(*) AS cnt FROM clip_blobs').first<{ cnt: number }>();
    expect(clipCountRow?.cnt).toBe(2);
    expect(blobCountRow?.cnt).toBe(2);

    // Advancing past the legacy 24h TTL window does NOT auto-expire clips; quota remains full until deleted.
    harness.nowMs += 2 * 86_400_000;
    const listRes = await harness.sessionRequest('/api/v1/clips', { cookie: user.cookie });
    const listBody = (await listRes.json()) as { items: Array<{ id: string }> };
    expect(listBody.items).toHaveLength(2);

    const delRes = await harness.sessionRequest(`/api/v1/clips/${listBody.items[0]!.id}`, {
      method: 'DELETE',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
    });
    expect(delRes.status).toBe(200);

    const afterDeleteCreate = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'created-after-manual-delete',
        deviceAlias: 'Dev',
        idempotencyKey: 'idem-after-delete',
      }),
    });
    expect(afterDeleteCreate.status).toBe(201);
    const body = (await afterDeleteCreate.json()) as { usage: { itemCount: number } };
    expect(body.usage.itemCount).toBe(2);
  });

  it('retains clip history permanently across time and hourly cron housekeeping', async () => {
    harness = await createTestHarness();
    const user = await harness.createUserAndLogin({ email: 'exp@example.com' });

    const form = new FormData();
    form.append('image', new Blob([createTestPng(80, 60)], { type: 'image/png' }), 'a.png');
    form.append('thumbnail', new Blob([createTestPng(30, 22)], { type: 'image/png' }), 't.png');
    form.append('deviceAlias', 'Mac');
    form.append('idempotencyKey', 'idem-exp-img');

    const createRes = await harness.sessionRequest('/api/v1/clips/image', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      body: form,
    });
    expect(createRes.status).toBe(201);
    const clipId = ((await createRes.json()) as { clip: { id: string } }).clip.id;

    // Advance well past legacy TTL window (still within session validity)
    harness.nowMs += 2 * 86_400_000;

    const listRes = await harness.sessionRequest('/api/v1/clips', { cookie: user.cookie });
    expect(((await listRes.json()) as { items: unknown[] }).items).toHaveLength(1);
    expect((await harness.sessionRequest(`/api/v1/clips/${clipId}`, { cookie: user.cookie })).status).toBe(200);
    expect((await harness.sessionRequest(`/api/v1/clips/${clipId}/thumb`, { cookie: user.cookie })).status).toBe(200);
    expect((await harness.sessionRequest(`/api/v1/clips/${clipId}/image`, { cookie: user.cookie })).status).toBe(200);

    const cleanup = await harness.app.scheduled(harness.env);
    expect(cleanup.deletedCount).toBe(0);

    const blobsLeft = await harness.db.prepare('SELECT COUNT(*) AS cnt FROM clip_blobs').first<{ cnt: number }>();
    expect(blobsLeft?.cnt).toBe(2);

    const syncAfter = await harness.sessionRequest('/api/v1/sync', { cookie: user.cookie });
    const syncData = (await syncAfter.json()) as { usage: { itemCount: number; totalBytes: number } };
    expect(syncData.usage.itemCount).toBe(1);
    expect(syncData.usage.totalBytes).toBeGreaterThan(0);
  });

  it('degrades sync at 350 MB DB warning and blocks writes at 400 MB while keeping reads and deletes available', async () => {
    harness = await createTestHarness();
    const user = await harness.createUserAndLogin({ email: 'cap@example.com' });

    const createRes = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'existing record',
        deviceAlias: 'Mac',
        ttlSeconds: 3600,
        idempotencyKey: 'idem-pre-full',
      }),
    });
    expect(createRes.status).toBe(201);
    const clipId = ((await createRes.json()) as { clip: { id: string } }).clip.id;

    harness.dbSizeOverrideBytes = 355_000_000;
    const warnSync = (await (await harness.sessionRequest('/api/v1/sync', { cookie: user.cookie })).json()) as {
      siteStatus: { syncMode: string; writesAllowed: boolean; dbWarning: boolean };
    };
    expect(warnSync.siteStatus.syncMode).toBe('degraded');
    expect(warnSync.siteStatus.writesAllowed).toBe(true);
    expect(warnSync.siteStatus.dbWarning).toBe(true);

    harness.dbSizeOverrideBytes = 405_000_000;
    const stopSync = (await (await harness.sessionRequest('/api/v1/sync', { cookie: user.cookie })).json()) as {
      siteStatus: { syncMode: string; writesAllowed: boolean; dbWriteBlocked: boolean };
    };
    expect(stopSync.siteStatus.syncMode).toBe('manual_only');
    expect(stopSync.siteStatus.writesAllowed).toBe(false);
    expect(stopSync.siteStatus.dbWriteBlocked).toBe(true);

    const blockedWrite = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'blocked write',
        deviceAlias: 'Mac',
        ttlSeconds: 3600,
        idempotencyKey: 'idem-blocked-write',
      }),
    });
    expect(blockedWrite.status).toBe(507);

    expect((await harness.sessionRequest(`/api/v1/clips/${clipId}`, { cookie: user.cookie })).status).toBe(200);
    expect(
      (
        await harness.sessionRequest(`/api/v1/clips/${clipId}`, {
          method: 'DELETE',
          cookie: user.cookie,
          csrfToken: user.csrfToken,
        })
      ).status,
    ).toBe(200);
  });

  it('validates text constraints, cursor pagination, and clear-all confirmation', async () => {
    harness = await createTestHarness({ RATE_LIMIT_PER_MINUTE: '20' });
    const user = await harness.createUserAndLogin({ email: 'txt@example.com' });

    const blankRes = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '   \n\t  ', deviceAlias: 'Mac', ttlSeconds: 3600, idempotencyKey: 'idem-blank' }),
    });
    expect(blankRes.status).toBe(400);

    const oversizedRes = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'a'.repeat(65_537), deviceAlias: 'Mac', ttlSeconds: 3600, idempotencyKey: 'idem-big' }),
    });
    expect(oversizedRes.status).toBe(413);

    for (let i = 1; i <= 3; i += 1) {
      const res = await harness.sessionRequest('/api/v1/clips/text', {
        method: 'POST',
        cookie: user.cookie,
        csrfToken: user.csrfToken,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: `第 ${i} 条\n\tSELECT ${i};`,
          deviceAlias: 'Mac',
          ttlSeconds: 3600,
          idempotencyKey: `idem-page-${i}`,
        }),
      });
      expect(res.status).toBe(201);
    }

    const page1 = (await (await harness.sessionRequest('/api/v1/clips?limit=2', { cookie: user.cookie })).json()) as {
      items: Array<{ id: string; textPreview: string }>;
      nextCursor: string | null;
    };
    expect(page1.items).toHaveLength(2);
    expect(page1.items[0]!.textPreview).toContain('第 3 条');
    expect(page1.nextCursor).not.toBeNull();

    const page2 = (
      await (
        await harness.sessionRequest(`/api/v1/clips?limit=2&cursor=${page1.nextCursor}`, { cookie: user.cookie })
      ).json()
    ) as {
      items: Array<{ id: string; textPreview: string }>;
      nextCursor: string | null;
    };
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]!.textPreview).toContain('第 1 条');
    expect(page2.nextCursor).toBeNull();

    const badClear = await harness.sessionRequest('/api/v1/clips', {
      method: 'DELETE',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'WRONG' }),
    });
    expect(badClear.status).toBe(400);

    const okClear = await harness.sessionRequest('/api/v1/clips', {
      method: 'DELETE',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'CLEAR_ALL' }),
    });
    expect(okClear.status).toBe(200);
    expect(((await okClear.json()) as { deletedCount: number }).deletedCount).toBe(3);
  });

  it('detects suspected credentials locally without false positives on normal SQL/code', () => {
    expect(detectSuspectedSecrets('-----BEGIN OPENSSH PRIVATE KEY-----\nabc')).not.toHaveLength(0);
    expect(detectSuspectedSecrets('AKIAIOSFODNN7EXAMPLE')).not.toHaveLength(0);
    expect(detectSuspectedSecrets('ghp_1234567890abcdefghijklmnopqrstuvwxyz')).not.toHaveLength(0);
    expect(detectSuspectedSecrets('postgres://admin:supersecret99@db.internal:5432/app')).not.toHaveLength(0);
    expect(detectSuspectedSecrets('password = "myStrongPassword123"')).not.toHaveLength(0);

    expect(detectSuspectedSecrets('SELECT id, title FROM articles ORDER BY created_at DESC;')).toHaveLength(0);
    expect(detectSuspectedSecrets('今天下午 3 点核对图表数据，结果已更新。')).toHaveLength(0);
  });
});
