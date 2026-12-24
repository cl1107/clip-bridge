import { normalizeEmailStrict, type RuntimeConfig } from './config';
import { AppError, type JwkKey, type JwksDocument, type VerifiedIdentity } from './types';

const CLOCK_SKEW_SECONDS = 30;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const JWKS_MIN_REFRESH_GAP_MS = 5 * 1000;
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

interface CachedJwks {
  readonly fetchedAt: number;
  readonly keysByKid: ReadonlyMap<string, CryptoKey>;
}

const jwksCache = new Map<string, CachedJwks>();

export function clearJwksCacheForTests(): void {
  jwksCache.clear();
}

function decodeBase64UrlBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    return null;
  }
  const padded =
    input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function decodeJwtJsonPart(part: string): Record<string, unknown> | null {
  const bytes = decodeBase64UrlBytes(part);
  if (!bytes) return null;
  try {
    const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function extractCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    if (key === name) {
      const value = trimmed.slice(eqIndex + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

export function getSessionCookieName(appOrigin: string): string {
  return appOrigin.startsWith('https://') ? '__Host-cb_session' : 'cb_session';
}

export function extractSessionToken(request: Request, appOrigin: string): string | null {
  const cookieName = getSessionCookieName(appOrigin);
  return extractCookieValue(request.headers.get('Cookie'), cookieName);
}

export function buildSessionSetCookie(params: {
  readonly token: string;
  readonly appOrigin: string;
  readonly maxAgeSeconds: number;
}): string {
  const isHttps = params.appOrigin.startsWith('https://');
  const cookieName = getSessionCookieName(params.appOrigin);
  const maxAge = Math.max(0, Math.floor(params.maxAgeSeconds));
  const attrs = [
    `${cookieName}=${params.token}`,
    'Path=/',
    `Max-Age=${maxAge}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isHttps) {
    attrs.push('Secure');
  }
  return attrs.join('; ');
}

export function buildSessionClearCookie(appOrigin: string): string {
  return buildSessionSetCookie({ token: '', appOrigin, maxAgeSeconds: 0 });
}

export function extractAccessJwt(request: Request): string | null {
  const headerToken = request.headers.get('Cf-Access-Jwt-Assertion')?.trim();
  if (headerToken && headerToken.length > 0) {
    return headerToken;
  }
  const cookieToken = extractCookieValue(request.headers.get('Cookie'), 'CF_Authorization');
  if (cookieToken && cookieToken.length > 0) {
    return cookieToken;
  }
  return null;
}

async function defaultFetchJwks(jwksUrl: string): Promise<JwksDocument> {
  const response = await fetch(jwksUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new AppError(503, 'AUTH_JWKS_UNAVAILABLE', '无法获取 Cloudflare Access 公钥证书。');
  }
  const body: unknown = await response.json();
  if (
    typeof body !== 'object' ||
    body === null ||
    !Array.isArray((body as Record<string, unknown>)['keys'])
  ) {
    throw new AppError(503, 'AUTH_JWKS_INVALID', 'Cloudflare Access 公钥格式无效。');
  }
  return body as JwksDocument;
}

async function importRsaVerifyKeys(doc: JwksDocument): Promise<Map<string, CryptoKey>> {
  const map = new Map<string, CryptoKey>();
  for (const rawKey of doc.keys) {
    const key: JwkKey = rawKey;
    if (key.kty !== 'RSA' || typeof key.kid !== 'string' || !key.n || !key.e) {
      continue;
    }
    try {
      const imported = await crypto.subtle.importKey(
        'jwk',
        {
          kty: 'RSA',
          n: key.n,
          e: key.e,
          alg: 'RS256',
          ext: true,
        },
        {
          name: 'RSASSA-PKCS1-v1_5',
          hash: 'SHA-256',
        },
        false,
        ['verify'],
      );
      map.set(key.kid, imported);
    } catch {
      // Skip invalid or unsupported JWK entry
    }
  }
  return map;
}

async function getVerifyKey(params: {
  readonly jwksUrl: string;
  readonly kid: string;
  readonly nowMs: number;
  readonly fetchJwks: (url: string) => Promise<JwksDocument>;
}): Promise<CryptoKey | null> {
  const cached = jwksCache.get(params.jwksUrl);
  if (cached && params.nowMs - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    const existing = cached.keysByKid.get(params.kid);
    if (existing) {
      return existing;
    }
    if (params.nowMs - cached.fetchedAt < JWKS_MIN_REFRESH_GAP_MS) {
      return null;
    }
  }

  const doc = await params.fetchJwks(params.jwksUrl);
  const keysByKid = await importRsaVerifyKeys(doc);
  jwksCache.set(params.jwksUrl, {
    fetchedAt: params.nowMs,
    keysByKid,
  });
  return keysByKid.get(params.kid) ?? null;
}

function audienceMatches(audClaim: unknown, expectedAud: string): boolean {
  if (typeof audClaim === 'string') {
    return audClaim === expectedAud;
  }
  if (Array.isArray(audClaim)) {
    return audClaim.some((item) => typeof item === 'string' && item === expectedAud);
  }
  return false;
}

// Strict cryptographic verification of Cloudflare Access RS256 JWT for super-admin routes
export async function authenticateAccessAdmin(params: {
  readonly request: Request;
  readonly config: RuntimeConfig;
  readonly nowMs: number;
  readonly fetchJwks?: (jwksUrl: string) => Promise<JwksDocument>;
}): Promise<VerifiedIdentity> {
  const token = extractAccessJwt(params.request);
  if (!token) {
    throw new AppError(
      401,
      'ADMIN_ACCESS_REQUIRED',
      '管理入口需要通过 Cloudflare Access 邮箱验证码完成身份验证。',
    );
  }

  const segments = token.split('.');
  if (segments.length !== 3) {
    throw new AppError(401, 'AUTH_TOKEN_INVALID', 'Access 身份令牌格式无效。');
  }

  const [headerPart, payloadPart, signaturePart] = segments as [string, string, string];
  const header = decodeJwtJsonPart(headerPart);
  const payload = decodeJwtJsonPart(payloadPart);
  const signatureBytes = decodeBase64UrlBytes(signaturePart);

  if (!header || !payload || !signatureBytes || signatureBytes.byteLength === 0) {
    throw new AppError(401, 'AUTH_TOKEN_INVALID', 'Access 身份令牌解析失败。');
  }

  if (
    header['alg'] !== 'RS256' ||
    typeof header['kid'] !== 'string' ||
    header['kid'].trim() === ''
  ) {
    throw new AppError(401, 'AUTH_ALG_UNSUPPORTED', 'Access 身份令牌签名算法不受支持。');
  }

  const iss = typeof payload['iss'] === 'string' ? payload['iss'].replace(/\/+$/, '') : '';
  if (iss !== params.config.accessIssuer) {
    throw new AppError(401, 'AUTH_ISSUER_MISMATCH', 'Access 身份令牌签发者不匹配。');
  }

  if (!audienceMatches(payload['aud'], params.config.accessAud)) {
    throw new AppError(401, 'AUTH_AUDIENCE_MISMATCH', 'Access 身份令牌受众不匹配。');
  }

  const nowSec = Math.floor(params.nowMs / 1000);
  const exp =
    typeof payload['exp'] === 'number' && Number.isFinite(payload['exp']) ? payload['exp'] : null;
  const iat =
    typeof payload['iat'] === 'number' && Number.isFinite(payload['iat']) ? payload['iat'] : null;
  const nbf =
    typeof payload['nbf'] === 'number' && Number.isFinite(payload['nbf']) ? payload['nbf'] : null;

  if (exp === null || exp <= nowSec - CLOCK_SKEW_SECONDS) {
    throw new AppError(401, 'AUTH_TOKEN_EXPIRED', 'Cloudflare Access 登录会话已过期，请重新验证。');
  }
  if (nbf !== null && nbf > nowSec + CLOCK_SKEW_SECONDS) {
    throw new AppError(401, 'AUTH_TOKEN_NOT_ACTIVE', 'Access 身份令牌尚未生效。');
  }
  if (iat === null || iat > nowSec + CLOCK_SKEW_SECONDS) {
    throw new AppError(401, 'AUTH_TOKEN_INVALID', 'Access 身份令牌签发时间无效。');
  }

  const sub = typeof payload['sub'] === 'string' ? payload['sub'].trim() : '';
  const email = normalizeEmailStrict(payload['email']);
  if (sub === '' || !email) {
    throw new AppError(401, 'AUTH_IDENTITY_INCOMPLETE', 'Access 身份令牌缺少必需的主体标识或邮箱。');
  }

  const verifyKey = await getVerifyKey({
    jwksUrl: params.config.accessJwksUrl,
    kid: header['kid'],
    nowMs: params.nowMs,
    fetchJwks: params.fetchJwks ?? defaultFetchJwks,
  });

  if (!verifyKey) {
    throw new AppError(401, 'AUTH_KEY_UNKNOWN', 'Access 身份令牌签名密钥无法验证。');
  }

  const signingInput = textEncoder.encode(`${headerPart}.${payloadPart}`);
  const signatureValid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    verifyKey,
    signatureBytes,
    signingInput,
  );
  if (!signatureValid) {
    throw new AppError(401, 'AUTH_SIGNATURE_INVALID', 'Access 身份令牌签名校验失败。');
  }

  if (email !== params.config.superAdminEmail) {
    throw new AppError(403, 'ADMIN_FORBIDDEN', '仅限唯一超级管理员访问管理入口。');
  }

  return {
    issuer: iss,
    subject: sub,
    email,
    tokenIat: iat,
    tokenExp: exp,
  };
}
