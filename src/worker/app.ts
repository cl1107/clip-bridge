import {
  DEFAULT_TTL_SECONDS,
  LIMITS,
  MAX_TTL_SECONDS,
  isAllowedTtl,
  type AllowedTtlSeconds,
  type SupportedImageMime,
} from '../shared/constants';
import type {
  AdminSessionResponse,
  ClearAllResponse,
  ClipDetail,
  ClipListResponse,
  CreateClipResponse,
  DeleteClipResponse,
  SessionResponse,
  SyncResponse,
  UserStatus,
} from '../shared/types';
import {
  authenticateAccessAdmin,
  buildSessionClearCookie,
  buildSessionSetCookie,
  extractSessionToken,
} from './auth';
import {
  buildLimitsSnapshot,
  loadRuntimeConfig,
  normalizeEmailStrict,
  type RuntimeConfig,
} from './config';
import { getKeyRing, type KeyRing } from './crypto';
import {
  abortFileUpload,
  completeFileUpload,
  deleteClipPrefixesBestEffort,
  initFileUpload,
  purgeExpiredFileUploads,
  putFileChunk,
  readFileChunk,
  requireFilesBucket,
  sanitizeDeclaredMime,
  sanitizeFileName,
} from './fileTransfer';
import { validateImageBinary } from './imageValidation';
import { hashPassword, sha256Hex, validatePasswordStrength, verifyPassword } from './password';
import {
  adminCreateUser,
  adminGetOverview,
  adminResetOrdinaryUserPasswordAtomic,
  adminUpdateUser,
  authenticateSessionToken,
  buildUsageSnapshot,
  changeOwnPasswordAtomic,
  checkLoginRateLimit,
  clearAllUserClips,
  clearEmailLoginFailures,
  computeSiteStatus,
  countActiveUserSessions,
  createClipAtomic,
  createUserSession,
  deleteUserClip,
  getSiteStatsWithDbSize,
  getUserByEmailForLogin,
  getUserClipBinaryBlob,
  getUserClipDetail,
  listUserClips,
  listUserSessionsForAdmin,
  normalizeUserTtl,
  reclaimExpiredClips,
  recordLoginFailure,
  resolveOrCreateSuperAdmin,
  revokeAllUserSessions,
  revokeSessionById,
  setSuperAdminPasswordAtomic,
  toSessionSnapshot,
  touchSessionIfEligible,
  type SessionRow,
  type UserRow,
} from './repository';
import {
  applyApiSecurityHeaders,
  defaultSafeLogger,
  enforceMutationOrigin,
  enforceMutationSecurity,
  errorResponse,
  jsonResponse,
  sanitizeUserAgent,
  validateRequestOrigin,
} from './security';
import { AppError, type AppDeps, type Env, type UserId } from './types';

const textEncoder = new TextEncoder();
const CLIP_ID_RE = /^clp_[a-f0-9]{32}$/;
const USER_ID_RE = /^usr_[a-f0-9]{32}$/;
const SESSION_ID_RE = /^ses_[a-f0-9]{32}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function sanitizeDeviceAlias(raw: unknown): string {
  if (typeof raw !== 'string') return '未命名设备';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (cleaned.length === 0) return '未命名设备';
  return Array.from(cleaned).slice(0, LIMITS.DEVICE_ALIAS_MAX_CHARS).join('');
}

function parseTtlSeconds(raw: unknown, fallback: AllowedTtlSeconds): AllowedTtlSeconds {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const num = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isInteger(num) || !isAllowedTtl(num)) {
    throw new AppError(400, 'INVALID_TTL', '有效期仅支持 10 分钟、1 小时、24 小时或 7 天。');
  }
  return num;
}

function parseIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY_RE.test(raw.trim())) {
    throw new AppError(400, 'INVALID_IDEMPOTENCY_KEY', '请求缺少有效的幂等标识。');
  }
  return raw.trim();
}

function parseQuotaInt(raw: unknown, field: string, min: number, max: number): number {
  const num = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new AppError(400, 'INVALID_QUOTA', `${field} 须在 ${min} 至 ${max} 之间。`);
  }
  return num;
}

function isBinaryFormFile(
  value: unknown,
): value is { readonly size: number; arrayBuffer(): Promise<ArrayBuffer> } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'size' in value &&
    typeof (value as { size?: unknown }).size === 'number' &&
    'arrayBuffer' in value &&
    typeof (value as { arrayBuffer?: unknown }).arrayBuffer === 'function'
  );
}

function mimeToExt(mime: SupportedImageMime): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
  }
}

async function readLimitedBody(request: Request, limit: number): Promise<Uint8Array> {
  const tooLarge = new AppError(413, 'PAYLOAD_TOO_LARGE', '请求体体积超过限制。');
  if (Number(request.headers.get('Content-Length')) > limit) throw tooLarge;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw tooLarge;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function parseJsonObject(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const contentType = request.headers.get('Content-Type')?.toLowerCase() ?? '';
  if (!contentType.includes('application/json')) {
    throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', '请使用 application/json 格式提交。');
  }
  const buffer = await readLimitedBody(request, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(buffer));
  } catch {
    throw new AppError(400, 'INVALID_JSON', '请求体不是有效的 JSON。');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AppError(400, 'INVALID_JSON', '请求体必须为 JSON 对象。');
  }
  return parsed as Record<string, unknown>;
}

function buildBinaryImageResponse(params: {
  readonly bytes: Uint8Array;
  readonly mimeType: SupportedImageMime;
  readonly clipId: string;
  readonly download: boolean;
  readonly extraHeaders?: HeadersInit;
}): Response {
  const headers = new Headers(params.extraHeaders);
  headers.set('Content-Type', params.mimeType);
  headers.set('Content-Length', String(params.bytes.byteLength));
  const ext = mimeToExt(params.mimeType);
  headers.set(
    'Content-Disposition',
    params.download ? `attachment; filename="${params.clipId}.${ext}"` : 'inline',
  );
  applyApiSecurityHeaders(headers);
  return new Response(params.bytes, { status: 200, headers });
}

function getClientIp(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
  if (cfIp) return cfIp;
  const xff = request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim();
  return xff || 'unknown-client';
}

function sessionCookieHeaders(params: {
  readonly rawToken: string;
  readonly session: SessionRow;
  readonly appOrigin: string;
  readonly nowMs: number;
}): HeadersInit {
  const effectiveExpiry = Math.min(params.session.idle_expires_at, params.session.absolute_expires_at);
  const maxAgeSeconds = Math.max(0, Math.floor((effectiveExpiry - params.nowMs) / 1000));
  return {
    'Set-Cookie': buildSessionSetCookie({
      token: params.rawToken,
      appOrigin: params.appOrigin,
      maxAgeSeconds,
    }),
  };
}

async function buildUserSessionResponse(params: {
  readonly db: D1Database;
  readonly filesEnabled: boolean;
  readonly config: RuntimeConfig;
  readonly keyRing: KeyRing;
  readonly user: UserRow;
  readonly session: SessionRow;
  readonly nowMs: number;
  readonly includeClips?: boolean;
  readonly getDbSizeOverride?: () => Promise<number | null>;
}): Promise<SessionResponse> {
  const shouldIncludeClips = Boolean(params.includeClips) && params.user.must_change_password === 0;
  const [csrfToken, { siteStats, dbBytes }, initialClips] = await Promise.all([
    params.keyRing.createCsrfToken({
      scope: 'session',
      userId: params.user.id,
      bindingId: params.session.id,
      issuedAt: params.session.created_at,
    }),
    getSiteStatsWithDbSize(params.db, params.config, params.getDbSizeOverride),
    shouldIncludeClips
      ? listUserClips({
          db: params.db,
          userId: params.user.id,
          kind: 'all',
          cursor: null,
          limit: LIMITS.DEFAULT_PAGE_SIZE,
          nowMs: params.nowMs,
          keyRing: params.keyRing,
        })
      : Promise.resolve(undefined),
  ]);

  const defaultTtl = normalizeUserTtl(params.user.default_ttl_seconds, DEFAULT_TTL_SECONDS);
  const maxTtl = normalizeUserTtl(params.user.max_ttl_seconds, MAX_TTL_SECONDS);

  return {
    user: {
      id: params.user.id,
      email: params.user.email,
      role: params.user.role,
      mustChangePassword: params.user.must_change_password === 1,
      defaultTtlSeconds: defaultTtl <= maxTtl ? defaultTtl : maxTtl,
      maxTtlSeconds: maxTtl,
      lastLoginAt: params.user.last_login_at,
    },
    session: toSessionSnapshot(params.session),
    csrfToken,
    revision: params.user.revision,
    serverTime: params.nowMs,
    usage: buildUsageSnapshot(params.user),
    siteStatus: computeSiteStatus({ siteStats, dbBytes, config: params.config }),
    limits: buildLimitsSnapshot(params.config, {
      maxItems: params.user.max_items,
      maxBytes: params.user.max_bytes,
      defaultTtl,
      maxTtl,
      filesEnabled: params.filesEnabled,
    }),
    ...(initialClips ? { initialClips } : {}),
  };
}

export function createApp(deps: AppDeps = {}) {
  const nowFn = deps.now ?? (() => Date.now());
  const log = deps.log ?? defaultSafeLogger;

  // Protected strictly by Cloudflare Access JWT + SUPER_ADMIN_EMAIL + persistent subject binding
  async function handleAdminApi(
    request: Request,
    env: Env,
    config: RuntimeConfig,
    keyRing: KeyRing,
    expectedOrigin: string,
    nowMs: number,
  ): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    const identity = await authenticateAccessAdmin({
      request,
      config,
      nowMs,
      ...(deps.fetchJwks ? { fetchJwks: deps.fetchJwks } : {}),
    });

    const adminUser = await resolveOrCreateSuperAdmin({
      db: env.DB,
      identity,
      config,
      nowMs,
    });

    const isMutation =
      method === 'POST' || method === 'DELETE' || method === 'PUT' || method === 'PATCH';
    if (isMutation) {
      await enforceMutationSecurity({
        request,
        expectedOrigin,
        keyRing,
        csrfBinding: {
          scope: 'admin',
          userId: adminUser.id,
          bindingId: identity.subject,
          issuedAt: identity.tokenIat,
        },
      });
    }

    if (pathname === '/admin/api/session') {
      if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
      const [csrfToken, activeSessionCount] = await Promise.all([
        keyRing.createCsrfToken({
          scope: 'admin',
          userId: adminUser.id,
          bindingId: identity.subject,
          issuedAt: identity.tokenIat,
        }),
        countActiveUserSessions(env.DB, adminUser.id, nowMs),
      ]);
      const body: AdminSessionResponse = {
        admin: {
          id: adminUser.id,
          email: adminUser.email,
          hasPassword: adminUser.password_hash !== null && adminUser.password_hash.length > 0,
          mustChangePassword: adminUser.must_change_password === 1,
          lastLoginAt: adminUser.last_login_at,
          activeSessionCount,
        },
        csrfToken,
        serverTime: nowMs,
      };
      return jsonResponse(body);
    }

    if (pathname === '/admin/api/overview') {
      if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
      const overview = await adminGetOverview({
        db: env.DB,
        config,
        nowMs,
        ...(deps.getDbSizeOverride ? { getDbSizeOverride: deps.getDbSizeOverride } : {}),
      });
      return jsonResponse(overview);
    }

    if (pathname === '/admin/api/recovery/password') {
      if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
      const payload = await parseJsonObject(request, 4096);
      const newPassword = validatePasswordStrength(payload['newPassword']);
      const signIn = payload['signInToPersonalSpace'] === true;
      const deviceLabel = sanitizeDeviceAlias(payload['deviceAlias']);
      const userAgent = sanitizeUserAgent(request.headers.get('User-Agent'));

      const newPasswordHash = await hashPassword(newPassword);
      const { rawToken, session } = await setSuperAdminPasswordAtomic({
        db: env.DB,
        adminUserId: adminUser.id,
        newPasswordHash,
        signIn,
        deviceLabel,
        userAgent,
        nowMs,
      });

      const extraHeaders =
        rawToken && session
          ? sessionCookieHeaders({ rawToken, session, appOrigin: config.appOrigin, nowMs })
          : undefined;

      return jsonResponse(
        {
          ok: true,
          signedIn: Boolean(rawToken && session),
          serverTime: nowMs,
        },
        200,
        extraHeaders,
      );
    }

    if (pathname === '/admin/api/users') {
      if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
      const payload = await parseJsonObject(request, 4096);
      const email = normalizeEmailStrict(payload['email']);
      if (!email) {
        throw new AppError(400, 'INVALID_EMAIL', '请输入有效的邮箱地址。');
      }
      const tempPassword = validatePasswordStrength(payload['temporaryPassword']);
      const maxItems =
        payload['maxItems'] !== undefined
          ? parseQuotaInt(payload['maxItems'], '最大条数', 1, LIMITS.USER_QUOTA_ITEMS_HARD_CAP)
          : config.userMaxItems;
      const maxBytes =
        payload['maxBytes'] !== undefined
          ? parseQuotaInt(
              payload['maxBytes'],
              '最大容量（字节）',
              1024 * 1024,
              LIMITS.USER_QUOTA_BYTES_HARD_CAP,
            )
          : config.userMaxBytes;
      const maxTtlSeconds = parseTtlSeconds(payload['maxTtlSeconds'], MAX_TTL_SECONDS);
      const rawDefaultTtl = parseTtlSeconds(payload['defaultTtlSeconds'], DEFAULT_TTL_SECONDS);
      if (rawDefaultTtl > maxTtlSeconds) {
        throw new AppError(400, 'INVALID_TTL', '默认留存时长不能超过最大留存期限。');
      }

      const passwordHash = await hashPassword(tempPassword);
      const created = await adminCreateUser({
        db: env.DB,
        config,
        email,
        passwordHash,
        maxItems,
        maxBytes,
        defaultTtlSeconds: rawDefaultTtl,
        maxTtlSeconds,
        nowMs,
      });
      return jsonResponse({ user: created, serverTime: nowMs }, 201);
    }

    // /admin/api/users/:id, /reset-password, /sessions, /revoke-sessions, /sessions/:sessionId
    const userMatch =
      /^\/admin\/api\/users\/([^/]+)(?:\/(reset-password|sessions|revoke-sessions)(?:\/([^/]+))?)?$/.exec(
        pathname,
      );
    if (userMatch) {
      const targetIdRaw = userMatch[1] ?? '';
      const subAction = userMatch[2];
      const subId = userMatch[3];

      if (!USER_ID_RE.test(targetIdRaw)) {
        throw new AppError(404, 'USER_NOT_FOUND', '目标用户不存在。');
      }
      const targetUserId = targetIdRaw as UserId;

      if (!subAction) {
        if (method !== 'PATCH') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const payload = await parseJsonObject(request, 4096);
        if ('role' in payload) {
          throw new AppError(400, 'ROLE_CHANGE_FORBIDDEN', '不允许通过接口修改用户角色或提权。');
        }

        let status: UserStatus | undefined;
        if (payload['status'] !== undefined) {
          if (payload['status'] !== 'active' && payload['status'] !== 'disabled') {
            throw new AppError(400, 'INVALID_STATUS', '账号状态仅支持 active 或 disabled。');
          }
          status = payload['status'];
        }
        const maxItems =
          payload['maxItems'] !== undefined
            ? parseQuotaInt(payload['maxItems'], '最大条数', 1, LIMITS.USER_QUOTA_ITEMS_HARD_CAP)
            : undefined;
        const maxBytes =
          payload['maxBytes'] !== undefined
            ? parseQuotaInt(
                payload['maxBytes'],
                '最大容量（字节）',
                1024 * 1024,
                LIMITS.USER_QUOTA_BYTES_HARD_CAP,
              )
            : undefined;
        const maxTtlSeconds =
          payload['maxTtlSeconds'] !== undefined
            ? parseTtlSeconds(payload['maxTtlSeconds'], MAX_TTL_SECONDS)
            : undefined;
        const defaultTtlSeconds =
          payload['defaultTtlSeconds'] !== undefined
            ? parseTtlSeconds(payload['defaultTtlSeconds'], DEFAULT_TTL_SECONDS)
            : undefined;

        if (
          defaultTtlSeconds !== undefined &&
          maxTtlSeconds !== undefined &&
          defaultTtlSeconds > maxTtlSeconds
        ) {
          throw new AppError(400, 'INVALID_TTL', '默认留存时长不能超过最大留存期限。');
        }

        const updated = await adminUpdateUser({
          db: env.DB,
          targetUserId,
          ...(status !== undefined ? { status } : {}),
          ...(maxItems !== undefined ? { maxItems } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(defaultTtlSeconds !== undefined ? { defaultTtlSeconds } : {}),
          ...(maxTtlSeconds !== undefined ? { maxTtlSeconds } : {}),
          nowMs,
        });
        return jsonResponse({ user: updated, serverTime: nowMs });
      }

      if (subAction === 'reset-password' && !subId) {
        if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const payload = await parseJsonObject(request, 4096);
        const tempPassword = validatePasswordStrength(payload['temporaryPassword']);
        const newPasswordHash = await hashPassword(tempPassword);
        const result = await adminResetOrdinaryUserPasswordAtomic({
          db: env.DB,
          targetUserId,
          newPasswordHash,
          nowMs,
        });
        return jsonResponse({ ok: true, ...result, serverTime: nowMs });
      }

      if (subAction === 'revoke-sessions' && !subId) {
        if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const revokedCount = await revokeAllUserSessions({
          db: env.DB,
          userId: targetUserId,
          nowMs,
          reason: 'admin_force_logout',
        });
        return jsonResponse({ ok: true, revokedCount, serverTime: nowMs });
      }

      if (subAction === 'sessions') {
        if (!subId) {
          if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
          const sessions = await listUserSessionsForAdmin({
            db: env.DB,
            targetUserId,
            nowMs,
          });
          return jsonResponse({ sessions, serverTime: nowMs });
        }

        if (method !== 'DELETE') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        if (!SESSION_ID_RE.test(subId)) {
          throw new AppError(404, 'SESSION_NOT_FOUND', '会话不存在。');
        }
        const revoked = await revokeSessionById({
          db: env.DB,
          userId: targetUserId,
          sessionId: subId,
          nowMs,
          reason: 'admin_force_logout_device',
        });
        if (!revoked) {
          throw new AppError(404, 'SESSION_NOT_FOUND', '会话不存在或已下线。');
        }
        return jsonResponse({ ok: true, revoked: true, serverTime: nowMs });
      }
    }

    throw new AppError(404, 'NOT_FOUND', '管理接口路径不存在。');
  }

  async function handleApi(request: Request, env: Env): Promise<Response> {
    const startMs = nowFn();
    const requestId = crypto.randomUUID();
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    try {
      if (method === 'OPTIONS') {
        throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持跨域预检请求。');
      }

      // Fail closed if Access, SUPER_ADMIN_EMAIL, APP_ORIGIN, or CLIP_ENC_KEYS is missing/invalid
      const config = loadRuntimeConfig(env);
      const keyRing = getKeyRing(config.encKeysRaw);
      const expectedOrigin = validateRequestOrigin(request, config);
      const nowMs = nowFn();

      // Admin API namespace: ALWAYS requires Cloudflare Access JWT + SUPER_ADMIN_EMAIL
      if (pathname.startsWith('/admin/api/')) {
        return await handleAdminApi(request, env, config, keyRing, expectedOrigin, nowMs);
      }

      // Reject any self-registration endpoint explicitly
      if (pathname === '/api/v1/auth/register' || pathname === '/api/v1/register') {
        throw new AppError(403, 'REGISTRATION_DISABLED', '本服务不开放公开注册，请联系管理员开通账号。');
      }

      // Email + Password login (no prior session cookie required; enforces Origin + rate limit + constant-time verify)
      if (pathname === '/api/v1/auth/login') {
        if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        enforceMutationOrigin(request, expectedOrigin);

        const payload = await parseJsonObject(request, 4096);
        const email = normalizeEmailStrict(payload['email']);
        const password = typeof payload['password'] === 'string' ? payload['password'] : '';
        if (!email || password.length === 0 || password.length > 256) {
          throw new AppError(401, 'INVALID_CREDENTIALS', '邮箱或密码错误，或账号暂不可用。');
        }

        const [emailHash, ipHash] = await Promise.all([
          sha256Hex(`email:${email}`),
          sha256Hex(`ip:${getClientIp(request)}`),
        ]);
        await checkLoginRateLimit({ db: env.DB, emailHash, ipHash, nowMs });

        const user = await getUserByEmailForLogin(env.DB, email);
        const storedHash =
          user && user.status === 'active' && user.password_hash ? user.password_hash : null;
        const verified = await verifyPassword(password, storedHash);

        if (!user || user.status !== 'active' || !verified) {
          await recordLoginFailure({ db: env.DB, emailHash, ipHash, nowMs, config });
          throw new AppError(401, 'INVALID_CREDENTIALS', '邮箱或密码错误，或账号暂不可用。');
        }

        await clearEmailLoginFailures({ db: env.DB, emailHash });
        const deviceLabel = sanitizeDeviceAlias(payload['deviceAlias']);
        const userAgent = sanitizeUserAgent(request.headers.get('User-Agent'));
        const { rawToken, session } = await createUserSession({
          db: env.DB,
          expectedHash: user.password_hash,
          userId: user.id,
          deviceLabel,
          userAgent,
          nowMs,
        });

        const freshUser: UserRow = { ...user, last_login_at: nowMs };
        const body = await buildUserSessionResponse({
          db: env.DB,
          filesEnabled: Boolean(env.FILES),
          config,
          keyRing,
          user: freshUser,
          session,
          nowMs,
          includeClips: true,
          ...(deps.getDbSizeOverride ? { getDbSizeOverride: deps.getDbSizeOverride } : {}),
        });

        return jsonResponse(
          body,
          200,
          sessionCookieHeaders({ rawToken, session, appOrigin: config.appOrigin, nowMs }),
        );
      }

      // All other /api/v1/* endpoints require a valid revocable server-side app session cookie
      const rawSessionToken = extractSessionToken(request, config.appOrigin);
      if (!rawSessionToken) {
        throw new AppError(401, 'AUTH_REQUIRED', '登录态缺失或已过期，请使用邮箱和密码登录。');
      }

      const authResult = await authenticateSessionToken({
        db: env.DB,
        rawToken: rawSessionToken,
        nowMs,
      });
      if (!authResult) {
        const clearHeaders = { 'Set-Cookie': buildSessionClearCookie(config.appOrigin) };
        return jsonResponse(
          {
            error: {
              code: 'AUTH_SESSION_EXPIRED',
              message: '登录会话已失效或已被撤销，请重新登录。',
            },
          },
          401,
          clearHeaders,
        );
      }

      const { user } = authResult;
      let currentSession = authResult.session;

      // Prevent stale tabs from mixing two users' data across account switches
      const expectedUser = request.headers.get('X-Clip-User');
      if (expectedUser !== null && expectedUser !== '' && expectedUser !== user.id) {
        throw new AppError(401, 'AUTH_ACCOUNT_CHANGED', '登录账号已切换，请刷新页面。');
      }

      // Enforce Origin + Sec-Fetch-Site + session-bound CSRF token on all mutating methods
      const isMutation =
        method === 'POST' || method === 'DELETE' || method === 'PUT' || method === 'PATCH';
      if (isMutation) {
        await enforceMutationSecurity({
          request,
          expectedOrigin,
          keyRing,
          csrfBinding: {
            scope: 'session',
            userId: user.id,
            bindingId: currentSession.id,
            issuedAt: currentSession.created_at,
          },
        });
      }

      // Passive session inspection (NEVER renews idle sliding window!)
      if (pathname === '/api/v1/session') {
        if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const withClips = url.searchParams.get('withClips') === '1';
        const body = await buildUserSessionResponse({
          db: env.DB,
          filesEnabled: Boolean(env.FILES),
          config,
          keyRing,
          user,
          session: currentSession,
          nowMs,
          includeClips: withClips,
          ...(deps.getDbSizeOverride ? { getDbSizeOverride: deps.getDbSizeOverride } : {}),
        });
        return jsonResponse(body);
      }

      // Logout (revokes server-side session immediately and clears cookie)
      if (pathname === '/api/v1/auth/logout' || pathname === '/api/v1/logout') {
        if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        await revokeSessionById({
          db: env.DB,
          userId: user.id,
          sessionId: currentSession.id,
          nowMs,
          reason: 'user_logout',
        });
        return jsonResponse(
          { ok: true },
          200,
          { 'Set-Cookie': buildSessionClearCookie(config.appOrigin) },
        );
      }

      // Self-service password change (allowed even when must_change_password === 1)
      if (pathname === '/api/v1/auth/change-password') {
        if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const payload = await parseJsonObject(request, 4096);
        const currentPassword =
          typeof payload['currentPassword'] === 'string' ? payload['currentPassword'] : '';
        const newPassword = validatePasswordStrength(payload['newPassword']);

        if (currentPassword.length === 0) {
          throw new AppError(400, 'CURRENT_PASSWORD_REQUIRED', '请输入当前密码。');
        }
        if (currentPassword === newPassword) {
          throw new AppError(400, 'PASSWORD_UNCHANGED', '新密码不能与当前密码相同。');
        }

        const currentOk = await verifyPassword(currentPassword, user.password_hash);
        if (!currentOk) {
          throw new AppError(401, 'CURRENT_PASSWORD_INVALID', '当前密码不正确。');
        }

        const newPasswordHash = await hashPassword(newPassword);
        const changed = await changeOwnPasswordAtomic({
          db: env.DB,
          expectedHash: user.password_hash,
          sessionId: currentSession.id,
          userId: user.id,
          newPasswordHash,
          deviceLabel: currentSession.device_label,
          userAgent: sanitizeUserAgent(request.headers.get('User-Agent')),
          nowMs,
        });

        const body = await buildUserSessionResponse({
          db: env.DB,
          filesEnabled: Boolean(env.FILES),
          config,
          keyRing,
          user: changed.user,
          session: changed.session,
          nowMs,
          includeClips: true,
          ...(deps.getDbSizeOverride ? { getDbSizeOverride: deps.getDbSizeOverride } : {}),
        });
        return jsonResponse(
          body,
          200,
          sessionCookieHeaders({
            rawToken: changed.rawToken,
            session: changed.session,
            appOrigin: config.appOrigin,
            nowMs,
          }),
        );
      }

      // Enforce forced password change before any clipboard access
      if (user.must_change_password === 1) {
        throw new AppError(
          403,
          'PASSWORD_CHANGE_REQUIRED',
          '首次登录或密码重置后必须先修改密码，方可访问个人剪贴板。',
        );
      }

      // Background poll endpoint: STRICTLY passive, NEVER renews idle sliding window!
      if (pathname === '/api/v1/sync') {
        if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const { siteStats, dbBytes } = await getSiteStatsWithDbSize(
          env.DB,
          config,
          deps.getDbSizeOverride,
        );
        const body: SyncResponse = {
          revision: user.revision,
          serverTime: nowMs,
          usage: buildUsageSnapshot(user),
          siteStatus: computeSiteStatus({ siteStats, dbBytes, config }),
        };
        return jsonResponse(body);
      }

      // Real-activity sliding renewal helper (only on mutations or explicit interactive reads)
      const isInteractiveActivity =
        isMutation || request.headers.get('X-Clip-Activity')?.trim().toLowerCase() === 'interactive';
      let renewedCookieHeaders: HeadersInit | undefined;
      if (isInteractiveActivity) {
        const touched = await touchSessionIfEligible({
          db: env.DB,
          session: currentSession,
          nowMs,
        });
        currentSession = touched.session;
        if (touched.renewed) {
          renewedCookieHeaders = sessionCookieHeaders({
            rawToken: rawSessionToken,
            session: currentSession,
            appOrigin: config.appOrigin,
            nowMs,
          });
        }
      }

      if (pathname === '/api/v1/clips') {
        if (method === 'GET') {
          const kindRaw = url.searchParams.get('kind') ?? 'all';
          if (kindRaw !== 'all' && kindRaw !== 'text' && kindRaw !== 'image' && kindRaw !== 'file') {
            throw new AppError(400, 'INVALID_KIND', '筛选类型仅支持 all、text、image 或 file。');
          }
          const limitRaw = url.searchParams.get('limit');
          let limit: number = LIMITS.DEFAULT_PAGE_SIZE;
          if (limitRaw !== null && limitRaw !== '') {
            const parsedLimit = Number.parseInt(limitRaw, 10);
            if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > LIMITS.MAX_PAGE_SIZE) {
              throw new AppError(400, 'INVALID_LIMIT', `每页数量需在 1-${LIMITS.MAX_PAGE_SIZE} 之间。`);
            }
            limit = parsedLimit;
          }
          const cursorRaw = url.searchParams.get('cursor');
          let cursor: number | null = null;
          if (cursorRaw !== null && cursorRaw !== '') {
            const parsedCursor = Number.parseInt(cursorRaw, 10);
            if (!Number.isInteger(parsedCursor) || parsedCursor <= 0) {
              throw new AppError(400, 'INVALID_CURSOR', '分页游标无效。');
            }
            cursor = parsedCursor;
          }

          const [{ items, nextCursor }, { siteStats, dbBytes }] = await Promise.all([
            listUserClips({
              db: env.DB,
              userId: user.id,
              kind: kindRaw,
              cursor,
              limit,
              nowMs,
              keyRing,
            }),
            getSiteStatsWithDbSize(env.DB, config, deps.getDbSizeOverride),
          ]);

          const body: ClipListResponse = {
            items,
            nextCursor,
            revision: user.revision,
            serverTime: nowMs,
            usage: buildUsageSnapshot(user),
            siteStatus: computeSiteStatus({ siteStats, dbBytes, config }),
          };
          return jsonResponse(body, 200, renewedCookieHeaders);
        }

        if (method === 'DELETE') {
          const payload = await parseJsonObject(request, 2048);
          if (payload['confirm'] !== 'CLEAR_ALL') {
            throw new AppError(400, 'CONFIRMATION_REQUIRED', '清空全部记录需要二次确认。');
          }
          const result = await clearAllUserClips({
            db: env.DB,
            userId: user.id,
            nowMs,
          });
          await deleteClipPrefixesBestEffort({
            bucket: env.FILES,
            userId: user.id,
            clipIds: result.deletedFileClipIds,
            onError: () => {
              log({
                level: 'error',
                event: 'r2_delete_failed',
                requestId,
                method,
                path: pathname,
              });
            },
          });
          const body: ClearAllResponse = {
            deletedCount: result.deletedCount,
            revision: result.user.revision,
            serverTime: nowMs,
            usage: buildUsageSnapshot(result.user),
          };
          return jsonResponse(body, 200, renewedCookieHeaders);
        }

        throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
      }

      if (pathname === '/api/v1/clips/text') {
        if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const payload = await parseJsonObject(request, 6 * LIMITS.TEXT_MAX_BYTES + 2048);
        const text = payload['text'];
        if (typeof text !== 'string') {
          throw new AppError(400, 'TEXT_REQUIRED', '请输入要发送的文本内容。');
        }
        if (text.trim().length === 0) {
          throw new AppError(400, 'TEXT_BLANK', '不能发送空白文本。');
        }
        const textBytes = textEncoder.encode(text);
        if (textBytes.byteLength > LIMITS.TEXT_MAX_BYTES) {
          throw new AppError(
            413,
            'TEXT_TOO_LARGE',
            `文本超过上限（最大 ${Math.floor(LIMITS.TEXT_MAX_BYTES / 1024)} KiB UTF-8）。`,
          );
        }

        const deviceAlias = sanitizeDeviceAlias(payload['deviceAlias']);
        const ttlSeconds = DEFAULT_TTL_SECONDS;
        const idempotencyKey = parseIdempotencyKey(payload['idempotencyKey']);

        const created = await createClipAtomic({
          db: env.DB,
          user,
          config,
          keyRing,
          nowMs,
          ...(deps.getDbSizeOverride ? { getDbSizeOverride: deps.getDbSizeOverride } : {}),
          input: {
            kind: 'text',
            text,
            textBytes,
            textCharCount: Array.from(text).length,
            deviceAlias,
            ttlSeconds,
            idempotencyKey,
          },
        });

        const body: CreateClipResponse = {
          clip: created.clip,
          idempotentReplay: created.idempotentReplay,
          revision: created.user.revision,
          serverTime: nowMs,
          usage: buildUsageSnapshot(created.user),
        };
        return jsonResponse(body, created.idempotentReplay ? 200 : 201, renewedCookieHeaders);
      }

      if (pathname === '/api/v1/clips/image') {
        if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const contentType = request.headers.get('Content-Type')?.toLowerCase() ?? '';
        if (!contentType.includes('multipart/form-data')) {
          throw new AppError(
            415,
            'UNSUPPORTED_MEDIA_TYPE',
            '图片上传必须使用 multipart/form-data 二进制表单。',
          );
        }

        const payload = await readLimitedBody(
          request,
          LIMITS.IMAGE_PROCESSED_MAX_BYTES + LIMITS.THUMB_MAX_BYTES + 64 * 1024,
        );
        let formData: FormData;
        try {
          formData = await new Response(payload, {
            headers: { 'Content-Type': request.headers.get('Content-Type') ?? '' },
          }).formData();
        } catch {
          throw new AppError(400, 'INVALID_MULTIPART', '无法解析图片表单数据。');
        }

        const imageEntries = formData.getAll('image');
        const thumbEntries = formData.getAll('thumbnail');
        if (imageEntries.length !== 1 || thumbEntries.length !== 1) {
          throw new AppError(400, 'SINGLE_IMAGE_REQUIRED', '每次仅允许上传一张图片及其缩略图。');
        }

        const imagePart: unknown = imageEntries[0];
        const thumbPart: unknown = thumbEntries[0];
        if (!isBinaryFormFile(imagePart) || !isBinaryFormFile(thumbPart)) {
          throw new AppError(400, 'IMAGE_BINARY_REQUIRED', '图片和缩略图必须为二进制文件。');
        }

        if (imagePart.size > LIMITS.IMAGE_PROCESSED_MAX_BYTES) {
          throw new AppError(413, 'IMAGE_TOO_LARGE', '处理后主图不能超过 1 MiB，请裁剪或缩小后重试。');
        }
        if (thumbPart.size > LIMITS.THUMB_MAX_BYTES) {
          throw new AppError(413, 'THUMB_TOO_LARGE', '缩略图不能超过 32 KiB。');
        }

        const [imageBuffer, thumbBuffer] = await Promise.all([
          imagePart.arrayBuffer(),
          thumbPart.arrayBuffer(),
        ]);
        const imageBytes = new Uint8Array(imageBuffer);
        const thumbBytes = new Uint8Array(thumbBuffer);

        const imageCheck = validateImageBinary(imageBytes, {
          maxBytes: LIMITS.IMAGE_PROCESSED_MAX_BYTES,
          maxLongEdge: LIMITS.IMAGE_MAX_LONG_EDGE,
          maxPixels: LIMITS.IMAGE_MAX_PIXELS,
        });
        if (!imageCheck.ok) {
          throw new AppError(400, imageCheck.code, imageCheck.message);
        }

        const thumbCheck = validateImageBinary(thumbBytes, {
          maxBytes: LIMITS.THUMB_MAX_BYTES,
          maxLongEdge: LIMITS.THUMB_MAX_EDGE * 2,
          maxPixels: LIMITS.THUMB_MAX_EDGE * LIMITS.THUMB_MAX_EDGE * 4,
        });
        if (!thumbCheck.ok) {
          throw new AppError(400, thumbCheck.code, `缩略图校验失败：${thumbCheck.message}`);
        }

        const deviceAlias = sanitizeDeviceAlias(formData.get('deviceAlias'));
        const ttlSeconds = DEFAULT_TTL_SECONDS;
        const idempotencyKey = parseIdempotencyKey(formData.get('idempotencyKey'));

        const created = await createClipAtomic({
          db: env.DB,
          user,
          config,
          keyRing,
          nowMs,
          ...(deps.getDbSizeOverride ? { getDbSizeOverride: deps.getDbSizeOverride } : {}),
          input: {
            kind: 'image',
            imageBytes,
            imageMimeType: imageCheck.mimeType,
            imageWidth: imageCheck.width,
            imageHeight: imageCheck.height,
            thumbBytes,
            thumbMimeType: thumbCheck.mimeType,
            thumbWidth: thumbCheck.width,
            thumbHeight: thumbCheck.height,
            deviceAlias,
            ttlSeconds,
            idempotencyKey,
          },
        });

        const body: CreateClipResponse = {
          clip: created.clip,
          idempotentReplay: created.idempotentReplay,
          revision: created.user.revision,
          serverTime: nowMs,
          usage: buildUsageSnapshot(created.user),
        };
        return jsonResponse(body, created.idempotentReplay ? 200 : 201, renewedCookieHeaders);
      }

      if (pathname === '/api/v1/clips/file') {
        if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const bucket = requireFilesBucket(env.FILES);
        const payload = await parseJsonObject(request, 8 * 1024);
        const rawTotalBytes = payload['totalBytes'];
        const totalBytes = typeof rawTotalBytes === 'number' ? rawTotalBytes : Number.NaN;
        const created = await initFileUpload({
          db: env.DB,
          bucket,
          user,
          config,
          nowMs,
          fileName: sanitizeFileName(payload['fileName']),
          mimeType: sanitizeDeclaredMime(payload['mimeType']),
          totalBytes,
          deviceAlias: sanitizeDeviceAlias(payload['deviceAlias']),
          idempotencyKey: parseIdempotencyKey(payload['idempotencyKey']),
          ...(deps.getDbSizeOverride ? { getDbSizeOverride: deps.getDbSizeOverride } : {}),
        });
        return jsonResponse(created, created.idempotentReplay ? 200 : 201, renewedCookieHeaders);
      }

      const fileUploadAbort = /^\/api\/v1\/clips\/file\/uploads\/(upl_[a-f0-9]{32})$/.exec(pathname);
      if (fileUploadAbort) {
        if (method !== 'DELETE') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const bucket = requireFilesBucket(env.FILES);
        const result = await abortFileUpload({
          db: env.DB,
          bucket,
          userId: user.id,
          uploadId: fileUploadAbort[1] ?? '',
          nowMs,
        });
        return jsonResponse(result, 200, renewedCookieHeaders);
      }

      const fileChunkUpload = /^\/api\/v1\/clips\/file\/uploads\/(upl_[a-f0-9]{32})\/chunks\/(\d{1,6})$/.exec(
        pathname,
      );
      if (fileChunkUpload) {
        if (method !== 'PUT') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const bucket = requireFilesBucket(env.FILES);
        const uploadId = fileChunkUpload[1] ?? '';
        const chunkIndex = Number.parseInt(fileChunkUpload[2] ?? '', 10);
        const contentType = request.headers.get('Content-Type')?.toLowerCase() ?? '';
        if (!contentType.includes('application/octet-stream')) {
          throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', '文件分块必须使用 application/octet-stream。');
        }
        const plaintext = await readLimitedBody(request, LIMITS.FILE_CHUNK_BYTES);
        const stored = await putFileChunk({
          db: env.DB,
          bucket,
          keyRing,
          userId: user.id,
          uploadId,
          chunkIndex,
          plaintext,
          nowMs,
        });
        return jsonResponse(stored, stored.alreadyStored ? 200 : 201, renewedCookieHeaders);
      }

      const fileComplete = /^\/api\/v1\/clips\/file\/uploads\/(upl_[a-f0-9]{32})\/complete$/.exec(pathname);
      if (fileComplete) {
        if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const bucket = requireFilesBucket(env.FILES);
        const completed = await completeFileUpload({
          db: env.DB,
          bucket,
          user,
          config,
          uploadId: fileComplete[1] ?? '',
          nowMs,
          ...(deps.getDbSizeOverride ? { getDbSizeOverride: deps.getDbSizeOverride } : {}),
        });
        const body: CreateClipResponse = {
          clip: completed.clip,
          idempotentReplay: completed.idempotentReplay,
          revision: completed.user.revision,
          serverTime: nowMs,
          usage: completed.usage,
        };
        return jsonResponse(body, completed.idempotentReplay ? 200 : 201, renewedCookieHeaders);
      }

      const fileDownload = /^\/api\/v1\/clips\/(clp_[a-f0-9]{32})\/file\/chunks\/(\d{1,6})$/.exec(pathname);
      if (fileDownload) {
        if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        const bucket = requireFilesBucket(env.FILES);
        const bytes = await readFileChunk({
          db: env.DB,
          bucket,
          keyRing,
          userId: user.id,
          clipId: fileDownload[1] ?? '',
          chunkIndex: Number.parseInt(fileDownload[2] ?? '', 10),
        });
        const headers = new Headers(renewedCookieHeaders);
        headers.set('Content-Type', 'application/octet-stream');
        headers.set('Content-Length', String(bytes.byteLength));
        headers.set('Content-Disposition', 'attachment');
        headers.set('X-Content-Type-Options', 'nosniff');
        applyApiSecurityHeaders(headers);
        return new Response(bytes, { status: 200, headers });
      }

      const clipMatch = /^\/api\/v1\/clips\/([^/]+)(?:\/(thumb|image))?$/.exec(pathname);
      if (clipMatch) {
        const clipId = clipMatch[1] ?? '';
        const subResource = clipMatch[2];

        if (!CLIP_ID_RE.test(clipId)) {
          throw new AppError(404, 'CLIP_NOT_FOUND', '记录不存在或已过期。');
        }

        if (!subResource) {
          if (method === 'GET') {
            const detail = await getUserClipDetail({
              db: env.DB,
              userId: user.id,
              clipId,
              nowMs,
              keyRing,
            });
            if (!detail) {
              throw new AppError(404, 'CLIP_NOT_FOUND', '记录不存在或已过期。');
            }
            const responseBody: { readonly clip: ClipDetail; readonly serverTime: number } = {
              clip:
                detail.kind === 'text'
                  ? { ...detail.summary, text: detail.text }
                  : detail.kind === 'file'
                    ? detail.summary
                    : {
                        ...detail.summary,
                        imageUrl: `/api/v1/clips/${clipId}/image`,
                        thumbUrl: `/api/v1/clips/${clipId}/thumb`,
                      },
              serverTime: nowMs,
            };
            return jsonResponse(responseBody, 200, renewedCookieHeaders);
          }

          if (method === 'DELETE') {
            const result = await deleteUserClip({
              db: env.DB,
              userId: user.id,
              clipId,
              nowMs,
            });
            if (!result.deleted) {
              throw new AppError(404, 'CLIP_NOT_FOUND', '记录不存在或已删除。');
            }
            if (result.deletedKind === 'file') {
              await deleteClipPrefixesBestEffort({
                bucket: env.FILES,
                userId: user.id,
                clipIds: [clipId],
                onError: () => {
                  log({
                    level: 'error',
                    event: 'r2_delete_failed',
                    requestId,
                    method,
                    path: pathname,
                  });
                },
              });
            }
            const body: DeleteClipResponse = {
              deleted: true,
              revision: result.user.revision,
              serverTime: nowMs,
              usage: buildUsageSnapshot(result.user),
            };
            return jsonResponse(body, 200, renewedCookieHeaders);
          }

          throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        }

        if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');

        const blobKind = subResource === 'thumb' ? 'thumb' : 'image';
        const blob = await getUserClipBinaryBlob({
          db: env.DB,
          userId: user.id,
          clipId,
          blobKind,
          nowMs,
          keyRing,
        });
        if (!blob) {
          throw new AppError(404, 'CLIP_NOT_FOUND', '记录不存在或已过期。');
        }

        const download = blobKind === 'image' && url.searchParams.get('download') === '1';
        return buildBinaryImageResponse({
          bytes: blob.bytes,
          mimeType: blob.mimeType,
          clipId,
          download,
          ...(renewedCookieHeaders ? { extraHeaders: renewedCookieHeaders } : {}),
        });
      }

      throw new AppError(404, 'NOT_FOUND', '接口路径不存在。');
    } catch (err) {
      const appErr =
        err instanceof AppError
          ? err
          : new AppError(500, 'INTERNAL_ERROR', '服务处理请求时发生内部错误。');

      log({
        level: appErr.status >= 500 ? 'error' : 'warn',
        event: 'api_error',
        requestId,
        method,
        path: pathname,
        status: appErr.status,
        code: appErr.code,
        durationMs: nowFn() - startMs,
      });

      return errorResponse(appErr);
    }
  }

  async function handleScheduled(env: Env): Promise<{
    readonly deletedCount: number;
    readonly cleanedTombstones: number;
  }> {
    const nowMs = nowFn();
    let totalDeleted = 0;
    let totalTombstones = 0;

    for (let round = 0; round < 5; round += 1) {
      const res = await reclaimExpiredClips({
        db: env.DB,
        nowMs,
        batchSize: LIMITS.CLEANUP_BATCH_SIZE,
        cleanHousekeeping: round === 0,
      });
      totalDeleted += res.deletedCount;
      totalTombstones += res.cleanedTombstones;
      if (res.deletedCount < LIMITS.CLEANUP_BATCH_SIZE) {
        break;
      }
    }

    await purgeExpiredFileUploads({ db: env.DB, bucket: env.FILES, nowMs });

    log({
      level: 'info',
      event: 'cron_cleanup',
      requestId: crypto.randomUUID(),
      meta: {
        deletedCount: totalDeleted,
        cleanedTombstones: totalTombstones,
      },
    });

    return {
      deletedCount: totalDeleted,
      cleanedTombstones: totalTombstones,
    };
  }

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin/api/')) {
        return handleApi(request, env);
      }
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return errorResponse(new AppError(404, 'NOT_FOUND', '资源不存在。'));
    },
    scheduled: handleScheduled,
  };
}
