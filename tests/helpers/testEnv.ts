import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Miniflare } from 'miniflare';
import { clearJwksCacheForTests } from '../../src/worker/auth';
import { createApp } from '../../src/worker/app';
import type { Env, JwkKey, JwksDocument, SafeLogEntry } from '../../src/worker/types';

const MIGRATION_SQL = readFileSync(resolve(process.cwd(), 'migrations/0001_init.sql'), 'utf8');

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

export interface TestHarness {
  readonly mf: Miniflare;
  readonly db: D1Database;
  readonly origin: string;
  readonly teamDomain: string;
  readonly issuer: string;
  readonly aud: string;
  readonly logs: SafeLogEntry[];
  readonly authority: TestRsaIdentityAuthority;
  readonly app: ReturnType<typeof createApp>;
  env: Env;
  nowMs: number;
  dbSizeOverrideBytes: number | null;
  jwksKeys: JwkKey[];
  jwksFetchCount: number;
  issueUserToken(user: { sub: string; email: string; iat?: number; exp?: number }): Promise<string>;
  getSessionAndCsrf(token: string): Promise<{ csrfToken: string; userId: string; status: number }>;
  authedRequest(
    path: string,
    opts: {
      method?: string;
      token: string;
      csrfToken?: string;
      origin?: string | null;
      secFetchSite?: string | null;
      headers?: Record<string, string>;
      body?: BodyInit | null;
      envOverride?: Partial<Env>;
      urlOriginOverride?: string;
    },
  ): Promise<Response>;
  dispose(): Promise<void>;
}

export async function createTestHarness(envOverrides: Partial<Env> = {}): Promise<TestHarness> {
  clearJwksCacheForTests();
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    d1Databases: { DB: `test-db-${crypto.randomUUID()}` },
  });

  const db = (await mf.getD1Database('DB')) as unknown as D1Database;
  // Apply idempotent schema cleanly via raw SQLite statements
  await applyMigrationSql(db, MIGRATION_SQL);

  const authority = await createTestRsaAuthority('kid-v1');
  const origin = 'https://clip.example.com';
  const teamDomain = 'example-team.cloudflareaccess.com';
  const issuer = `https://${teamDomain}`;
  const aud = 'test-aud-tag-1234567890abcdef';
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
    APP_ORIGIN: origin,
    ACCESS_TEAM_DOMAIN: teamDomain,
    ACCESS_AUD: aud,
    CLIP_ENC_KEYS: buildEncKeysJson('v1', { v1: encKey }),
    ...envOverrides,
  };

  const harness: TestHarness = {
    mf,
    db,
    origin,
    teamDomain,
    issuer,
    aud,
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
    async issueUserToken(user) {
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
    async getSessionAndCsrf(token) {
      const res = await app.fetch(
        new Request(`${origin}/api/v1/session`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': token },
        }),
        harness.env,
      );
      if (!res.ok) {
        return { csrfToken: '', userId: '', status: res.status };
      }
      const data = (await res.json()) as { csrfToken: string; user: { id: string } };
      return { csrfToken: data.csrfToken, userId: data.user.id, status: res.status };
    },
    async authedRequest(path, opts) {
      const method = opts.method ?? 'GET';
      const urlBase = opts.urlOriginOverride ?? origin;
      const headers = new Headers(opts.headers);
      if (opts.token) {
        headers.set('Cf-Access-Jwt-Assertion', opts.token);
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
    async dispose() {
      await mf.dispose();
    },
  };

  return harness;
}

export async function applyMigrationSql(db: D1Database, sql: string): Promise<void> {
  // Split SQL statements cleanly, keeping CREATE TRIGGER ... BEGIN ... END; intact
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

// Binary image fixture builders (real headers & structures for testing)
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
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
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
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x0b, // length 11
    0x08, // precision
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, // 1 component
    0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, // SOS
    0x12, 0x34,
    0xff, 0xd9, // EOI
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
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, riffSize, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  out.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  view.setUint32(16, vp8xPayload.length, true);
  out.set(vp8xPayload, 20);
  return out;
}
