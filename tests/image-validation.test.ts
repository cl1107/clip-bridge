import { afterEach, describe, expect, it } from 'vitest';
import { LIMITS } from '../src/shared/constants';
import { validateImageBinary } from '../src/worker/imageValidation';
import {
  createTestHarness,
  createTestJpeg,
  createTestPng,
  createTestWebp,
  type TestHarness,
} from './helpers/testEnv';

let harness: TestHarness | null = null;

afterEach(async () => {
  if (harness) {
    await harness.dispose();
    harness = null;
  }
});

describe('Server-side binary image validation & upload security', () => {
  const defaultOpts = {
    maxBytes: LIMITS.IMAGE_PROCESSED_MAX_BYTES,
    maxLongEdge: LIMITS.IMAGE_MAX_LONG_EDGE,
    maxPixels: LIMITS.IMAGE_MAX_PIXELS,
  };

  it('accepts valid static PNG, JPEG, and WebP images', () => {
    const png = validateImageBinary(createTestPng(1280, 720), defaultOpts);
    expect(png).toMatchObject({ ok: true, mimeType: 'image/png', width: 1280, height: 720 });

    const jpg = validateImageBinary(createTestJpeg(1920, 1080), defaultOpts);
    expect(jpg).toMatchObject({ ok: true, mimeType: 'image/jpeg', width: 1920, height: 1080 });

    const webp = validateImageBinary(createTestWebp(2560, 1440), defaultOpts);
    expect(webp).toMatchObject({ ok: true, mimeType: 'image/webp', width: 2560, height: 1440 });
  });

  it('rejects SVG, HTML disguised as PNG, GIF, APNG, animated WebP, oversized dimensions, and truncated data', () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(validateImageBinary(svg, defaultOpts)).toMatchObject({ ok: false, code: 'IMAGE_FORMAT_UNSUPPORTED' });

    const html = new TextEncoder().encode('<!doctype html><html><body><script>alert(1)</script></body></html>');
    expect(validateImageBinary(html, defaultOpts)).toMatchObject({ ok: false, code: 'IMAGE_FORMAT_UNSUPPORTED' });

    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]);
    expect(validateImageBinary(gif, defaultOpts)).toMatchObject({ ok: false, code: 'IMAGE_FORMAT_UNSUPPORTED' });

    const apng = createTestPng(200, 200, { animated: true });
    expect(validateImageBinary(apng, defaultOpts)).toMatchObject({ ok: false, code: 'IMAGE_ANIMATED_FORBIDDEN' });

    const animWebp = createTestWebp(200, 200, { animated: true });
    expect(validateImageBinary(animWebp, defaultOpts)).toMatchObject({ ok: false, code: 'IMAGE_ANIMATED_FORBIDDEN' });

    const tooWidePng = createTestPng(2561, 100);
    expect(validateImageBinary(tooWidePng, defaultOpts)).toMatchObject({ ok: false, code: 'IMAGE_EDGE_TOO_LARGE' });

    const tooManyPixelsPng = createTestPng(4001, 4001);
    expect(
      validateImageBinary(tooManyPixelsPng, { ...defaultOpts, maxLongEdge: 5000 }),
    ).toMatchObject({ ok: false, code: 'IMAGE_PIXELS_TOO_LARGE' });

    const truncatedPng = createTestPng(100, 100).subarray(0, 20);
    expect(validateImageBinary(truncatedPng, defaultOpts)).toMatchObject({ ok: false, code: 'IMAGE_MALFORMED' });
  });

  it('limits uploads before parsing a multipart body without a declared length', async () => {
    harness = await createTestHarness();
    const token = await harness.issueUserToken({ sub: 'upload-limit', email: 'upload@example.com' });
    const session = await harness.getSessionAndCsrf(token);
    const response = await harness.authedRequest('/api/v1/clips/image', {
      method: 'POST',
      token,
      csrfToken: session.csrfToken,
      headers: { 'Content-Type': 'multipart/form-data; boundary=limit' },
      body: new Uint8Array(2 * 1024 * 1024),
    });
    expect(response.status).toBe(413);
  });

  it('rejects disguised format uploads and multiple images at the API endpoint, and derives authoritative MIME', async () => {
    harness = await createTestHarness();
    const token = await harness.issueUserToken({ sub: 'sub-img', email: 'img@example.com' });
    const session = await harness.getSessionAndCsrf(token);

    // 1. SVG disguised with image/png MIME type
    const fakeForm = new FormData();
    fakeForm.append(
      'image',
      new Blob(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], { type: 'image/png' }),
      'fake.png',
    );
    fakeForm.append('thumbnail', new Blob([createTestPng(32, 32)], { type: 'image/png' }), 't.png');
    fakeForm.append('deviceAlias', 'Dev');
    fakeForm.append('ttlSeconds', '3600');
    fakeForm.append('idempotencyKey', 'idem-fake-svg');

    const fakeRes = await harness.authedRequest('/api/v1/clips/image', {
      method: 'POST',
      token,
      csrfToken: session.csrfToken,
      body: fakeForm,
    });
    expect(fakeRes.status).toBe(400);
    expect(((await fakeRes.json()) as { error: { code: string } }).error.code).toBe(
      'IMAGE_FORMAT_UNSUPPORTED',
    );

    // 2. Multiple image fields rejected
    const multiForm = new FormData();
    multiForm.append('image', new Blob([createTestPng(50, 50)], { type: 'image/png' }), 'a.png');
    multiForm.append('image', new Blob([createTestPng(50, 50)], { type: 'image/png' }), 'b.png');
    multiForm.append('thumbnail', new Blob([createTestPng(20, 20)], { type: 'image/png' }), 't.png');
    multiForm.append('deviceAlias', 'Dev');
    multiForm.append('ttlSeconds', '3600');
    multiForm.append('idempotencyKey', 'idem-multi-img');

    const multiRes = await harness.authedRequest('/api/v1/clips/image', {
      method: 'POST',
      token,
      csrfToken: session.csrfToken,
      body: multiForm,
    });
    expect(multiRes.status).toBe(400);
    expect(((await multiRes.json()) as { error: { code: string } }).error.code).toBe(
      'SINGLE_IMAGE_REQUIRED',
    );

    // 3. Valid JPEG uploaded with wrong Content-Type (application/octet-stream) -> server derives image/jpeg
    const validForm = new FormData();
    validForm.append('image', new Blob([createTestJpeg(320, 240)], { type: 'application/octet-stream' }), 'photo.bin');
    validForm.append('thumbnail', new Blob([createTestWebp(80, 60)], { type: 'application/octet-stream' }), 'thumb.bin');
    validForm.append('deviceAlias', 'Phone');
    validForm.append('ttlSeconds', '86400');
    validForm.append('idempotencyKey', 'idem-valid-jpg');

    const okRes = await harness.authedRequest('/api/v1/clips/image', {
      method: 'POST',
      token,
      csrfToken: session.csrfToken,
      body: validForm,
    });
    expect(okRes.status).toBe(201);
    const created = (await okRes.json()) as {
      clip: { id: string; mimeType: string; thumbMimeType: string; imageWidth: number; imageHeight: number };
    };
    expect(created.clip.mimeType).toBe('image/jpeg');
    expect(created.clip.thumbMimeType).toBe('image/webp');
    expect(created.clip.imageWidth).toBe(320);
    expect(created.clip.imageHeight).toBe(240);

    // Download mode sets attachment Content-Disposition & nosniff
    const dlRes = await harness.authedRequest(`/api/v1/clips/${created.clip.id}/image?download=1`, {
      token,
    });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('Content-Type')).toBe('image/jpeg');
    expect(dlRes.headers.get('Content-Disposition')).toContain('attachment;');
  });
});
