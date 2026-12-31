import { afterEach, describe, expect, it } from 'vitest';
import { LIMITS, fileChunkPlainBytes } from '../src/shared/constants';
import type { CreateClipResponse, FileUploadInitResponse, SessionResponse } from '../src/shared/types';
import { fileClipPrefix, sanitizeFileName } from '../src/worker/fileTransfer';
import { createTestHarness, type TestHarness } from './helpers/testEnv';

let harness: TestHarness | null = null;

afterEach(async () => {
  if (harness) {
    await harness.dispose();
    harness = null;
  }
});

function fileInitBody(key: string, bytes: Uint8Array, fileName = 'notes.txt') {
  return JSON.stringify({
    fileName,
    mimeType: 'text/plain',
    totalBytes: bytes.byteLength,
    deviceAlias: 'Mac',
    idempotencyKey: key,
  });
}

async function uploadFile(
  current: TestHarness,
  cookie: string,
  csrfToken: string,
  bytes: Uint8Array,
  key: string,
  fileName = 'notes.txt',
): Promise<CreateClipResponse> {
  const initRes = await current.sessionRequest('/api/v1/clips/file', {
    method: 'POST',
    cookie,
    csrfToken,
    headers: { 'Content-Type': 'application/json' },
    body: fileInitBody(key, bytes, fileName),
  });
  expect(initRes.status).toBe(201);
  const init = (await initRes.json()) as FileUploadInitResponse;
  expect(init.status).toBe('pending');
  expect(init.chunkCount).toBe(Math.ceil(bytes.byteLength / LIMITS.FILE_CHUNK_BYTES));

  for (let index = 0; index < init.chunkCount; index += 1) {
    const start = index * init.chunkSize;
    const size = fileChunkPlainBytes(bytes.byteLength, index, init.chunkSize);
    const chunk = bytes.subarray(start, start + size);
    const chunkRes = await current.sessionRequest(
      `/api/v1/clips/file/uploads/${init.uploadId}/chunks/${index}`,
      {
        method: 'PUT',
        cookie,
        csrfToken,
        headers: { 'Content-Type': 'application/octet-stream' },
        body: chunk,
      },
    );
    expect(chunkRes.status).toBe(201);
  }

  const done = await current.sessionRequest(`/api/v1/clips/file/uploads/${init.uploadId}/complete`, {
    method: 'POST',
    cookie,
    csrfToken,
  });
  expect(done.status).toBe(201);
  return (await done.json()) as CreateClipResponse;
}

describe('encrypted file transfer via R2', () => {
  it('stores ciphertext in R2, round-trips chunks, and isolates users', async () => {
    harness = await createTestHarness();
    const owner = await harness.createUserAndLogin({ email: 'files@example.com' });
    const other = await harness.createUserAndLogin({ email: 'other-files@example.com' });
    const payload = new TextEncoder().encode('hello file\n第二行');

    const created = await uploadFile(
      harness,
      owner.cookie,
      owner.csrfToken,
      payload,
      'file-roundtrip-01',
      '../secret/报告.txt',
    );
    expect(created.clip.kind).toBe('file');
    if (created.clip.kind !== 'file') return;
    expect(created.clip.fileName).toBe('报告.txt');
    expect(created.clip.payloadBytes).toBe(payload.byteLength);
    expect(created.clip.chunkSize).toBe(LIMITS.FILE_CHUNK_BYTES);
    expect(created.usage.totalBytes).toBe(payload.byteLength);

    const prefix = fileClipPrefix(owner.userId, created.clip.id);
    const listedR2 = await harness.files.list({ prefix });
    expect(listedR2.objects).toHaveLength(1);
    const stored = await harness.files.get(listedR2.objects[0]!.key);
    expect(stored).not.toBeNull();
    const ciphertext = new Uint8Array(await stored!.arrayBuffer());
    expect(ciphertext).not.toEqual(payload);

    const download = await harness.sessionRequest(`/api/v1/clips/${created.clip.id}/file/chunks/0`, {
      cookie: owner.cookie,
    });
    expect(download.status).toBe(200);
    expect(download.headers.get('Content-Type')).toContain('application/octet-stream');
    expect(download.headers.get('Content-Disposition')).toContain('attachment');
    expect(download.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(payload);

    const leaked = await harness.sessionRequest(`/api/v1/clips/${created.clip.id}/file/chunks/0`, {
      cookie: other.cookie,
    });
    expect(leaked.status).toBe(404);

    const listed = await harness.sessionRequest('/api/v1/clips?kind=file', { cookie: owner.cookie });
    expect(listed.status).toBe(200);
    const items = ((await listed.json()) as { items: Array<{ id: string; kind: string; fileName: string }> }).items;
    expect(items.map((item) => item.id)).toContain(created.clip.id);
    expect(items.find((item) => item.id === created.clip.id)?.fileName).toBe('报告.txt');

    const deleted = await harness.sessionRequest(`/api/v1/clips/${created.clip.id}`, {
      method: 'DELETE',
      cookie: owner.cookie,
      csrfToken: owner.csrfToken,
    });
    expect(deleted.status).toBe(200);
    expect((await harness.files.list({ prefix })).objects).toHaveLength(0);
  });

  it('rejects empty, non-number, and over-50MiB files before writing R2', async () => {
    harness = await createTestHarness();
    const user = await harness.createUserAndLogin({ email: 'limits@example.com', maxBytes: 1024 * 1024 });

    const empty = await harness.sessionRequest('/api/v1/clips/file', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'empty.txt',
        mimeType: 'text/plain',
        totalBytes: 0,
        deviceAlias: 'Mac',
        idempotencyKey: 'file-empty-01',
      }),
    });
    expect(empty.status).toBe(400);

    const boolSize = await harness.sessionRequest('/api/v1/clips/file', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'bool.txt',
        mimeType: 'text/plain',
        totalBytes: true,
        deviceAlias: 'Mac',
        idempotencyKey: 'file-bool-01',
      }),
    });
    expect(boolSize.status).toBe(400);

    const tooBig = await harness.sessionRequest('/api/v1/clips/file', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'big.bin',
        mimeType: 'application/octet-stream',
        totalBytes: LIMITS.FILE_MAX_BYTES + 1,
        deviceAlias: 'Mac',
        idempotencyKey: 'file-too-big-01',
      }),
    });
    expect(tooBig.status).toBe(413);

    const overQuota = await harness.sessionRequest('/api/v1/clips/file', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'over.bin',
        mimeType: 'application/octet-stream',
        totalBytes: 1024 * 1024 + 1,
        deviceAlias: 'Mac',
        idempotencyKey: 'file-over-quota-01',
      }),
    });
    expect(overQuota.status).toBe(409);
    expect(await harness.files.list()).toMatchObject({ objects: [] });
  });

  it('reassembles a file that spans two encrypted chunks', async () => {
    harness = await createTestHarness();
    const user = await harness.createUserAndLogin({ email: 'chunks@example.com' });
    const payload = new Uint8Array(LIMITS.FILE_CHUNK_BYTES + 17);
    payload[0] = 1;
    payload[LIMITS.FILE_CHUNK_BYTES] = 2;
    payload[payload.byteLength - 1] = 3;

    const created = await uploadFile(harness, user.cookie, user.csrfToken, payload, 'file-two-chunks-01', 'blob.bin');
    if (created.clip.kind !== 'file') throw new Error('expected file clip');
    expect(created.clip.chunkCount).toBe(2);

    const first = await harness.sessionRequest(`/api/v1/clips/${created.clip.id}/file/chunks/0`, {
      cookie: user.cookie,
    });
    const second = await harness.sessionRequest(`/api/v1/clips/${created.clip.id}/file/chunks/1`, {
      cookie: user.cookie,
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const joined = new Uint8Array(payload.byteLength);
    joined.set(new Uint8Array(await first.arrayBuffer()), 0);
    joined.set(new Uint8Array(await second.arrayBuffer()), LIMITS.FILE_CHUNK_BYTES);
    expect(joined).toEqual(payload);
  });

  it('survives concurrent duplicate chunk PUTs and concurrent complete calls without corrupting ciphertext', async () => {
    harness = await createTestHarness();
    const user = await harness.createUserAndLogin({ email: 'race@example.com' });
    const payload = new TextEncoder().encode('concurrent-chunk-and-complete-integrity-check');

    const initRes = await harness.sessionRequest('/api/v1/clips/file', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: fileInitBody('file-race-01', payload, 'race.txt'),
    });
    expect(initRes.status).toBe(201);
    const init = (await initRes.json()) as FileUploadInitResponse;

    // Concurrent PUT of the exact same chunk must not overwrite the winning R2 ciphertext.
    const [putA, putB] = await Promise.all([
      harness.sessionRequest(`/api/v1/clips/file/uploads/${init.uploadId}/chunks/0`, {
        method: 'PUT',
        cookie: user.cookie,
        csrfToken: user.csrfToken,
        headers: { 'Content-Type': 'application/octet-stream' },
        body: payload,
      }),
      harness.sessionRequest(`/api/v1/clips/file/uploads/${init.uploadId}/chunks/0`, {
        method: 'PUT',
        cookie: user.cookie,
        csrfToken: user.csrfToken,
        headers: { 'Content-Type': 'application/octet-stream' },
        body: payload,
      }),
    ]);
    expect([putA.status, putB.status].sort()).toEqual([200, 201]);

    // Deleting the clip ID while still pending must return 404 and leave pending R2 objects intact.
    const badDelete = await harness.sessionRequest(`/api/v1/clips/${init.clipId}`, {
      method: 'DELETE',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
    });
    expect(badDelete.status).toBe(404);

    // Concurrent complete calls must succeed idempotently without 500 or double-counting usage.
    const [doneA, doneB] = await Promise.all([
      harness.sessionRequest(`/api/v1/clips/file/uploads/${init.uploadId}/complete`, {
        method: 'POST',
        cookie: user.cookie,
        csrfToken: user.csrfToken,
      }),
      harness.sessionRequest(`/api/v1/clips/file/uploads/${init.uploadId}/complete`, {
        method: 'POST',
        cookie: user.cookie,
        csrfToken: user.csrfToken,
      }),
    ]);
    expect([doneA.status, doneB.status].sort()).toEqual([200, 201]);
    const bodyA = (await doneA.json()) as CreateClipResponse;
    expect(bodyA.usage.itemCount).toBe(1);
    expect(bodyA.usage.totalBytes).toBe(payload.byteLength);

    // Stored R2 object must decrypt cleanly to the original bytes and have no leftover duplicate object.
    const r2Objects = await harness.files.list({ prefix: fileClipPrefix(user.userId, init.clipId) });
    expect(r2Objects.objects).toHaveLength(1);

    const download = await harness.sessionRequest(`/api/v1/clips/${init.clipId}/file/chunks/0`, {
      cookie: user.cookie,
    });
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(payload);
  });

  it('supports aborting pending uploads, resuming partial uploads, cron cleanup, and clear-all R2 removal', async () => {
    harness = await createTestHarness();
    const user = await harness.createUserAndLogin({ email: 'abort@example.com' });
    const payload = new Uint8Array(LIMITS.FILE_CHUNK_BYTES + 128);
    payload.fill(42);

    // Start 3 pending uploads to hit FILE_MAX_PENDING_UPLOADS, then abort one and verify a new upload succeeds.
    const uploads: FileUploadInitResponse[] = [];
    for (let i = 0; i < LIMITS.FILE_MAX_PENDING_UPLOADS; i += 1) {
      const res = await harness.sessionRequest('/api/v1/clips/file', {
        method: 'POST',
        cookie: user.cookie,
        csrfToken: user.csrfToken,
        headers: { 'Content-Type': 'application/json' },
        body: fileInitBody(`file-pending-slot-${i}`, payload, `slot-${i}.bin`),
      });
      expect(res.status).toBe(201);
      uploads.push((await res.json()) as FileUploadInitResponse);
    }

    // Upload chunk 0 for upload 0 before aborting it.
    const chunk0 = await harness.sessionRequest(`/api/v1/clips/file/uploads/${uploads[0]!.uploadId}/chunks/0`, {
      method: 'PUT',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/octet-stream' },
      body: payload.subarray(0, LIMITS.FILE_CHUNK_BYTES),
    });
    expect(chunk0.status).toBe(201);

    // 4th upload is blocked while 3 are pending.
    const blocked = await harness.sessionRequest('/api/v1/clips/file', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: fileInitBody('file-pending-slot-overflow', payload, 'overflow.bin'),
    });
    expect(blocked.status).toBe(429);

    // Abort upload 0 -> cleans R2 + frees slot immediately.
    const aborted = await harness.sessionRequest(`/api/v1/clips/file/uploads/${uploads[0]!.uploadId}`, {
      method: 'DELETE',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
    });
    expect(aborted.status).toBe(200);
    expect(await aborted.json()).toEqual({ aborted: true });
    expect((await harness.files.list({ prefix: fileClipPrefix(user.userId, uploads[0]!.clipId) })).objects).toHaveLength(0);

    // Resume upload 1 via idempotent init and complete it.
    const part0 = await harness.sessionRequest(`/api/v1/clips/file/uploads/${uploads[1]!.uploadId}/chunks/0`, {
      method: 'PUT',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/octet-stream' },
      body: payload.subarray(0, LIMITS.FILE_CHUNK_BYTES),
    });
    expect(part0.status).toBe(201);

    const resumedInit = await harness.sessionRequest('/api/v1/clips/file', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: fileInitBody('file-pending-slot-1', payload, 'slot-1.bin'),
    });
    expect(resumedInit.status).toBe(200);
    const resumed = (await resumedInit.json()) as FileUploadInitResponse;
    expect(resumed.receivedChunks).toEqual([0]);

    const part1 = await harness.sessionRequest(`/api/v1/clips/file/uploads/${uploads[1]!.uploadId}/chunks/1`, {
      method: 'PUT',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/octet-stream' },
      body: payload.subarray(LIMITS.FILE_CHUNK_BYTES),
    });
    expect(part1.status).toBe(201);

    const completed = await harness.sessionRequest(`/api/v1/clips/file/uploads/${uploads[1]!.uploadId}/complete`, {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
    });
    expect(completed.status).toBe(201);

    // Expire upload 2 and run cron housekeeping: upload 2 is purged while completed upload 1 stays intact.
    await harness.sessionRequest(`/api/v1/clips/file/uploads/${uploads[2]!.uploadId}/chunks/0`, {
      method: 'PUT',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/octet-stream' },
      body: payload.subarray(0, LIMITS.FILE_CHUNK_BYTES),
    });
    harness.nowMs += LIMITS.FILE_UPLOAD_SESSION_MS + 1000;
    await harness.app.scheduled(harness.env);

    expect((await harness.files.list({ prefix: fileClipPrefix(user.userId, uploads[2]!.clipId) })).objects).toHaveLength(0);
    expect((await harness.files.list({ prefix: fileClipPrefix(user.userId, uploads[1]!.clipId) })).objects).toHaveLength(2);

    // Clear all removes completed file clips from D1 and R2.
    const cleared = await harness.sessionRequest('/api/v1/clips', {
      method: 'DELETE',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'CLEAR_ALL' }),
    });
    expect(cleared.status).toBe(200);
    expect((await harness.files.list()).objects).toHaveLength(0);
  });

  it('rejects idempotency collision with existing text clip, sanitizes bidi filenames, and handles missing R2 bucket cleanly', async () => {
    harness = await createTestHarness();
    const user = await harness.createUserAndLogin({ email: 'guard@example.com' });

    expect(sanitizeFileName('  .env')).toBe('env');
    expect(sanitizeFileName('invoice_\u202egpj.exe')).toBe('invoice_gpj.exe');
    expect(sanitizeFileName('   ...  ')).toBe('file');

    const textRes = await harness.sessionRequest('/api/v1/clips/text', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'existing text clip',
        deviceAlias: 'Mac',
        idempotencyKey: 'shared-idem-key-01',
      }),
    });
    expect(textRes.status).toBe(201);

    const collideRes = await harness.sessionRequest('/api/v1/clips/file', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: fileInitBody('shared-idem-key-01', new Uint8Array([1, 2, 3]), 'conflict.bin'),
    });
    expect(collideRes.status).toBe(409);

    // Simulate deployment without FILES R2 binding.
    const envWithoutFiles = { ...harness.env };
    delete (envWithoutFiles as { FILES?: R2Bucket }).FILES;
    harness.env = envWithoutFiles;

    const sessionRes = await harness.sessionRequest('/api/v1/session', { cookie: user.cookie });
    expect(sessionRes.status).toBe(200);
    const sessionBody = (await sessionRes.json()) as SessionResponse;
    expect(sessionBody.limits.filesEnabled).toBe(false);

    const noBucketRes = await harness.sessionRequest('/api/v1/clips/file', {
      method: 'POST',
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      headers: { 'Content-Type': 'application/json' },
      body: fileInitBody('no-bucket-key-01', new Uint8Array([1, 2, 3]), 'a.bin'),
    });
    expect(noBucketRes.status).toBe(503);
  });
});
