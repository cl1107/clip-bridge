import {
  LIMITS,
  POLLING,
  isAllowedTtl,
  isSupportedImageMime,
  type AllowedTtlSeconds,
  type SupportedImageMime,
} from '../shared/constants';
import type {
  ClipSummary,
  ImageClipSummary,
  SiteStatusSnapshot,
  TextClipSummary,
  UsageSnapshot,
} from '../shared/types';
import type { RuntimeConfig } from './config';
import type { EncryptedBlobPayload, KeyRing } from './crypto';
import { AppError, type BlobKind, type UserId, type VerifiedIdentity } from './types';

const textDecoder = new TextDecoder();

export interface UserRow {
  readonly id: UserId;
  readonly auth_issuer: string;
  readonly auth_subject: string;
  readonly email: string;
  readonly revision: number;
  readonly item_count: number;
  readonly total_bytes: number;
  readonly max_items: number;
  readonly max_bytes: number;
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

function randomPrefixedId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return `${prefix}_${hex}`;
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

export function buildUsageSnapshot(user: UserRow, config: RuntimeConfig): UsageSnapshot {
  return {
    itemCount: user.item_count,
    totalBytes: user.total_bytes,
    maxItems: config.userMaxItems,
    maxBytes: config.userMaxBytes,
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
    // Fallback if pragma is restricted in a particular environment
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

  let dbBytes = 0;
  if (dbSizeOverride) {
    const custom = await dbSizeOverride();
    if (custom !== null) {
      return { siteStats, dbBytes: custom };
    }
  }
  const metaSize = (result.meta as { size_after?: number } | undefined)?.size_after;
  if (typeof metaSize === 'number' && Number.isFinite(metaSize) && metaSize > 0) {
    dbBytes = metaSize;
  } else {
    dbBytes = await getDbSizeBytes(db);
  }
  return { siteStats, dbBytes };
}

export async function getSiteStats(db: D1Database, config: RuntimeConfig): Promise<SiteStatsRow> {
  const { siteStats } = await getSiteStatsWithDbSize(db, config);
  return siteStats;
}

export async function resolveOrCreateUser(params: {
  readonly db: D1Database;
  readonly identity: VerifiedIdentity;
  readonly config: RuntimeConfig;
  readonly nowMs: number;
}): Promise<UserRow> {
  const existing = await params.db
    .prepare(
      'SELECT id, auth_issuer, auth_subject, email, revision, item_count, total_bytes, max_items, max_bytes FROM users WHERE auth_issuer = ?1 AND auth_subject = ?2',
    )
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
    return existing;
  }

  // Enforce: recreating/replacing an identity with the same email must NEVER auto-takeover an old account
  const emailOwner = await params.db
    .prepare('SELECT id FROM users WHERE email = ?1')
    .bind(params.identity.email)
    .first<{ id: string }>();

  if (emailOwner) {
    throw new AppError(
      403,
      'IDENTITY_CONFLICT',
      '该邮箱已绑定到历史身份主体，账号重建或更换身份后不会自动接管旧空间。',
    );
  }

  const newUserId = randomPrefixedId('usr') as UserId;
  try {
    await params.db
      .prepare(
        `INSERT INTO users (
          id, auth_issuer, auth_subject, email, revision, item_count, total_bytes,
          max_items, max_bytes, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, 0, 0, 0, ?5, ?6, ?7, ?7)`,
      )
      .bind(
        newUserId,
        params.identity.issuer,
        params.identity.subject,
        params.identity.email,
        params.config.userMaxItems,
        params.config.userMaxBytes,
        params.nowMs,
      )
      .run();
  } catch {
    // Handle concurrent first-login race cleanly
    const raced = await params.db
      .prepare(
        'SELECT id, auth_issuer, auth_subject, email, revision, item_count, total_bytes, max_items, max_bytes FROM users WHERE auth_issuer = ?1 AND auth_subject = ?2',
      )
      .bind(params.identity.issuer, params.identity.subject)
      .first<UserRow>();
    if (raced && raced.email === params.identity.email) {
      return raced;
    }
    throw new AppError(
      403,
      'IDENTITY_CONFLICT',
      '该邮箱已绑定到其他身份主体，已拒绝接管。',
    );
  }

  return {
    id: newUserId,
    auth_issuer: params.identity.issuer,
    auth_subject: params.identity.subject,
    email: params.identity.email,
    revision: 0,
    item_count: 0,
    total_bytes: 0,
    max_items: params.config.userMaxItems,
    max_bytes: params.config.userMaxBytes,
  };
}

export async function getUserById(db: D1Database, userId: UserId): Promise<UserRow> {
  const row = await db
    .prepare(
      'SELECT id, auth_issuer, auth_subject, email, revision, item_count, total_bytes, max_items, max_bytes FROM users WHERE id = ?1',
    )
    .bind(userId)
    .first<UserRow>();
  if (!row) {
    throw new AppError(401, 'USER_NOT_FOUND', '用户状态异常，请重新登录。');
  }
  return row;
}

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
    statements.push(
      params.db
        .prepare('DELETE FROM idempotency_tombstones WHERE expires_at <= ?1')
        .bind(params.nowMs),
    );
    statements.push(
      params.db.prepare('DELETE FROM rate_limits WHERE expires_at <= ?1').bind(params.nowMs),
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

  const rawMime = params.blobKind === 'thumb' ? row.thumb_mime_type ?? row.mime_type : row.mime_type;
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
    currentUser.item_count + 1 > config.userMaxItems ||
    currentUser.total_bytes + payloadBytes > config.userMaxBytes;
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

  // 5. Execute all writes, quotas, rate limits, and revision bump inside ONE atomic D1 batch
  const statements: D1PreparedStatement[] = [
    // Rate limit: per minute
    db
      .prepare(
        `INSERT INTO rate_limits (user_id, bucket_type, bucket_key, count, limit_value, expires_at)
         VALUES (?1, 'minute', ?2, 1, ?3, ?4)
         ON CONFLICT (user_id, bucket_type, bucket_key)
         DO UPDATE SET count = count + 1, limit_value = excluded.limit_value`,
      )
      .bind(currentUser.id, rateWindows.minuteKey, config.rateLimitPerMinute, rateWindows.minuteExpiresAt),

    // Rate limit: per day
    db
      .prepare(
        `INSERT INTO rate_limits (user_id, bucket_type, bucket_key, count, limit_value, expires_at)
         VALUES (?1, 'day', ?2, 1, ?3, ?4)
         ON CONFLICT (user_id, bucket_type, bucket_key)
         DO UPDATE SET count = count + 1, limit_value = excluded.limit_value`,
      )
      .bind(currentUser.id, rateWindows.dayKey, config.rateLimitPerDay, rateWindows.dayExpiresAt),

    // Atomic user quota + revision bump (enforced by trg_users_quota_check)
    db
      .prepare(
        `UPDATE users
         SET item_count = item_count + 1,
             total_bytes = total_bytes + ?1,
             max_items = ?2,
             max_bytes = ?3,
             revision = revision + 1,
             updated_at = ?4
         WHERE id = ?5`,
      )
      .bind(payloadBytes, config.userMaxItems, config.userMaxBytes, nowMs, currentUser.id),

    // Atomic site quota update (enforced by trg_site_stats_quota_check)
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

    // Insert clip metadata (enforces UNIQUE(user_id, idempotency_key) & trg_clips_no_resurrect_tombstone)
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
        `个人空间已达 ${config.userMaxItems} 条上限，请删除部分记录后重试，本地草稿已保留。`,
      );
    }
    if (message.includes('ERR_USER_QUOTA_BYTES')) {
      throw new AppError(
        409,
        'USER_QUOTA_BYTES_EXCEEDED',
        '个人空间已达 50 MiB 容量上限，请删除部分记录后重试，本地草稿已保留。',
      );
    }
    if (message.includes('ERR_SITE_QUOTA_BYTES')) {
      throw new AppError(
        507,
        'SITE_STORAGE_FULL',
        '站点有效载荷空间已达 250 MiB 上限，暂停新增，请清理旧记录。',
      );
    }
    if (
      message.includes('UNIQUE constraint failed') &&
      message.includes('idempotency_key')
    ) {
      // Concurrent duplicate submission: entire batch rolled back, so rate limit was NOT double-counted!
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
