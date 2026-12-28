import {
  DEFAULT_TTL_SECONDS,
  LIMITS,
  MAX_TTL_SECONDS,
  POLLING,
  SESSION_POLICY,
  isAllowedTtl,
  isSupportedImageMime,
  type AllowedTtlSeconds,
  type SupportedImageMime,
} from '../shared/constants';
import type {
  AdminOverviewResponse,
  AdminUserSessionItem,
  AdminUserSummary,
  ClipSummary,
  ImageClipSummary,
  SessionInfoSnapshot,
  SiteStatusSnapshot,
  TextClipSummary,
  UsageSnapshot,
  UserRole,
  UserStatus,
} from '../shared/types';
import type { RuntimeConfig } from './config';
import type { EncryptedBlobPayload, KeyRing } from './crypto';
import { generateOpaqueToken, sha256Hex } from './password';
import {
  AppError,
  type BlobKind,
  type SessionId,
  type UserId,
  type VerifiedIdentity,
} from './types';

const textDecoder = new TextDecoder();

export interface UserRow {
  readonly id: UserId;
  readonly auth_issuer: string;
  readonly auth_subject: string;
  readonly email: string;
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly password_hash: string | null;
  readonly must_change_password: number;
  readonly password_updated_at: number | null;
  readonly last_login_at: number | null;
  readonly default_ttl_seconds: number;
  readonly max_ttl_seconds: number;
  readonly revision: number;
  readonly item_count: number;
  readonly total_bytes: number;
  readonly max_items: number;
  readonly max_bytes: number;
  readonly created_at: number;
}

export interface SessionRow {
  readonly id: SessionId;
  readonly user_id: UserId;
  readonly token_hash: string;
  readonly device_label: string;
  readonly user_agent: string;
  readonly created_at: number;
  readonly last_active_at: number;
  readonly idle_expires_at: number;
  readonly absolute_expires_at: number;
  readonly revoked_at: number | null;
  readonly revoke_reason: string | null;
}

interface SiteStatsRow {
  readonly total_items: number;
  readonly total_payload_bytes: number;
  readonly max_payload_bytes: number;
}

interface ClipDbRow {
  readonly sort_id: number;
  readonly id: string;
  readonly user_id: string;
  readonly kind: 'text' | 'image';
  readonly device_alias: string;
  readonly idempotency_key: string;
  readonly payload_bytes: number;
  readonly text_char_count: number | null;
  readonly mime_type: string;
  readonly image_width: number | null;
  readonly image_height: number | null;
  readonly image_bytes: number | null;
  readonly thumb_mime_type: string | null;
  readonly thumb_width: number | null;
  readonly thumb_height: number | null;
  readonly thumb_bytes: number | null;
  readonly ttl_seconds: number;
  readonly created_at: number;
  readonly expires_at: number;
  readonly text_key_version?: string | null;
  readonly text_nonce?: unknown;
  readonly text_ciphertext?: unknown;
}

interface BlobDbRow {
  readonly key_version: string;
  readonly nonce: unknown;
  readonly ciphertext: unknown;
  readonly mime_type: string;
  readonly thumb_mime_type: string | null;
  readonly expires_at: number;
}

const USER_SELECT_COLS = `
  id, auth_issuer, auth_subject, email, role, status,
  password_hash, must_change_password, password_updated_at, last_login_at,
  default_ttl_seconds, max_ttl_seconds,
  revision, item_count, total_bytes, max_items, max_bytes, created_at
`;

function randomPrefixedId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return `${prefix}_${hex}`;
}

export function normalizeUserTtl(raw: number, fallback: AllowedTtlSeconds): AllowedTtlSeconds {
  return isAllowedTtl(raw) ? raw : fallback;
}

export function toSessionSnapshot(session: SessionRow): SessionInfoSnapshot {
  return {
    id: session.id,
    deviceLabel: session.device_label,
    createdAt: session.created_at,
    lastActiveAt: session.last_active_at,
    idleExpiresAt: session.idle_expires_at,
    absoluteExpiresAt: session.absolute_expires_at,
  };
}

export function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value as number[]);
  }
  throw new AppError(500, 'BLOB_DECODE_ERROR', '数据库二进制对象格式无效。');
}

export function buildUsageSnapshot(user: UserRow): UsageSnapshot {
  return {
    itemCount: user.item_count,
    totalBytes: user.total_bytes,
    maxItems: user.max_items,
    maxBytes: user.max_bytes,
  };
}

export async function getDbSizeBytes(
  db: D1Database,
  override?: () => Promise<number | null>,
): Promise<number> {
  if (override) {
    const custom = await override();
    if (custom !== null) {
      return custom;
    }
  }
  try {
    const row = await db
      .prepare(
        'SELECT (SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) AS db_bytes',
      )
      .first<{ db_bytes: number | null }>();
    if (row && typeof row.db_bytes === 'number' && Number.isFinite(row.db_bytes)) {
      return row.db_bytes;
    }
  } catch {
    // Fallback if pragma is restricted
  }
  return 0;
}

export function computeSiteStatus(params: {
  readonly siteStats: SiteStatsRow;
  readonly dbBytes: number;
  readonly config: RuntimeConfig;
}): SiteStatusSnapshot {
  const payloadRatio =
    params.config.siteMaxPayloadBytes > 0
      ? params.siteStats.total_payload_bytes / params.config.siteMaxPayloadBytes
      : 0;
  const dbRatio =
    params.config.siteDbStopBytes > 0 ? params.dbBytes / params.config.siteDbStopBytes : 0;
  const budgetRatio = Math.min(1, Math.max(payloadRatio, dbRatio));
  const dbWarning = params.dbBytes >= params.config.siteDbWarnBytes;
  const dbWriteBlocked = params.dbBytes >= params.config.siteDbStopBytes;
  const payloadBlocked = params.siteStats.total_payload_bytes >= params.config.siteMaxPayloadBytes;

  if (dbWriteBlocked || payloadBlocked || budgetRatio >= POLLING.BUDGET_STOP_RATIO) {
    const reason = dbWriteBlocked
      ? '单库容量已达保护上限（400 MB），已切换为手动刷新并暂停新增，仍可读取和删除。'
      : '站点空间预算已达 90% 上限，已切换为手动刷新并暂停新增，请清理旧记录。';
    return {
      syncMode: 'manual_only',
      writesAllowed: false,
      budgetRatio: Number(budgetRatio.toFixed(4)),
      dbWarning: true,
      dbWriteBlocked: dbWriteBlocked || payloadBlocked,
      reason,
    };
  }

  if (dbWarning || budgetRatio >= POLLING.BUDGET_WARN_RATIO) {
    const reason = dbWarning
      ? '单库实际用量已超过 350 MB 预警线，自动刷新已放慢，请及时清理旧记录。'
      : '站点空间用量已超过 70% 预算线，自动刷新频率已自动放慢。';
    return {
      syncMode: 'degraded',
      writesAllowed: true,
      budgetRatio: Number(budgetRatio.toFixed(4)),
      dbWarning: true,
      dbWriteBlocked: false,
      reason,
    };
  }

  return {
    syncMode: 'normal',
    writesAllowed: true,
    budgetRatio: Number(budgetRatio.toFixed(4)),
    dbWarning: false,
    dbWriteBlocked: false,
    reason: null,
  };
}

export async function getSiteStatsWithDbSize(
  db: D1Database,
  config: RuntimeConfig,
  dbSizeOverride?: () => Promise<number | null>,
): Promise<{ readonly siteStats: SiteStatsRow; readonly dbBytes: number }> {
  const result = await db
    .prepare('SELECT total_items, total_payload_bytes, max_payload_bytes FROM site_stats WHERE id = 1')
    .all<SiteStatsRow>();
  let siteStats = result.results[0];
  if (!siteStats) {
    await db
      .prepare(
        'INSERT OR IGNORE INTO site_stats (id, total_items, total_payload_bytes, max_payload_bytes, updated_at) VALUES (1, 0, 0, ?1, 0)',
      )
      .bind(config.siteMaxPayloadBytes)
      .run();
    siteStats = {
      total_items: 0,
      total_payload_bytes: 0,
      max_payload_bytes: config.siteMaxPayloadBytes,
    };
  }

  if (dbSizeOverride) {
    const custom = await dbSizeOverride();
    if (custom !== null) {
      return { siteStats, dbBytes: custom };
    }
  }
  const metaSize = (result.meta as { size_after?: number } | undefined)?.size_after;
  const dbBytes =
    typeof metaSize === 'number' && Number.isFinite(metaSize) && metaSize > 0
      ? metaSize
      : await getDbSizeBytes(db);
  return { siteStats, dbBytes };
}

export async function getSiteStats(db: D1Database, config: RuntimeConfig): Promise<SiteStatsRow> {
  const { siteStats } = await getSiteStatsWithDbSize(db, config);
  return siteStats;
}

// Binds Cloudflare Access verified identity to the unique super_admin row.
// Preserves existing owner user.id, clips, and quotas; NEVER takes over a different subject by email alone.
export async function resolveOrCreateSuperAdmin(params: {
  readonly db: D1Database;
  readonly identity: VerifiedIdentity;
  readonly config: RuntimeConfig;
  readonly nowMs: number;
}): Promise<UserRow> {
  if (params.identity.email !== params.config.superAdminEmail) {
    throw new AppError(403, 'ADMIN_FORBIDDEN', '仅限唯一超级管理员访问管理入口。');
  }

  const existing = await params.db
    .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE auth_issuer = ?1 AND auth_subject = ?2`)
    .bind(params.identity.issuer, params.identity.subject)
    .first<UserRow>();

  if (existing) {
    if (existing.email !== params.identity.email) {
      throw new AppError(
        403,
        'IDENTITY_MISMATCH',
        '当前身份邮箱与历史绑定记录不一致，已拒绝访问。',
      );
    }
    if (existing.role !== 'super_admin' || existing.status !== 'active') {
      await params.db
        .prepare(
          "UPDATE users SET role = 'super_admin', status = 'active', updated_at = ?1 WHERE id = ?2",
        )
        .bind(params.nowMs, existing.id)
        .run();
      return { ...existing, role: 'super_admin', status: 'active' };
    }
    return existing;
  }

  // Prevent email-only takeover of an existing historical user row bound to a different subject
  const emailOwner = await params.db
    .prepare('SELECT id FROM users WHERE email = ?1')
    .bind(params.identity.email)
    .first<{ id: string }>();

  if (emailOwner) {
    throw new AppError(
      403,
      'IDENTITY_CONFLICT',
      '该邮箱已绑定到历史身份主体，账号重建或更换主体后不能自动接管历史数据。',
    );
  }

  const newUserId = randomPrefixedId('usr') as UserId;
  try {
    await params.db
      .prepare(
        `INSERT INTO users (
          id, auth_issuer, auth_subject, email, role, status,
          password_hash, must_change_password, default_ttl_seconds, max_ttl_seconds,
          revision, item_count, total_bytes, max_items, max_bytes, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, 'super_admin', 'active', NULL, 0, ?5, ?6, 0, 0, 0, ?7, ?8, ?9, ?9)`,
      )
      .bind(
        newUserId,
        params.identity.issuer,
        params.identity.subject,
        params.identity.email,
        DEFAULT_TTL_SECONDS,
        MAX_TTL_SECONDS,
        params.config.userMaxItems,
        params.config.userMaxBytes,
        params.nowMs,
      )
      .run();
  } catch {
    const raced = await params.db
      .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE auth_issuer = ?1 AND auth_subject = ?2`)
      .bind(params.identity.issuer, params.identity.subject)
      .first<UserRow>();
    if (raced && raced.email === params.identity.email) {
      return raced;
    }
    throw new AppError(403, 'IDENTITY_CONFLICT', '该邮箱已绑定到其他身份主体，已拒绝接管。');
  }

  return getUserById(params.db, newUserId);
}

export async function getUserById(db: D1Database, userId: UserId): Promise<UserRow> {
  const row = await db
    .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?1`)
    .bind(userId)
    .first<UserRow>();
  if (!row) {
    throw new AppError(401, 'USER_NOT_FOUND', '用户状态异常，请重新登录。');
  }
  return row;
}

export async function getUserByEmailForLogin(db: D1Database, email: string): Promise<UserRow | null> {
  return db
    .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE email = ?1`)
    .bind(email)
    .first<UserRow>();
}

// Login brute-force protection (hashed email + hashed IP windows, never stores raw failed emails/IPs)
export async function checkLoginRateLimit(params: {
  readonly db: D1Database;
  readonly emailHash: string;
  readonly ipHash: string;
  readonly nowMs: number;
}): Promise<void> {
  const rows = await params.db
    .prepare(
      `SELECT scope, locked_until FROM login_rate_limits
       WHERE (scope = 'email' AND key_hash = ?1)
          OR (scope = 'ip' AND key_hash = ?2)`,
    )
    .bind(params.emailHash, params.ipHash)
    .all<{ scope: string; locked_until: number }>();

  let maxLockedUntil = 0;
  for (const row of rows.results) {
    if (row.locked_until > params.nowMs && row.locked_until > maxLockedUntil) {
      maxLockedUntil = row.locked_until;
    }
  }
  if (maxLockedUntil > params.nowMs) {
    const retryAfter = Math.max(1, Math.ceil((maxLockedUntil - params.nowMs) / 1000));
    throw new AppError(
      429,
      'LOGIN_RATE_LIMITED',
      `登录尝试过于频繁，请在 ${retryAfter} 秒后再试。`,
      retryAfter,
    );
  }
}

async function bumpLoginFailureBucket(params: {
  readonly db: D1Database;
  readonly scope: 'email' | 'ip';
  readonly keyHash: string;
  readonly maxFails: number;
  readonly nowMs: number;
}): Promise<void> {
  const windowMs = SESSION_POLICY.LOGIN_WINDOW_MS;
  const existing = await params.db
    .prepare('SELECT fail_count, window_start FROM login_rate_limits WHERE scope = ?1 AND key_hash = ?2')
    .bind(params.scope, params.keyHash)
    .first<{ fail_count: number; window_start: number }>();

  const withinWindow = existing && params.nowMs - existing.window_start < windowMs;
  const nextCount = withinWindow ? existing.fail_count + 1 : 1;
  const nextWindowStart = withinWindow ? existing.window_start : params.nowMs;
  const lockedUntil = nextCount >= params.maxFails ? nextWindowStart + windowMs : 0;
  const expiresAt = nextWindowStart + windowMs + 60_000;

  await params.db
    .prepare(
      `INSERT INTO login_rate_limits (scope, key_hash, fail_count, window_start, locked_until, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (scope, key_hash)
       DO UPDATE SET fail_count = excluded.fail_count,
                     window_start = excluded.window_start,
                     locked_until = excluded.locked_until,
                     expires_at = excluded.expires_at`,
    )
    .bind(params.scope, params.keyHash, nextCount, nextWindowStart, lockedUntil, expiresAt)
    .run();
}

export async function recordLoginFailure(params: {
  readonly db: D1Database;
  readonly emailHash: string;
  readonly ipHash: string;
  readonly nowMs: number;
  readonly config: RuntimeConfig;
}): Promise<void> {
  await Promise.all([
    bumpLoginFailureBucket({
      db: params.db,
      scope: 'email',
      keyHash: params.emailHash,
      maxFails: params.config.loginEmailMaxFails,
      nowMs: params.nowMs,
    }),
    bumpLoginFailureBucket({
      db: params.db,
      scope: 'ip',
      keyHash: params.ipHash,
      maxFails: params.config.loginIpMaxFails,
      nowMs: params.nowMs,
    }),
  ]);
}

export async function clearEmailLoginFailures(params: {
  readonly db: D1Database;
  readonly emailHash: string;
}): Promise<void> {
  await params.db
    .prepare("DELETE FROM login_rate_limits WHERE scope = 'email' AND key_hash = ?1")
    .bind(params.emailHash)
    .run();
}

// Server-side revocable sessions with 7-day idle sliding renewal & 30-day absolute cap
export async function createUserSession(params: {
  readonly expectedHash: string | null;
  readonly db: D1Database;
  readonly userId: UserId;
  readonly deviceLabel: string;
  readonly userAgent: string;
  readonly nowMs: number;
}): Promise<{ readonly rawToken: string; readonly session: SessionRow }> {
  const sessionId = randomPrefixedId('ses') as SessionId;
  const rawToken = generateOpaqueToken();
  const tokenHash = await sha256Hex(rawToken);
  const idleExpiresAt = params.nowMs + SESSION_POLICY.IDLE_TTL_MS;
  const absoluteExpiresAt = params.nowMs + SESSION_POLICY.ABSOLUTE_MAX_MS;

  // Recheck the verified credentials inside the same transaction as session issuance.
  const results = await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO user_sessions (
          id, user_id, token_hash, device_label, user_agent,
          created_at, last_active_at, idle_expires_at, absolute_expires_at,
          revoked_at, revoke_reason
        ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, NULL, NULL
          FROM users WHERE id = ?2 AND status = 'active' AND password_hash = ?9`,
      )
      .bind(
        sessionId,
        params.userId,
        tokenHash,
        params.deviceLabel,
        params.userAgent,
        params.nowMs,
        idleExpiresAt,
        absoluteExpiresAt,
        params.expectedHash,
      ),
    params.db
      .prepare('UPDATE users SET last_login_at = ?1, updated_at = ?1 WHERE id = ?2 AND EXISTS (SELECT 1 FROM user_sessions WHERE id = ?3)')
      .bind(params.nowMs, params.userId, sessionId),
  ]);
  if (results[0]?.meta.changes !== 1) {
    throw new AppError(401, 'AUTH_SESSION_EXPIRED', '凭据或会话已变更，请重新登录。');
  }

  return {
    rawToken,
    session: {
      id: sessionId,
      user_id: params.userId,
      token_hash: tokenHash,
      device_label: params.deviceLabel,
      user_agent: params.userAgent,
      created_at: params.nowMs,
      last_active_at: params.nowMs,
      idle_expires_at: idleExpiresAt,
      absolute_expires_at: absoluteExpiresAt,
      revoked_at: null,
      revoke_reason: null,
    },
  };
}

export async function authenticateSessionToken(params: {
  readonly db: D1Database;
  readonly rawToken: string;
  readonly nowMs: number;
}): Promise<{ readonly user: UserRow; readonly session: SessionRow } | null> {
  const tokenHash = await sha256Hex(params.rawToken);
  const session = await params.db
    .prepare(
      `SELECT id, user_id, token_hash, device_label, user_agent,
              created_at, last_active_at, idle_expires_at, absolute_expires_at,
              revoked_at, revoke_reason
       FROM user_sessions
       WHERE token_hash = ?1`,
    )
    .bind(tokenHash)
    .first<SessionRow>();

  if (!session) return null;
  if (session.revoked_at !== null) return null;
  const effectiveExpiry = Math.min(session.idle_expires_at, session.absolute_expires_at);
  if (params.nowMs >= effectiveExpiry) return null;

  const user = await params.db
    .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?1`)
    .bind(session.user_id)
    .first<UserRow>();

  if (!user || user.status !== 'active') return null;

  return { user, session };
}

// Slides idle expiry forward by 7d (capped at 30d absolute) ONLY for real interactive user actions.
export async function touchSessionIfEligible(params: {
  readonly db: D1Database;
  readonly session: SessionRow;
  readonly nowMs: number;
}): Promise<{ readonly session: SessionRow; readonly renewed: boolean }> {
  if (params.nowMs - params.session.last_active_at < SESSION_POLICY.RENEW_WRITE_THROTTLE_MS) {
    return { session: params.session, renewed: false };
  }

  const nextIdleExpiresAt = Math.min(
    params.nowMs + SESSION_POLICY.IDLE_TTL_MS,
    params.session.absolute_expires_at,
  );

  const result = await params.db
    .prepare(
      `UPDATE user_sessions
       SET last_active_at = ?1,
           idle_expires_at = ?2
       WHERE id = ?3 AND revoked_at IS NULL AND absolute_expires_at > ?1 AND idle_expires_at > ?1`,
    )
    .bind(params.nowMs, nextIdleExpiresAt, params.session.id)
    .run();

  if ((result.meta.changes ?? 0) === 0) {
    return { session: params.session, renewed: false };
  }

  return {
    renewed: true,
    session: {
      ...params.session,
      last_active_at: params.nowMs,
      idle_expires_at: nextIdleExpiresAt,
    },
  };
}

export async function revokeSessionById(params: {
  readonly db: D1Database;
  readonly userId: UserId;
  readonly sessionId: string;
  readonly nowMs: number;
  readonly reason: string;
}): Promise<boolean> {
  const result = await params.db
    .prepare(
      `UPDATE user_sessions
       SET revoked_at = ?1, revoke_reason = ?2
       WHERE id = ?3 AND user_id = ?4 AND revoked_at IS NULL`,
    )
    .bind(params.nowMs, params.reason, params.sessionId, params.userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function revokeAllUserSessions(params: {
  readonly db: D1Database;
  readonly userId: UserId;
  readonly nowMs: number;
  readonly reason: string;
}): Promise<number> {
  const result = await params.db
    .prepare(
      `UPDATE user_sessions
       SET revoked_at = ?1, revoke_reason = ?2
       WHERE user_id = ?3 AND revoked_at IS NULL`,
    )
    .bind(params.nowMs, params.reason, params.userId)
    .run();
  return result.meta.changes ?? 0;
}

export async function changeOwnPasswordAtomic(params: {
  readonly expectedHash: string | null;
  readonly sessionId: string;
  readonly db: D1Database;
  readonly userId: UserId;
  readonly newPasswordHash: string;
  readonly deviceLabel: string;
  readonly userAgent: string;
  readonly nowMs: number;
}): Promise<{ readonly rawToken: string; readonly session: SessionRow; readonly user: UserRow }> {
  const sessionId = randomPrefixedId('ses') as SessionId;
  const rawToken = generateOpaqueToken();
  const tokenHash = await sha256Hex(rawToken);
  const idleExpiresAt = params.nowMs + SESSION_POLICY.IDLE_TTL_MS;
  const absoluteExpiresAt = params.nowMs + SESSION_POLICY.ABSOLUTE_MAX_MS;

  // Recheck the verified credentials inside the same transaction as session issuance.
  const results = await params.db.batch([
    params.db
      .prepare(
        `UPDATE users
         SET password_hash = ?1,
             must_change_password = 0,
             password_updated_at = ?2,
             updated_at = ?2
         WHERE id = ?3 AND status = 'active' AND password_hash = ?4
           AND EXISTS (SELECT 1 FROM user_sessions WHERE id = ?5 AND user_id = ?3
             AND revoked_at IS NULL AND idle_expires_at > ?2 AND absolute_expires_at > ?2)`,
      )
      .bind(params.newPasswordHash, params.nowMs, params.userId, params.expectedHash, params.sessionId),
    params.db
      .prepare(
        `UPDATE user_sessions
         SET revoked_at = ?1, revoke_reason = 'password_changed'
         WHERE user_id = ?2 AND revoked_at IS NULL
           AND EXISTS (SELECT 1 FROM users WHERE id = ?2 AND password_hash = ?3)`,
      )
      .bind(params.nowMs, params.userId, params.newPasswordHash),
    params.db
      .prepare(
        `INSERT INTO user_sessions (
          id, user_id, token_hash, device_label, user_agent,
          created_at, last_active_at, idle_expires_at, absolute_expires_at,
          revoked_at, revoke_reason
        ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, NULL, NULL
          FROM users WHERE id = ?2 AND status = 'active' AND password_hash = ?9`,
      )
      .bind(
        sessionId,
        params.userId,
        tokenHash,
        params.deviceLabel,
        params.userAgent,
        params.nowMs,
        idleExpiresAt,
        absoluteExpiresAt,
        params.newPasswordHash,
      ),
  ]);
  if (results[0]?.meta.changes !== 1) {
    throw new AppError(401, 'AUTH_SESSION_EXPIRED', '凭据或会话已变更，请重新登录。');
  }

  const user = await getUserById(params.db, params.userId);
  return {
    rawToken,
    user,
    session: {
      id: sessionId,
      user_id: params.userId,
      token_hash: tokenHash,
      device_label: params.deviceLabel,
      user_agent: params.userAgent,
      created_at: params.nowMs,
      last_active_at: params.nowMs,
      idle_expires_at: idleExpiresAt,
      absolute_expires_at: absoluteExpiresAt,
      revoked_at: null,
      revoke_reason: null,
    },
  };
}

// Super admin self-recovery via Access OTP: updates own password, revokes old sessions,
// preserves own historical clips, and optionally creates a new app session.
export async function setSuperAdminPasswordAtomic(params: {
  readonly db: D1Database;
  readonly adminUserId: UserId;
  readonly newPasswordHash: string;
  readonly signIn: boolean;
  readonly deviceLabel: string;
  readonly userAgent: string;
  readonly nowMs: number;
}): Promise<{ readonly rawToken: string | null; readonly session: SessionRow | null }> {
  const statements: D1PreparedStatement[] = [
    params.db
      .prepare(
        `UPDATE users
         SET password_hash = ?1,
             must_change_password = 0,
             password_updated_at = ?2,
             updated_at = ?2
         WHERE id = ?3 AND role = 'super_admin'`,
      )
      .bind(params.newPasswordHash, params.nowMs, params.adminUserId),
    params.db
      .prepare(
        `UPDATE user_sessions
         SET revoked_at = ?1, revoke_reason = 'admin_self_recovery'
         WHERE user_id = ?2 AND revoked_at IS NULL`,
      )
      .bind(params.nowMs, params.adminUserId),
  ];

  let rawToken: string | null = null;
  let session: SessionRow | null = null;

  if (params.signIn) {
    const sessionId = randomPrefixedId('ses') as SessionId;
    rawToken = generateOpaqueToken();
    const tokenHash = await sha256Hex(rawToken);
    const idleExpiresAt = params.nowMs + SESSION_POLICY.IDLE_TTL_MS;
    const absoluteExpiresAt = params.nowMs + SESSION_POLICY.ABSOLUTE_MAX_MS;

    statements.push(
      params.db
        .prepare(
          `INSERT INTO user_sessions (
            id, user_id, token_hash, device_label, user_agent,
            created_at, last_active_at, idle_expires_at, absolute_expires_at,
            revoked_at, revoke_reason
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, NULL, NULL)`,
        )
        .bind(
          sessionId,
          params.adminUserId,
          tokenHash,
          params.deviceLabel,
          params.userAgent,
          params.nowMs,
          idleExpiresAt,
          absoluteExpiresAt,
        ),
      params.db
        .prepare('UPDATE users SET last_login_at = ?1, updated_at = ?1 WHERE id = ?2')
        .bind(params.nowMs, params.adminUserId),
    );

    session = {
      id: sessionId,
      user_id: params.adminUserId,
      token_hash: tokenHash,
      device_label: params.deviceLabel,
      user_agent: params.userAgent,
      created_at: params.nowMs,
      last_active_at: params.nowMs,
      idle_expires_at: idleExpiresAt,
      absolute_expires_at: absoluteExpiresAt,
      revoked_at: null,
      revoke_reason: null,
    };
  }

  await params.db.batch(statements);
  return { rawToken, session };
}

// Admin operations (strictly metadata & sessions; NEVER exposes any user's clip content)
export async function countActiveUserSessions(
  db: D1Database,
  userId: UserId,
  nowMs: number,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM user_sessions
       WHERE user_id = ?1 AND revoked_at IS NULL AND idle_expires_at > ?2 AND absolute_expires_at > ?2`,
    )
    .bind(userId, nowMs)
    .first<{ cnt: number }>();
  return row?.cnt ?? 0;
}

export async function adminGetOverview(params: {
  readonly db: D1Database;
  readonly config: RuntimeConfig;
  readonly nowMs: number;
  readonly getDbSizeOverride?: () => Promise<number | null>;
}): Promise<AdminOverviewResponse> {
  const [{ siteStats, dbBytes }, usersRes, sessionCountsRes] = await Promise.all([
    getSiteStatsWithDbSize(params.db, params.config, params.getDbSizeOverride),
    params.db
      .prepare(`SELECT ${USER_SELECT_COLS} FROM users ORDER BY CASE WHEN role = 'super_admin' THEN 0 ELSE 1 END, created_at ASC`)
      .all<UserRow>(),
    params.db
      .prepare(
        `SELECT user_id, COUNT(*) AS cnt
         FROM user_sessions
         WHERE revoked_at IS NULL AND idle_expires_at > ?1 AND absolute_expires_at > ?1
         GROUP BY user_id`,
      )
      .bind(params.nowMs)
      .all<{ user_id: string; cnt: number }>(),
  ]);

  const activeMap = new Map<string, number>();
  let totalActiveSessions = 0;
  for (const row of sessionCountsRes.results) {
    activeMap.set(row.user_id, row.cnt);
    totalActiveSessions += row.cnt;
  }

  let activeUsers = 0;
  let disabledUsers = 0;
  const users: AdminUserSummary[] = usersRes.results.map((u) => {
    if (u.status === 'active') activeUsers += 1;
    else disabledUsers += 1;
    return {
      id: u.id,
      email: u.email,
      role: u.role,
      status: u.status,
      hasPassword: u.password_hash !== null && u.password_hash.length > 0,
      mustChangePassword: u.must_change_password === 1,
      itemCount: u.item_count,
      totalBytes: u.total_bytes,
      maxItems: u.max_items,
      maxBytes: u.max_bytes,
      defaultTtlSeconds: normalizeUserTtl(u.default_ttl_seconds, DEFAULT_TTL_SECONDS),
      maxTtlSeconds: normalizeUserTtl(u.max_ttl_seconds, MAX_TTL_SECONDS),
      lastLoginAt: u.last_login_at,
      createdAt: u.created_at,
      activeSessionCount: activeMap.get(u.id) ?? 0,
    };
  });

  return {
    serverTime: params.nowMs,
    site: {
      totalUsers: users.length,
      activeUsers,
      disabledUsers,
      totalActiveSessions,
      totalItems: siteStats.total_items,
      totalPayloadBytes: siteStats.total_payload_bytes,
      siteMaxPayloadBytes: params.config.siteMaxPayloadBytes,
      dbBytes,
      siteDbWarnBytes: params.config.siteDbWarnBytes,
      siteDbStopBytes: params.config.siteDbStopBytes,
      siteStatus: computeSiteStatus({ siteStats, dbBytes, config: params.config }),
    },
    users,
  };
}

export async function adminCreateUser(params: {
  readonly db: D1Database;
  readonly config: RuntimeConfig;
  readonly email: string;
  readonly passwordHash: string;
  readonly maxItems: number;
  readonly maxBytes: number;
  readonly defaultTtlSeconds: AllowedTtlSeconds;
  readonly maxTtlSeconds: AllowedTtlSeconds;
  readonly nowMs: number;
}): Promise<AdminUserSummary> {
  if (params.email === params.config.superAdminEmail) {
    throw new AppError(
      409,
      'SUPER_ADMIN_EMAIL_RESERVED',
      '该邮箱为唯一超级管理员保留，请直接使用管理员密码引导功能。',
    );
  }

  const existing = await params.db
    .prepare('SELECT id FROM users WHERE email = ?1')
    .bind(params.email)
    .first<{ id: string }>();
  if (existing) {
    throw new AppError(409, 'USER_EMAIL_EXISTS', '该邮箱账号已存在。');
  }

  const newUserId = randomPrefixedId('usr') as UserId;
  await params.db
    .prepare(
      `INSERT INTO users (
        id, auth_issuer, auth_subject, email, role, status,
        password_hash, must_change_password, password_updated_at, last_login_at,
        default_ttl_seconds, max_ttl_seconds,
        revision, item_count, total_bytes, max_items, max_bytes, created_at, updated_at
      ) VALUES (?1, 'local-password', ?1, ?2, 'user', 'active', ?3, 1, ?4, NULL, ?5, ?6, 0, 0, 0, ?7, ?8, ?4, ?4)`,
    )
    .bind(
      newUserId,
      params.email,
      params.passwordHash,
      params.nowMs,
      params.defaultTtlSeconds,
      params.maxTtlSeconds,
      params.maxItems,
      params.maxBytes,
    )
    .run();

  return {
    id: newUserId,
    email: params.email,
    role: 'user',
    status: 'active',
    hasPassword: true,
    mustChangePassword: true,
    itemCount: 0,
    totalBytes: 0,
    maxItems: params.maxItems,
    maxBytes: params.maxBytes,
    defaultTtlSeconds: params.defaultTtlSeconds,
    maxTtlSeconds: params.maxTtlSeconds,
    lastLoginAt: null,
    createdAt: params.nowMs,
    activeSessionCount: 0,
  };
}

export async function adminUpdateUser(params: {
  readonly db: D1Database;
  readonly targetUserId: UserId;
  readonly status?: UserStatus;
  readonly maxItems?: number;
  readonly maxBytes?: number;
  readonly defaultTtlSeconds?: AllowedTtlSeconds;
  readonly maxTtlSeconds?: AllowedTtlSeconds;
  readonly nowMs: number;
}): Promise<AdminUserSummary> {
  const target = await params.db
    .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?1`)
    .bind(params.targetUserId)
    .first<UserRow>();
  if (!target) {
    throw new AppError(404, 'USER_NOT_FOUND', '目标用户不存在。');
  }

  if (params.status === 'disabled' && target.role === 'super_admin') {
    throw new AppError(400, 'CANNOT_DISABLE_SUPER_ADMIN', '不能禁用唯一超级管理员账号（防止自锁）。');
  }

  const nextStatus = params.status ?? target.status;
  const nextMaxItems = params.maxItems ?? target.max_items;
  const nextMaxBytes = params.maxBytes ?? target.max_bytes;
  const nextMaxTtl = params.maxTtlSeconds ?? normalizeUserTtl(target.max_ttl_seconds, MAX_TTL_SECONDS);
  const rawDefaultTtl =
    params.defaultTtlSeconds ?? normalizeUserTtl(target.default_ttl_seconds, DEFAULT_TTL_SECONDS);
  const nextDefaultTtl = rawDefaultTtl <= nextMaxTtl ? rawDefaultTtl : nextMaxTtl;

  const statements: D1PreparedStatement[] = [
    params.db
      .prepare(
        `UPDATE users
         SET status = ?1,
             max_items = ?2,
             max_bytes = ?3,
             default_ttl_seconds = ?4,
             max_ttl_seconds = ?5,
             updated_at = ?6
         WHERE id = ?7`,
      )
      .bind(
        nextStatus,
        nextMaxItems,
        nextMaxBytes,
        nextDefaultTtl,
        nextMaxTtl,
        params.nowMs,
        target.id,
      ),
  ];

  // Immediately revoke all sessions when an account is disabled
  if (nextStatus === 'disabled') {
    statements.push(
      params.db
        .prepare(
          `UPDATE user_sessions
           SET revoked_at = ?1, revoke_reason = 'account_disabled'
           WHERE user_id = ?2 AND revoked_at IS NULL`,
        )
        .bind(params.nowMs, target.id),
    );
  }

  await params.db.batch(statements);
  const activeSessionCount = await countActiveUserSessions(params.db, target.id, params.nowMs);

  return {
    id: target.id,
    email: target.email,
    role: target.role,
    status: nextStatus,
    hasPassword: target.password_hash !== null && target.password_hash.length > 0,
    mustChangePassword: target.must_change_password === 1,
    itemCount: target.item_count,
    totalBytes: target.total_bytes,
    maxItems: nextMaxItems,
    maxBytes: nextMaxBytes,
    defaultTtlSeconds: nextDefaultTtl,
    maxTtlSeconds: nextMaxTtl,
    lastLoginAt: target.last_login_at,
    createdAt: target.created_at,
    activeSessionCount,
  };
}

// Resets an ordinary user's password: revokes all active sessions and forces password change on next login,
// while preserving the user's existing encrypted clips and quotas.
export async function adminResetOrdinaryUserPasswordAtomic(params: {
  readonly db: D1Database;
  readonly targetUserId: UserId;
  readonly newPasswordHash: string;
  readonly nowMs: number;
}): Promise<{ readonly revokedSessionCount: number }> {
  const target = await params.db
    .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?1`)
    .bind(params.targetUserId)
    .first<UserRow>();
  if (!target) {
    throw new AppError(404, 'USER_NOT_FOUND', '目标用户不存在。');
  }
  if (target.role === 'super_admin') {
    throw new AppError(
      400,
      'USE_ADMIN_RECOVERY',
      '超级管理员请使用「管理员密码恢复」入口重置个人密码。',
    );
  }

  const results = await params.db.batch([
    params.db
      .prepare(
        `UPDATE user_sessions
         SET revoked_at = ?1, revoke_reason = 'admin_password_reset'
         WHERE user_id = ?2 AND revoked_at IS NULL`,
      )
      .bind(params.nowMs, target.id),
    params.db
      .prepare(
        `UPDATE users
         SET password_hash = ?1,
             must_change_password = 1,
             password_updated_at = ?2,
             updated_at = ?2
         WHERE id = ?3`,
      )
      .bind(params.newPasswordHash, params.nowMs, target.id),
  ]);

  return {
    revokedSessionCount: results[0]?.meta.changes ?? 0,
  };
}

export async function listUserSessionsForAdmin(params: {
  readonly db: D1Database;
  readonly targetUserId: UserId;
  readonly nowMs: number;
}): Promise<readonly AdminUserSessionItem[]> {
  const exists = await params.db
    .prepare('SELECT id FROM users WHERE id = ?1')
    .bind(params.targetUserId)
    .first<{ id: string }>();
  if (!exists) {
    throw new AppError(404, 'USER_NOT_FOUND', '目标用户不存在。');
  }

  const res = await params.db
    .prepare(
      `SELECT id, user_id, token_hash, device_label, user_agent,
              created_at, last_active_at, idle_expires_at, absolute_expires_at,
              revoked_at, revoke_reason
       FROM user_sessions
       WHERE user_id = ?1
       ORDER BY created_at DESC
       LIMIT 50`,
    )
    .bind(params.targetUserId)
    .all<SessionRow>();

  return res.results.map((s) => {
    const effectiveExpiry = Math.min(s.idle_expires_at, s.absolute_expires_at);
    const isActive = s.revoked_at === null && params.nowMs < effectiveExpiry;
    return {
      id: s.id,
      deviceLabel: s.device_label,
      userAgent: s.user_agent,
      createdAt: s.created_at,
      lastActiveAt: s.last_active_at,
      idleExpiresAt: s.idle_expires_at,
      absoluteExpiresAt: s.absolute_expires_at,
      revokedAt: s.revoked_at,
      revokeReason: s.revoke_reason,
      isActive,
    };
  });
}

// Clip cleanup + housekeeping (also purges expired sessions and login rate limits on hourly cron)
export async function reclaimExpiredClips(params: {
  readonly db: D1Database;
  readonly nowMs: number;
  readonly userId?: UserId;
  readonly batchSize?: number;
  readonly cleanHousekeeping?: boolean;
}): Promise<{ readonly deletedCount: number; readonly cleanedTombstones: number }> {
  const limit = params.batchSize ?? LIMITS.CLEANUP_BATCH_SIZE;
  const expiredQuery = params.userId
    ? params.db
        .prepare(
          'SELECT id, user_id FROM clips WHERE user_id = ?1 AND expires_at <= ?2 ORDER BY expires_at ASC LIMIT ?3',
        )
        .bind(params.userId, params.nowMs, limit)
    : params.db
        .prepare('SELECT id, user_id FROM clips WHERE expires_at <= ?1 ORDER BY expires_at ASC LIMIT ?2')
        .bind(params.nowMs, limit);

  const expiredResult = await expiredQuery.all<{ id: string; user_id: string }>();
  const rows = expiredResult.results;

  const statements: D1PreparedStatement[] = [];
  const affectedUsers = new Set<string>();

  if (rows.length > 0) {
    const placeholders = rows.map((_, i) => `?${i + 1}`).join(', ');
    const ids = rows.map((r) => r.id);
    for (const row of rows) {
      affectedUsers.add(row.user_id);
    }

    statements.push(
      params.db.prepare(`DELETE FROM clip_blobs WHERE clip_id IN (${placeholders})`).bind(...ids),
    );
    statements.push(
      params.db.prepare(`DELETE FROM clips WHERE id IN (${placeholders})`).bind(...ids),
    );

    for (const affectedUserId of affectedUsers) {
      statements.push(
        params.db
          .prepare(
            `UPDATE users
             SET item_count = (SELECT COUNT(*) FROM clips WHERE user_id = ?1),
                 total_bytes = COALESCE((SELECT SUM(payload_bytes) FROM clips WHERE user_id = ?1), 0),
                 revision = revision + 1,
                 updated_at = ?2
             WHERE id = ?1`,
          )
          .bind(affectedUserId, params.nowMs),
      );
    }

    statements.push(
      params.db
        .prepare(
          `UPDATE site_stats
           SET total_items = (SELECT COUNT(*) FROM clips),
               total_payload_bytes = COALESCE((SELECT SUM(payload_bytes) FROM clips), 0),
               updated_at = ?1
           WHERE id = 1`,
        )
        .bind(params.nowMs),
    );
  }

  let tombstoneIndex = -1;
  if (params.cleanHousekeeping) {
    tombstoneIndex = statements.length;
    const revokedCutoff = params.nowMs - 7 * 24 * 60 * 60 * 1000;
    statements.push(
      params.db
        .prepare('DELETE FROM idempotency_tombstones WHERE expires_at <= ?1')
        .bind(params.nowMs),
    );
    statements.push(
      params.db.prepare('DELETE FROM rate_limits WHERE expires_at <= ?1').bind(params.nowMs),
    );
    statements.push(
      params.db.prepare('DELETE FROM login_rate_limits WHERE expires_at <= ?1').bind(params.nowMs),
    );
    statements.push(
      params.db
        .prepare(
          `DELETE FROM user_sessions
           WHERE idle_expires_at <= ?1
              OR absolute_expires_at <= ?1
              OR (revoked_at IS NOT NULL AND revoked_at <= ?2)`,
        )
        .bind(params.nowMs, revokedCutoff),
    );
  }

  if (statements.length === 0) {
    return { deletedCount: 0, cleanedTombstones: 0 };
  }

  const results = await params.db.batch(statements);
  const deletedCount = rows.length > 0 ? (results[1]?.meta.changes ?? 0) : 0;
  const cleanedTombstones =
    tombstoneIndex >= 0 ? (results[tombstoneIndex]?.meta.changes ?? 0) : 0;

  return { deletedCount, cleanedTombstones };
}

async function rowToClipSummary(
  row: ClipDbRow,
  keyRing: KeyRing,
  knownText?: string,
): Promise<ClipSummary> {
  const ttlSeconds: AllowedTtlSeconds = isAllowedTtl(row.ttl_seconds) ? row.ttl_seconds : 86400;

  if (row.kind === 'text') {
    let fullText = knownText;
    if (fullText === undefined && row.text_key_version && row.text_nonce && row.text_ciphertext) {
      const plainBytes = await keyRing.decryptBlob({
        keyVersion: row.text_key_version,
        nonce: toUint8Array(row.text_nonce),
        ciphertext: toUint8Array(row.text_ciphertext),
        userId: row.user_id,
        clipId: row.id,
        blobKind: 'text',
        expiresAt: row.expires_at,
      });
      fullText = textDecoder.decode(plainBytes);
    }
    const text = fullText ?? '';
    const chars = Array.from(text);
    const truncated = chars.length > LIMITS.TEXT_PREVIEW_MAX_CHARS;
    const preview = truncated ? chars.slice(0, LIMITS.TEXT_PREVIEW_MAX_CHARS).join('') : text;

    const summary: TextClipSummary = {
      id: row.id,
      sortId: row.sort_id,
      kind: 'text',
      mimeType: 'text/plain',
      deviceAlias: row.device_alias,
      payloadBytes: row.payload_bytes,
      textCharCount: row.text_char_count ?? chars.length,
      textPreview: preview,
      textTruncated: truncated,
      ...(row.payload_bytes <= LIMITS.TEXT_INLINE_MAX_BYTES ? { text } : {}),
      ttlSeconds,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
    return summary;
  }

  const imageMime: SupportedImageMime = isSupportedImageMime(row.mime_type)
    ? row.mime_type
    : 'image/webp';
  const thumbMime: SupportedImageMime =
    row.thumb_mime_type && isSupportedImageMime(row.thumb_mime_type)
      ? row.thumb_mime_type
      : imageMime;

  const summary: ImageClipSummary = {
    id: row.id,
    sortId: row.sort_id,
    kind: 'image',
    mimeType: imageMime,
    deviceAlias: row.device_alias,
    payloadBytes: row.payload_bytes,
    imageWidth: row.image_width ?? 0,
    imageHeight: row.image_height ?? 0,
    imageBytes: row.image_bytes ?? 0,
    thumbMimeType: thumbMime,
    thumbWidth: row.thumb_width ?? 0,
    thumbHeight: row.thumb_height ?? 0,
    thumbBytes: row.thumb_bytes ?? 0,
    ttlSeconds,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
  return summary;
}

export async function listUserClips(params: {
  readonly db: D1Database;
  readonly userId: UserId;
  readonly kind: 'all' | 'text' | 'image';
  readonly cursor: number | null;
  readonly limit: number;
  readonly nowMs: number;
  readonly keyRing: KeyRing;
}): Promise<{ readonly items: readonly ClipSummary[]; readonly nextCursor: string | null }> {
  const fetchLimit = params.limit + 1;
  const conditions: string[] = ['c.user_id = ?1', 'c.expires_at > ?2'];
  const binds: unknown[] = [params.userId, params.nowMs];

  if (params.kind !== 'all') {
    binds.push(params.kind);
    conditions.push(`c.kind = ?${binds.length}`);
  }
  if (params.cursor !== null) {
    binds.push(params.cursor);
    conditions.push(`c.sort_id < ?${binds.length}`);
  }
  binds.push(fetchLimit);
  const limitParam = `?${binds.length}`;

  const sql = `
    SELECT
      c.sort_id, c.id, c.user_id, c.kind, c.device_alias, c.idempotency_key,
      c.payload_bytes, c.text_char_count, c.mime_type,
      c.image_width, c.image_height, c.image_bytes,
      c.thumb_mime_type, c.thumb_width, c.thumb_height, c.thumb_bytes,
      c.ttl_seconds, c.created_at, c.expires_at,
      b.key_version AS text_key_version,
      b.nonce AS text_nonce,
      b.ciphertext AS text_ciphertext
    FROM clips c
    LEFT JOIN clip_blobs b
      ON b.clip_id = c.id AND b.user_id = c.user_id AND b.blob_kind = 'text'
    WHERE ${conditions.join(' AND ')}
    ORDER BY c.sort_id DESC
    LIMIT ${limitParam}
  `;

  const result = await params.db.prepare(sql).bind(...binds).all<ClipDbRow>();
  const rows = result.results;
  const hasMore = rows.length > params.limit;
  const pageRows = hasMore ? rows.slice(0, params.limit) : rows;

  const items = await Promise.all(pageRows.map((row) => rowToClipSummary(row, params.keyRing)));
  const lastItem = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && lastItem ? String(lastItem.sort_id) : null;

  return { items, nextCursor };
}

export async function getUserClipDetail(params: {
  readonly db: D1Database;
  readonly userId: UserId;
  readonly clipId: string;
  readonly nowMs: number;
  readonly keyRing: KeyRing;
}): Promise<
  | { readonly kind: 'text'; readonly summary: TextClipSummary; readonly text: string }
  | { readonly kind: 'image'; readonly summary: ImageClipSummary }
  | null
> {
  const row = await params.db
    .prepare(
      `SELECT
         c.sort_id, c.id, c.user_id, c.kind, c.device_alias, c.idempotency_key,
         c.payload_bytes, c.text_char_count, c.mime_type,
         c.image_width, c.image_height, c.image_bytes,
         c.thumb_mime_type, c.thumb_width, c.thumb_height, c.thumb_bytes,
         c.ttl_seconds, c.created_at, c.expires_at,
         b.key_version AS text_key_version,
         b.nonce AS text_nonce,
         b.ciphertext AS text_ciphertext
       FROM clips c
       LEFT JOIN clip_blobs b
         ON b.clip_id = c.id AND b.user_id = c.user_id AND b.blob_kind = 'text'
       WHERE c.id = ?1 AND c.user_id = ?2 AND c.expires_at > ?3`,
    )
    .bind(params.clipId, params.userId, params.nowMs)
    .first<ClipDbRow>();

  if (!row) {
    return null;
  }

  if (row.kind === 'text') {
    if (!row.text_key_version || !row.text_nonce || !row.text_ciphertext) {
      throw new AppError(500, 'CLIP_CORRUPTED', '文本内容记录不完整。');
    }
    const plainBytes = await params.keyRing.decryptBlob({
      keyVersion: row.text_key_version,
      nonce: toUint8Array(row.text_nonce),
      ciphertext: toUint8Array(row.text_ciphertext),
      userId: row.user_id,
      clipId: row.id,
      blobKind: 'text',
      expiresAt: row.expires_at,
    });
    const text = textDecoder.decode(plainBytes);
    const summary = (await rowToClipSummary(row, params.keyRing, text)) as TextClipSummary;
    return { kind: 'text', summary, text };
  }

  const summary = (await rowToClipSummary(row, params.keyRing)) as ImageClipSummary;
  return { kind: 'image', summary };
}

export async function getUserClipBinaryBlob(params: {
  readonly db: D1Database;
  readonly userId: UserId;
  readonly clipId: string;
  readonly blobKind: Exclude<BlobKind, 'text'>;
  readonly nowMs: number;
  readonly keyRing: KeyRing;
}): Promise<{ readonly bytes: Uint8Array; readonly mimeType: SupportedImageMime } | null> {
  const row = await params.db
    .prepare(
      `SELECT b.key_version, b.nonce, b.ciphertext, c.mime_type, c.thumb_mime_type, c.expires_at
       FROM clips c
       INNER JOIN clip_blobs b
         ON b.clip_id = c.id AND b.user_id = c.user_id AND b.blob_kind = ?4
       WHERE c.id = ?1 AND c.user_id = ?2 AND c.kind = 'image' AND c.expires_at > ?3`,
    )
    .bind(params.clipId, params.userId, params.nowMs, params.blobKind)
    .first<BlobDbRow>();

  if (!row) {
    return null;
  }

  const bytes = await params.keyRing.decryptBlob({
    keyVersion: row.key_version,
    nonce: toUint8Array(row.nonce),
    ciphertext: toUint8Array(row.ciphertext),
    userId: params.userId,
    clipId: params.clipId,
    blobKind: params.blobKind,
    expiresAt: row.expires_at,
  });

  const rawMime =
    params.blobKind === 'thumb' ? (row.thumb_mime_type ?? row.mime_type) : row.mime_type;
  const mimeType: SupportedImageMime = isSupportedImageMime(rawMime) ? rawMime : 'image/webp';
  return { bytes, mimeType };
}

async function findExistingByIdempotency(params: {
  readonly db: D1Database;
  readonly userId: UserId;
  readonly idempotencyKey: string;
  readonly nowMs: number;
  readonly keyRing: KeyRing;
}): Promise<{ readonly clip: ClipSummary; readonly expired: boolean } | null> {
  const row = await params.db
    .prepare(
      `SELECT
         c.sort_id, c.id, c.user_id, c.kind, c.device_alias, c.idempotency_key,
         c.payload_bytes, c.text_char_count, c.mime_type,
         c.image_width, c.image_height, c.image_bytes,
         c.thumb_mime_type, c.thumb_width, c.thumb_height, c.thumb_bytes,
         c.ttl_seconds, c.created_at, c.expires_at,
         b.key_version AS text_key_version,
         b.nonce AS text_nonce,
         b.ciphertext AS text_ciphertext
       FROM clips c
       LEFT JOIN clip_blobs b
         ON b.clip_id = c.id AND b.user_id = c.user_id AND b.blob_kind = 'text'
       WHERE c.user_id = ?1 AND c.idempotency_key = ?2`,
    )
    .bind(params.userId, params.idempotencyKey)
    .first<ClipDbRow>();

  if (!row) {
    return null;
  }
  if (row.expires_at <= params.nowMs) {
    return { clip: await rowToClipSummary(row, params.keyRing), expired: true };
  }
  return { clip: await rowToClipSummary(row, params.keyRing), expired: false };
}

function getRateLimitWindows(nowMs: number): {
  readonly minuteKey: string;
  readonly minuteResetSeconds: number;
  readonly minuteExpiresAt: number;
  readonly dayKey: string;
  readonly dayResetSeconds: number;
  readonly dayExpiresAt: number;
} {
  const minuteBucket = Math.floor(nowMs / 60_000);
  const nextMinuteMs = (minuteBucket + 1) * 60_000;
  const minuteResetSeconds = Math.max(1, Math.ceil((nextMinuteMs - nowMs) / 1000));

  const dayBucket = Math.floor(nowMs / 86_400_000);
  const nextDayMs = (dayBucket + 1) * 86_400_000;
  const dayResetSeconds = Math.max(1, Math.ceil((nextDayMs - nowMs) / 1000));

  return {
    minuteKey: String(minuteBucket),
    minuteResetSeconds,
    minuteExpiresAt: nextMinuteMs + 60_000,
    dayKey: String(dayBucket),
    dayResetSeconds,
    dayExpiresAt: nextDayMs + 3_600_000,
  };
}

export type CreateClipInput =
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly textBytes: Uint8Array;
      readonly textCharCount: number;
      readonly deviceAlias: string;
      readonly ttlSeconds: AllowedTtlSeconds;
      readonly idempotencyKey: string;
    }
  | {
      readonly kind: 'image';
      readonly imageBytes: Uint8Array;
      readonly imageMimeType: SupportedImageMime;
      readonly imageWidth: number;
      readonly imageHeight: number;
      readonly thumbBytes: Uint8Array;
      readonly thumbMimeType: SupportedImageMime;
      readonly thumbWidth: number;
      readonly thumbHeight: number;
      readonly deviceAlias: string;
      readonly ttlSeconds: AllowedTtlSeconds;
      readonly idempotencyKey: string;
    };

export async function createClipAtomic(params: {
  readonly db: D1Database;
  readonly user: UserRow;
  readonly config: RuntimeConfig;
  readonly keyRing: KeyRing;
  readonly nowMs: number;
  readonly input: CreateClipInput;
  readonly getDbSizeOverride?: () => Promise<number | null>;
}): Promise<{
  readonly clip: ClipSummary;
  readonly idempotentReplay: boolean;
  readonly user: UserRow;
}> {
  const { db, config, keyRing, nowMs, input } = params;
  let currentUser = params.user;

  // Enforce per-user retention ceiling
  const userMaxTtl = normalizeUserTtl(currentUser.max_ttl_seconds, MAX_TTL_SECONDS);
  if (input.ttlSeconds > userMaxTtl) {
    throw new AppError(
      400,
      'TTL_EXCEEDS_USER_LIMIT',
      '所选留存时长超过当前账号允许的最大保留期限。',
    );
  }

  // 1. Check idempotency replay before touching quota or rate limits
  const existing = await findExistingByIdempotency({
    db,
    userId: currentUser.id,
    idempotencyKey: input.idempotencyKey,
    nowMs,
    keyRing,
  });
  if (existing) {
    if (existing.expired) {
      throw new AppError(409, 'IDEMPOTENCY_EXPIRED', '该幂等请求对应的记录已过期。');
    }
    return {
      clip: existing.clip,
      idempotentReplay: true,
      user: currentUser,
    };
  }

  // 2. Check idempotency tombstone so delayed retries never resurrect deleted records
  const tombstone = await db
    .prepare(
      'SELECT clip_id FROM idempotency_tombstones WHERE user_id = ?1 AND idempotency_key = ?2 AND expires_at > ?3',
    )
    .bind(currentUser.id, input.idempotencyKey, nowMs)
    .first<{ clip_id: string }>();
  if (tombstone) {
    throw new AppError(
      409,
      'CLIP_ALREADY_DELETED',
      '该记录已被删除，延迟重试不会重新恢复已删内容。',
    );
  }

  const payloadBytes =
    input.kind === 'text'
      ? input.textBytes.byteLength
      : input.imageBytes.byteLength + input.thumbBytes.byteLength;

  // 3. Reclaim expired records before checking tight user/site quotas
  let siteStats = await getSiteStats(db, config);
  let dbBytes = await getDbSizeBytes(db, params.getDbSizeOverride);

  const userNearLimit =
    currentUser.item_count + 1 > currentUser.max_items ||
    currentUser.total_bytes + payloadBytes > currentUser.max_bytes;
  const siteNearLimit =
    siteStats.total_payload_bytes + payloadBytes > config.siteMaxPayloadBytes ||
    dbBytes >= config.siteDbWarnBytes;

  if (userNearLimit) {
    await reclaimExpiredClips({ db, nowMs, userId: currentUser.id, batchSize: 100 });
    currentUser = await getUserById(db, currentUser.id);
    siteStats = await getSiteStats(db, config);
  }
  if (siteNearLimit) {
    await reclaimExpiredClips({ db, nowMs, batchSize: 100, cleanHousekeeping: true });
    currentUser = await getUserById(db, currentUser.id);
    siteStats = await getSiteStats(db, config);
    dbBytes = await getDbSizeBytes(db, params.getDbSizeOverride);
  }

  const siteStatus = computeSiteStatus({ siteStats, dbBytes, config });
  if (!siteStatus.writesAllowed) {
    throw new AppError(
      507,
      'SITE_STORAGE_FULL',
      siteStatus.reason ?? '站点空间已达保护上限，暂停新增，仍可读取与删除。',
    );
  }

  // 4. Encrypt blobs with fresh random nonces and AAD bound to user, clipId, kind, and expiresAt
  const clipId = randomPrefixedId('clp');
  const expiresAt = nowMs + input.ttlSeconds * 1000;
  const rateWindows = getRateLimitWindows(nowMs);

  let blobsToInsert: Array<{ readonly blobKind: BlobKind; readonly enc: EncryptedBlobPayload }>;
  if (input.kind === 'text') {
    const encText = await keyRing.encryptBlob({
      plaintext: input.textBytes,
      userId: currentUser.id,
      clipId,
      blobKind: 'text',
      expiresAt,
    });
    blobsToInsert = [{ blobKind: 'text', enc: encText }];
  } else {
    const [encImage, encThumb] = await Promise.all([
      keyRing.encryptBlob({
        plaintext: input.imageBytes,
        userId: currentUser.id,
        clipId,
        blobKind: 'image',
        expiresAt,
      }),
      keyRing.encryptBlob({
        plaintext: input.thumbBytes,
        userId: currentUser.id,
        clipId,
        blobKind: 'thumb',
        expiresAt,
      }),
    ]);
    blobsToInsert = [
      { blobKind: 'image', enc: encImage },
      { blobKind: 'thumb', enc: encThumb },
    ];
  }

  // 5. Execute all writes, per-user quotas, rate limits, and revision bump inside ONE atomic D1 batch
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO rate_limits (user_id, bucket_type, bucket_key, count, limit_value, expires_at)
         VALUES (?1, 'minute', ?2, 1, ?3, ?4)
         ON CONFLICT (user_id, bucket_type, bucket_key)
         DO UPDATE SET count = count + 1, limit_value = excluded.limit_value`,
      )
      .bind(
        currentUser.id,
        rateWindows.minuteKey,
        config.rateLimitPerMinute,
        rateWindows.minuteExpiresAt,
      ),

    db
      .prepare(
        `INSERT INTO rate_limits (user_id, bucket_type, bucket_key, count, limit_value, expires_at)
         VALUES (?1, 'day', ?2, 1, ?3, ?4)
         ON CONFLICT (user_id, bucket_type, bucket_key)
         DO UPDATE SET count = count + 1, limit_value = excluded.limit_value`,
      )
      .bind(currentUser.id, rateWindows.dayKey, config.rateLimitPerDay, rateWindows.dayExpiresAt),

    // Preserve per-user max_items / max_bytes enforced atomically by trg_users_quota_check
    db
      .prepare(
        `UPDATE users
         SET item_count = item_count + 1,
             total_bytes = total_bytes + ?1,
             revision = revision + 1,
             updated_at = ?2
         WHERE id = ?3`,
      )
      .bind(payloadBytes, nowMs, currentUser.id),

    db
      .prepare(
        `UPDATE site_stats
         SET total_items = total_items + 1,
             total_payload_bytes = total_payload_bytes + ?1,
             max_payload_bytes = ?2,
             updated_at = ?3
         WHERE id = 1`,
      )
      .bind(payloadBytes, config.siteMaxPayloadBytes, nowMs),

    input.kind === 'text'
      ? db
          .prepare(
            `INSERT INTO clips (
              id, user_id, kind, device_alias, idempotency_key,
              payload_bytes, text_char_count, mime_type,
              ttl_seconds, created_at, expires_at
            ) VALUES (?1, ?2, 'text', ?3, ?4, ?5, ?6, 'text/plain', ?7, ?8, ?9)`,
          )
          .bind(
            clipId,
            currentUser.id,
            input.deviceAlias,
            input.idempotencyKey,
            payloadBytes,
            input.textCharCount,
            input.ttlSeconds,
            nowMs,
            expiresAt,
          )
      : db
          .prepare(
            `INSERT INTO clips (
              id, user_id, kind, device_alias, idempotency_key,
              payload_bytes, mime_type,
              image_width, image_height, image_bytes,
              thumb_mime_type, thumb_width, thumb_height, thumb_bytes,
              ttl_seconds, created_at, expires_at
            ) VALUES (?1, ?2, 'image', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
          )
          .bind(
            clipId,
            currentUser.id,
            input.deviceAlias,
            input.idempotencyKey,
            payloadBytes,
            input.imageMimeType,
            input.imageWidth,
            input.imageHeight,
            input.imageBytes.byteLength,
            input.thumbMimeType,
            input.thumbWidth,
            input.thumbHeight,
            input.thumbBytes.byteLength,
            input.ttlSeconds,
            nowMs,
            expiresAt,
          ),
  ];

  for (const blob of blobsToInsert) {
    statements.push(
      db
        .prepare(
          `INSERT INTO clip_blobs (clip_id, user_id, blob_kind, key_version, nonce, ciphertext)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
        )
        .bind(
          clipId,
          currentUser.id,
          blob.blobKind,
          blob.enc.keyVersion,
          blob.enc.nonce,
          blob.enc.ciphertext,
        ),
    );
  }

  try {
    await db.batch(statements);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    if (message.includes('ERR_IDEMPOTENCY_DELETED')) {
      throw new AppError(
        409,
        'CLIP_ALREADY_DELETED',
        '该记录已被删除，延迟重试不会重新恢复已删内容。',
      );
    }
    if (message.includes('ERR_RATE_LIMIT_MINUTE')) {
      throw new AppError(
        429,
        'RATE_LIMIT_MINUTE',
        `发送过于频繁（每分钟最多 ${config.rateLimitPerMinute} 条），请稍候再试。`,
        rateWindows.minuteResetSeconds,
      );
    }
    if (message.includes('ERR_RATE_LIMIT_DAY')) {
      throw new AppError(
        429,
        'RATE_LIMIT_DAY',
        `今日发送已达上限（每天最多 ${config.rateLimitPerDay} 条），将于 UTC 00:00 后重置。`,
        rateWindows.dayResetSeconds,
      );
    }
    if (message.includes('ERR_USER_QUOTA_COUNT')) {
      throw new AppError(
        409,
        'USER_QUOTA_COUNT_EXCEEDED',
        `个人空间已达 ${currentUser.max_items} 条上限，请删除部分记录后重试，本地草稿已保留。`,
      );
    }
    if (message.includes('ERR_USER_QUOTA_BYTES')) {
      throw new AppError(
        409,
        'USER_QUOTA_BYTES_EXCEEDED',
        '个人空间已达容量上限，请删除部分记录后重试，本地草稿已保留。',
      );
    }
    if (message.includes('ERR_SITE_QUOTA_BYTES')) {
      throw new AppError(
        507,
        'SITE_STORAGE_FULL',
        '站点有效载荷空间已达 250 MiB 上限，暂停新增，请清理旧记录。',
      );
    }
    if (message.includes('UNIQUE constraint failed') && message.includes('idempotency_key')) {
      const replayed = await findExistingByIdempotency({
        db,
        userId: currentUser.id,
        idempotencyKey: input.idempotencyKey,
        nowMs,
        keyRing,
      });
      if (replayed && !replayed.expired) {
        const refreshedUser = await getUserById(db, currentUser.id);
        return {
          clip: replayed.clip,
          idempotentReplay: true,
          user: refreshedUser,
        };
      }
      throw new AppError(409, 'CLIP_ALREADY_DELETED', '该重复请求对应的记录已不存在。');
    }

    if (message.toLowerCase().includes('quota') || message.toLowerCase().includes('storage')) {
      throw new AppError(
        503,
        'FREE_TIER_QUOTA_EXCEEDED',
        '数据库免费额度或容量暂不可用，请等待配额重置后手动重试。',
      );
    }

    throw new AppError(500, 'DB_WRITE_FAILED', '保存记录失败，请稍后重试。');
  }

  const insertedRow = await db
    .prepare(
      `SELECT
         sort_id, id, user_id, kind, device_alias, idempotency_key,
         payload_bytes, text_char_count, mime_type,
         image_width, image_height, image_bytes,
         thumb_mime_type, thumb_width, thumb_height, thumb_bytes,
         ttl_seconds, created_at, expires_at
       FROM clips WHERE id = ?1 AND user_id = ?2`,
    )
    .bind(clipId, currentUser.id)
    .first<ClipDbRow>();

  if (!insertedRow) {
    throw new AppError(500, 'DB_READ_AFTER_WRITE_FAILED', '记录写入后读取失败。');
  }

  const updatedUser = await getUserById(db, currentUser.id);
  const summary = await rowToClipSummary(
    insertedRow,
    keyRing,
    input.kind === 'text' ? input.text : undefined,
  );

  return {
    clip: summary,
    idempotentReplay: false,
    user: updatedUser,
  };
}

export async function deleteUserClip(params: {
  readonly db: D1Database;
  readonly userId: UserId;
  readonly clipId: string;
  readonly nowMs: number;
}): Promise<{ readonly deleted: boolean; readonly user: UserRow }> {
  const existing = await params.db
    .prepare('SELECT id, idempotency_key FROM clips WHERE id = ?1 AND user_id = ?2')
    .bind(params.clipId, params.userId)
    .first<{ id: string; idempotency_key: string }>();

  if (!existing) {
    return { deleted: false, user: await getUserById(params.db, params.userId) };
  }

  const tombstoneExpiresAt = params.nowMs + LIMITS.TOMBSTONE_TTL_MS;
  const results = await params.db.batch([
    params.db
      .prepare('DELETE FROM clip_blobs WHERE clip_id = ?1 AND user_id = ?2')
      .bind(existing.id, params.userId),
    params.db
      .prepare('DELETE FROM clips WHERE id = ?1 AND user_id = ?2')
      .bind(existing.id, params.userId),
    params.db
      .prepare(
        `INSERT OR REPLACE INTO idempotency_tombstones (user_id, idempotency_key, clip_id, deleted_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      )
      .bind(params.userId, existing.idempotency_key, existing.id, params.nowMs, tombstoneExpiresAt),
    params.db
      .prepare(
        `UPDATE users
         SET item_count = (SELECT COUNT(*) FROM clips WHERE user_id = ?1),
             total_bytes = COALESCE((SELECT SUM(payload_bytes) FROM clips WHERE user_id = ?1), 0),
             revision = revision + 1,
             updated_at = ?2
         WHERE id = ?1`,
      )
      .bind(params.userId, params.nowMs),
    params.db
      .prepare(
        `UPDATE site_stats
         SET total_items = (SELECT COUNT(*) FROM clips),
             total_payload_bytes = COALESCE((SELECT SUM(payload_bytes) FROM clips), 0),
             updated_at = ?1
         WHERE id = 1`,
      )
      .bind(params.nowMs),
  ]);

  const deletedChanges = results[1]?.meta.changes ?? 0;
  const updatedUser = await getUserById(params.db, params.userId);
  return { deleted: deletedChanges > 0, user: updatedUser };
}

export async function clearAllUserClips(params: {
  readonly db: D1Database;
  readonly userId: UserId;
  readonly nowMs: number;
}): Promise<{ readonly deletedCount: number; readonly user: UserRow }> {
  const tombstoneExpiresAt = params.nowMs + LIMITS.TOMBSTONE_TTL_MS;

  const results = await params.db.batch([
    params.db
      .prepare(
        `INSERT OR REPLACE INTO idempotency_tombstones (user_id, idempotency_key, clip_id, deleted_at, expires_at)
         SELECT user_id, idempotency_key, id, ?2, ?3
         FROM clips
         WHERE user_id = ?1`,
      )
      .bind(params.userId, params.nowMs, tombstoneExpiresAt),
    params.db.prepare('DELETE FROM clip_blobs WHERE user_id = ?1').bind(params.userId),
    params.db.prepare('DELETE FROM clips WHERE user_id = ?1').bind(params.userId),
    params.db
      .prepare(
        `UPDATE users
         SET item_count = 0,
             total_bytes = 0,
             revision = revision + 1,
             updated_at = ?2
         WHERE id = ?1`,
      )
      .bind(params.userId, params.nowMs),
    params.db
      .prepare(
        `UPDATE site_stats
         SET total_items = (SELECT COUNT(*) FROM clips),
             total_payload_bytes = COALESCE((SELECT SUM(payload_bytes) FROM clips), 0),
             updated_at = ?1
         WHERE id = 1`,
      )
      .bind(params.nowMs),
  ]);

  const deletedCount = results[2]?.meta.changes ?? 0;
  const updatedUser = await getUserById(params.db, params.userId);
  return { deletedCount, user: updatedUser };
}
