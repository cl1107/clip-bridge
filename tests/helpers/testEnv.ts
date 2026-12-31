import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Miniflare } from 'miniflare';
import { clearJwksCacheForTests } from '../../src/worker/auth';
import { createApp } from '../../src/worker/app';
import type { Env, JwkKey, JwksDocument, SafeLogEntry } from '../../src/worker/types';

export const MIGRATION_0001_SQL = readFileSync(resolve(process.cwd(), 'migrations/0001_init.sql'), 'utf8');
export const MIGRATION_0002_SQL = readFileSync(resolve(process.cwd(), 'migrations/0002_multi_user.sql'), 'utf8');
export const MIGRATION_0003_SQL = readFileSync(resolve(process.cwd(), 'migrations/0003_file_transfer.sql'), 'utf8');

function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlJson(obj: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(obj)));
}

export function extractSetCookiePair(response: Response): string {
  const raw = response.headers.get('Set-Cookie');
  if (!raw) return '';
  return raw.split(';')[0]?.trim() ?? '';
}

export interface TestRsaIdentityAuthority {
  readonly kid: string;
  readonly publicJwk: JwkKey;
  signJwt(claims: Record<string, unknown>, headerOverrides?: Record<string, unknown>): Promise<string>;
}

export async function createTestRsaAuthority(kid = 'test-key-1'): Promise<TestRsaIdentityAuthority> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );

  const exportedPub = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey;
  const publicJwk: JwkKey = {
    kty: 'RSA',
    kid,
    alg: 'RS256',
    use: 'sig',
    ...(exportedPub.n ? { n: exportedPub.n } : {}),
    ...(exportedPub.e ? { e: exportedPub.e } : {}),
  };

  return {
    kid,
    publicJwk,
    async signJwt(claims, headerOverrides) {
      const header = { alg: 'RS256', typ: 'JWT', kid, ...headerOverrides };
      const encodedHeader = base64UrlJson(header);
      const encodedPayload = base64UrlJson(claims);
      const signingInput = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, signingInput);
      return `${encodedHeader}.${encodedPayload}.${base64UrlEncode(new Uint8Array(sig))}`;
    },
  };
}

export function generateRandomKeyBase64(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
}

export function buildEncKeysJson(current: string, keys: Record<string, string>): string {
  return JSON.stringify({ current, keys });
}

export interface AuthedUserContext {
  readonly userId: string;
  readonly email: string;
  readonly cookie: string;
  readonly csrfToken: string;
  readonly sessionId: string;
}

export interface TestHarness {
  readonly mf: Miniflare;
  readonly db: D1Database;
  readonly files: R2Bucket;
  readonly origin: string;
  readonly teamDomain: string;
  readonly issuer: string;
  readonly aud: string;
  readonly superAdminEmail: string;
  readonly logs: SafeLogEntry[];
  readonly authority: TestRsaIdentityAuthority;
  readonly app: ReturnType<typeof createApp>;
  env: Env;
  nowMs: number;
  dbSizeOverrideBytes: number | null;
  jwksKeys: JwkKey[];
  jwksFetchCount: number;
  issueAccessToken(user: { sub: string; email: string; iat?: number; exp?: number }): Promise<string>;
  getAdminSession(accessToken?: string): Promise<{ csrfToken: string; adminId: string; accessToken: string; status: number }>;
  bootstrapAdminAndLogin(password?: string): Promise<AuthedUserContext & { adminCsrf: string; accessToken: string }>;
  createUserAndLogin(opts: {
    email: string;
    tempPassword?: string;
    newPassword?: string;
    deviceAlias?: string;
    maxItems?: number;
    maxBytes?: number;
  }): Promise<AuthedUserContext>;
  adminRequest(
    path: string,
    opts: {
      method?: string;
      accessToken: string;
      csrfToken?: string;
      origin?: string | null;
      secFetchSite?: string | null;
      headers?: Record<string, string>;
      body?: BodyInit | null;
      envOverride?: Partial<Env>;
      urlOriginOverride?: string;
    },
  ): Promise<Response>;
  sessionRequest(
    path: string,
    opts: {
      method?: string;
      cookie?: string;
      csrfToken?: string;
      origin?: string | null;
      secFetchSite?: string | null;
      activity?: 'interactive' | 'background' | null;
      headers?: Record<string, string>;
      body?: BodyInit | null;
      envOverride?: Partial<Env>;
      urlOriginOverride?: string;
    },
  ): Promise<Response>;
  dispose(): Promise<void>;
}

export async function createTestHarness(
  envOverrides: Partial<Env> = {},
  options: { readonly applyV2Migration?: boolean } = {},
): Promise<TestHarness> {
  clearJwksCacheForTests();
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    d1Databases: { DB: `test-db-${crypto.randomUUID()}` },
    r2Buckets: { FILES: `test-files-${crypto.randomUUID()}` },
  });

  const db = (await mf.getD1Database('DB')) as unknown as D1Database;
  const files = (await mf.getR2Bucket('FILES')) as unknown as R2Bucket;
  await applyMigrationSql(db, MIGRATION_0001_SQL);
  if (options.applyV2Migration !== false) {
    await applyMigrationSql(db, MIGRATION_0002_SQL);
    await applyMigrationSql(db, MIGRATION_0003_SQL);
  }

  const authority = await createTestRsaAuthority('kid-v1');
  const origin = 'https://clip.example.com';
  const teamDomain = 'example-team.cloudflareaccess.com';
  const issuer = `https://${teamDomain}`;
  const aud = 'test-aud-tag-1234567890abcdef';
  const superAdminEmail = 'owner@example.com';
  const encKey = generateRandomKeyBase64();

  const state = {
    nowMs: 1_798_080_000_000, // 2026-12-24T02:40:00Z
    dbSizeOverrideBytes: null as number | null,
    jwksKeys: [authority.publicJwk] as JwkKey[],
    jwksFetchCount: 0,
  };

  const logs: SafeLogEntry[] = [];

  const app = createApp({
    now: () => state.nowMs,
    log: (entry) => logs.push(entry),
    getDbSizeOverride: async () => state.dbSizeOverrideBytes,
    fetchJwks: async (): Promise<JwksDocument> => {
      state.jwksFetchCount += 1;
      return { keys: state.jwksKeys };
    },
  });

  const env: Env = {
    DB: db,
    FILES: files,
    APP_ORIGIN: origin,
    ACCESS_TEAM_DOMAIN: teamDomain,
    ACCESS_AUD: aud,
    SUPER_ADMIN_EMAIL: superAdminEmail,
    CLIP_ENC_KEYS: buildEncKeysJson('v1', { v1: encKey }),
    ...envOverrides,
  };

  const harness: TestHarness = {
    mf,
    db,
    files,
    origin,
    teamDomain,
    issuer,
    aud,
    superAdminEmail,
    logs,
    authority,
    app,
    env,
    get nowMs() {
      return state.nowMs;
    },
    set nowMs(v: number) {
      state.nowMs = v;
    },
    get dbSizeOverrideBytes() {
      return state.dbSizeOverrideBytes;
    },
    set dbSizeOverrideBytes(v: number | null) {
      state.dbSizeOverrideBytes = v;
    },
    get jwksKeys() {
      return state.jwksKeys;
    },
    set jwksKeys(v: JwkKey[]) {
      state.jwksKeys = v;
    },
    get jwksFetchCount() {
      return state.jwksFetchCount;
    },
    async issueAccessToken(user) {
      const nowSec = Math.floor(state.nowMs / 1000);
      return authority.signJwt({
        iss: issuer,
        aud: [aud],
        sub: user.sub,
        email: user.email,
        iat: user.iat ?? nowSec - 10,
        exp: user.exp ?? nowSec + 3600,
      });
    },
    async getAdminSession(providedToken) {
      const accessToken =
        providedToken ??
        (await harness.issueAccessToken({ sub: 'sub-super-admin', email: superAdminEmail }));
      const res = await harness.adminRequest('/admin/api/session', { accessToken });
      if (!res.ok) {
        return { csrfToken: '', adminId: '', accessToken, status: res.status };
      }
      const data = (await res.json()) as { csrfToken: string; admin: { id: string } };
      return { csrfToken: data.csrfToken, adminId: data.admin.id, accessToken, status: res.status };
    },
    async bootstrapAdminAndLogin(password = 'AdminPass!2026Strong') {
      const adminSess = await harness.getAdminSession();
      const recoverRes = await harness.adminRequest('/admin/api/recovery/password', {
        method: 'POST',
        accessToken: adminSess.accessToken,
        csrfToken: adminSess.csrfToken,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          newPassword: password,
          deviceAlias: 'Admin-Mac',
          signInToPersonalSpace: true,
        }),
      });
      if (!recoverRes.ok) {
        throw new Error(`bootstrapAdminAndLogin failed: ${recoverRes.status} ${await recoverRes.text()}`);
      }
      const cookie = extractSetCookiePair(recoverRes);
      const sessRes = await harness.sessionRequest('/api/v1/session', { cookie });
      const sessData = (await sessRes.json()) as {
        user: { id: string; email: string };
        session: { id: string };
        csrfToken: string;
      };
      return {
        userId: sessData.user.id,
        email: sessData.user.email,
        cookie,
        csrfToken: sessData.csrfToken,
        sessionId: sessData.session.id,
        adminCsrf: adminSess.csrfToken,
        accessToken: adminSess.accessToken,
      };
    },
    async createUserAndLogin(opts) {
      const adminSess = await harness.getAdminSession();
      const tempPassword = opts.tempPassword ?? 'TempPass!2026Initial';
      const newPassword = opts.newPassword ?? 'UserPass!2026Changed';

      const createRes = await harness.adminRequest('/admin/api/users', {
        method: 'POST',
        accessToken: adminSess.accessToken,
        csrfToken: adminSess.csrfToken,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: opts.email,
          temporaryPassword: tempPassword,
          ...(opts.maxItems !== undefined ? { maxItems: opts.maxItems } : {}),
          ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
        }),
      });
      if (!createRes.ok) {
        throw new Error(`createUser failed: ${createRes.status} ${await createRes.text()}`);
      }

      const loginRes = await harness.sessionRequest('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: opts.email,
          password: tempPassword,
          deviceAlias: opts.deviceAlias ?? 'Test-Device',
        }),
      });
      if (!loginRes.ok) {
        throw new Error(`login failed: ${loginRes.status} ${await loginRes.text()}`);
      }
      const initCookie = extractSetCookiePair(loginRes);
      const initData = (await loginRes.json()) as { csrfToken: string };

      const changeRes = await harness.sessionRequest('/api/v1/auth/change-password', {
        method: 'POST',
        cookie: initCookie,
        csrfToken: initData.csrfToken,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: tempPassword,
          newPassword,
        }),
      });
      if (!changeRes.ok) {
        throw new Error(`change-password failed: ${changeRes.status} ${await changeRes.text()}`);
      }
      const cookie = extractSetCookiePair(changeRes);
      const data = (await changeRes.json()) as {
        user: { id: string; email: string };
        session: { id: string };
        csrfToken: string;
      };
      return {
        userId: data.user.id,
        email: data.user.email,
        cookie,
        csrfToken: data.csrfToken,
        sessionId: data.session.id,
      };
    },
    async adminRequest(path, opts) {
      const method = opts.method ?? 'GET';
      const urlBase = opts.urlOriginOverride ?? origin;
      const headers = new Headers(opts.headers);
      if (opts.accessToken) {
        headers.set('Cf-Access-Jwt-Assertion', opts.accessToken);
      }
      if (opts.origin !== null) {
        headers.set('Origin', opts.origin ?? origin);
      }
      if (opts.secFetchSite !== null) {
        headers.set('Sec-Fetch-Site', opts.secFetchSite ?? 'same-origin');
      }
      if (opts.csrfToken) {
        headers.set('X-CSRF-Token', opts.csrfToken);
      }
      const init: RequestInit = {
        method,
        headers,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
      };
      const req = new Request(`${urlBase}${path}`, init);
      const effectiveEnv: Env = opts.envOverride ? { ...harness.env, ...opts.envOverride } : harness.env;
      return app.fetch(req, effectiveEnv);
    },
    async sessionRequest(path, opts) {
      const method = opts.method ?? 'GET';
      const urlBase = opts.urlOriginOverride ?? origin;
      const headers = new Headers(opts.headers);
      if (opts.cookie) {
        headers.set('Cookie', opts.cookie);
      }
      if (opts.origin !== null) {
        headers.set('Origin', opts.origin ?? origin);
      }
      if (opts.secFetchSite !== null) {
        headers.set('Sec-Fetch-Site', opts.secFetchSite ?? 'same-origin');
      }
      if (opts.csrfToken) {
        headers.set('X-CSRF-Token', opts.csrfToken);
      }
      if (opts.activity) {
        headers.set('X-Clip-Activity', opts.activity);
      }
      const init: RequestInit = {
        method,
        headers,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
      };
      const req = new Request(`${urlBase}${path}`, init);
      const effectiveEnv: Env = opts.envOverride ? { ...harness.env, ...opts.envOverride } : harness.env;
      return app.fetch(req, effectiveEnv);
    },
    async dispose() {
      await mf.dispose();
    },
  };

  return harness;
}

export async function applyMigrationSql(db: D1Database, sql: string): Promise<void> {
  const statements: string[] = [];
  let current = '';
  let inTrigger = false;

  for (const rawLine of sql.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('--')) continue;
    current += `${rawLine}\n`;
    if (/^CREATE\s+TRIGGER\b/i.test(trimmed)) {
      inTrigger = true;
    }
    if (inTrigger) {
      if (rawLine.trimEnd() === 'END;') {
        statements.push(current.trim());
        current = '';
        inTrigger = false;
      }
    } else if (trimmed.endsWith(';')) {
      statements.push(current.trim());
      current = '';
    }
  }
  if (current.trim().length > 0) {
    statements.push(current.trim());
  }

  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
}

// Binary image fixture builders
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcInput = out.subarray(4, 8 + data.length);
  view.setUint32(8 + data.length, crc32(crcInput), false);
  return out;
}

export function createTestPng(width: number, height: number, opts?: { animated?: boolean }): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const ihdr = pngChunk('IHDR', ihdrData);
  const idat = pngChunk('IDAT', new Uint8Array([0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01]));
  const iend = pngChunk('IEND', new Uint8Array(0));
  const parts = opts?.animated
    ? [sig, ihdr, pngChunk('acTL', new Uint8Array(8)), idat, iend]
    : [sig, ihdr, idat, iend];

  const totalLen = parts.reduce((sum, p) => sum + p.length, 0);
  const res = new Uint8Array(totalLen);
  let offset = 0;
  for (const part of parts) {
    res.set(part, offset);
    offset += part.length;
  }
  return res;
}

export function createTestJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0,
    0x00, 0x0b,
    0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01,
    0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x12, 0x34,
    0xff, 0xd9,
  ]);
}

export function createTestWebp(width: number, height: number, opts?: { animated?: boolean }): Uint8Array {
  const flags = opts?.animated ? 0x02 : 0x00;
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  const vp8xPayload = new Uint8Array([
    flags, 0, 0, 0,
    wMinus1 & 0xff, (wMinus1 >> 8) & 0xff, (wMinus1 >> 16) & 0xff,
    hMinus1 & 0xff, (hMinus1 >> 8) & 0xff, (hMinus1 >> 16) & 0xff,
  ]);
  const riffSize = 4 + 8 + vp8xPayload.length;
  const out = new Uint8Array(8 + riffSize);
  const view = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, riffSize, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8);
  out.set([0x56, 0x50, 0x38, 0x58], 12);
  view.setUint32(16, vp8xPayload.length, true);
  out.set(vp8xPayload, 20);
  return out;
}
