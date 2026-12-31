import {
  DEFAULT_TTL_SECONDS,
  LIMITS,
  fileChunkCount,
  fileChunkPlainBytes,
} from '../shared/constants';
import type { ClipSummary, FileUploadInitResponse, UsageSnapshot } from '../shared/types';
import type { RuntimeConfig } from './config';
import type { KeyRing } from './crypto';
import {
  buildUsageSnapshot,
  computeSiteStatus,
  getSiteStatsWithDbSize,
  getUserById,
  toUint8Array,
  type UserRow,
} from './repository';
import { AppError, type UserId } from './types';

const UPLOAD_ID_RE = /^upl_[a-f0-9]{32}$/;
const CLIP_ID_RE = /^clp_[a-f0-9]{32}$/;
const USER_ID_RE = /^usr_[a-f0-9]{32}$/;
const NONCE_HEX_RE = /^[a-f0-9]{24}$/;
const PURGE_BATCH_SIZE = 10;

interface UploadRow {
  readonly id: string;
  readonly user_id: string;
  readonly clip_id: string;
  readonly idempotency_key: string;
  readonly file_name: string;
  readonly mime_type: string;
  readonly total_bytes: number;
  readonly chunk_size: number;
  readonly chunk_count: number;
  readonly device_alias: string;
  readonly ttl_seconds: number;
  readonly expires_at: number;
  readonly created_at: number;
  readonly session_expires_at: number;
  readonly status: 'pending' | 'complete';
}

interface RateLimitWindows {
  readonly minuteKey: string;
  readonly minuteResetSeconds: number;
  readonly minuteExpiresAt: number;
  readonly dayKey: string;
  readonly dayResetSeconds: number;
  readonly dayExpiresAt: number;
}

function getRateLimitWindows(nowMs: number): RateLimitWindows {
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

export function nonceToHex(nonce: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < nonce.length; i += 1) {
    hex += nonce[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export function requireFilesBucket(bucket: R2Bucket | undefined): R2Bucket {
  if (!bucket) {
    throw new AppError(503, 'FILES_NOT_CONFIGURED', '文件存储尚未配置，暂时不能发送或下载文件。');
  }
  return bucket;
}

export function sanitizeFileName(raw: unknown): string {
  if (typeof raw !== 'string') return 'file';
  const base = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  // Strip C0/C1 control characters and Unicode bidirectional override characters to prevent spoofing.
  const stripped = base
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .replace(/^\.+/, '')
    .trim();
  const cleaned = Array.from(stripped)
    .slice(0, LIMITS.FILE_NAME_MAX_CHARS)
    .join('')
    .trim();
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') return 'file';
  return cleaned;
}

export function sanitizeDeclaredMime(raw: unknown): string {
  if (typeof raw !== 'string') return 'application/octet-stream';
  const mime = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/.test(mime)) {
    return 'application/octet-stream';
  }
  return mime;
}

export function fileClipPrefix(userId: string, clipId: string): string {
  if (!USER_ID_RE.test(userId) || !CLIP_ID_RE.test(clipId)) {
    throw new AppError(500, 'FILE_KEY_INVALID', '文件对象前缀无效。');
  }
  return `u/${userId}/c/${clipId}/`;
}

export function fileObjectKey(
  userId: string,
  clipId: string,
  chunkIndex: number,
  nonce: Uint8Array | string,
): string {
  const nonceHex = typeof nonce === 'string' ? nonce : nonceToHex(nonce);
  if (
    !USER_ID_RE.test(userId) ||
    !CLIP_ID_RE.test(clipId) ||
    !Number.isSafeInteger(chunkIndex) ||
    chunkIndex < 0 ||
    !NONCE_HEX_RE.test(nonceHex)
  ) {
    throw new AppError(500, 'FILE_KEY_INVALID', '文件对象键无效。');
  }
  return `u/${userId}/c/${clipId}/${chunkIndex}-${nonceHex}`;
}

function randomPrefixedId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return `${prefix}_${hex}`;
}

function assertPositiveFileSize(totalBytes: number): void {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 1) {
    throw new AppError(400, 'FILE_EMPTY', '不能发送空文件。');
  }
  if (totalBytes > LIMITS.FILE_MAX_BYTES) {
    throw new AppError(413, 'FILE_TOO_LARGE', '单个文件不能超过 50 MiB。');
  }
}

async function loadUpload(
  db: D1Database,
  userId: UserId,
  uploadId: string,
): Promise<UploadRow | null> {
  if (!UPLOAD_ID_RE.test(uploadId)) return null;
  return db
    .prepare(
      `SELECT id, user_id, clip_id, idempotency_key, file_name, mime_type, total_bytes,
              chunk_size, chunk_count, device_alias, ttl_seconds, expires_at, created_at,
              session_expires_at, status
       FROM file_uploads WHERE id = ?1 AND user_id = ?2`,
    )
    .bind(uploadId, userId)
    .first<UploadRow>();
}

async function receivedChunkIndexes(db: D1Database, userId: string, clipId: string): Promise<number[]> {
  const result = await db
    .prepare(
      'SELECT chunk_index FROM clip_file_chunks WHERE user_id = ?1 AND clip_id = ?2 ORDER BY chunk_index',
    )
    .bind(userId, clipId)
    .all<{ chunk_index: number }>();
  return result.results.map((row) => row.chunk_index);
}

async function loadFileSummary(
  db: D1Database,
  userId: string,
  clipId: string,
): Promise<ClipSummary | null> {
  const row = await db
    .prepare(
      `SELECT sort_id, id, device_alias, payload_bytes, mime_type, file_name, chunk_count,
              chunk_size, ttl_seconds, created_at, expires_at
       FROM clips WHERE id = ?1 AND user_id = ?2 AND kind = 'file'`,
    )
    .bind(clipId, userId)
    .first<{
      sort_id: number;
      id: string;
      device_alias: string;
      payload_bytes: number;
      mime_type: string;
      file_name: string | null;
      chunk_count: number | null;
      chunk_size: number | null;
      ttl_seconds: number;
      created_at: number;
      expires_at: number;
    }>();
  if (!row) return null;
  return {
    id: row.id,
    sortId: row.sort_id,
    kind: 'file',
    mimeType: row.mime_type || 'application/octet-stream',
    deviceAlias: row.device_alias,
    payloadBytes: row.payload_bytes,
    fileName: row.file_name || 'file',
    chunkCount: row.chunk_count ?? 0,
    chunkSize: row.chunk_size ?? LIMITS.FILE_CHUNK_BYTES,
    ttlSeconds:
      row.ttl_seconds === 600 ||
      row.ttl_seconds === 3600 ||
      row.ttl_seconds === 86400 ||
      row.ttl_seconds === 604800
        ? row.ttl_seconds
        : DEFAULT_TTL_SECONDS,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function initBody(params: {
  readonly upload: UploadRow;
  readonly receivedChunks: readonly number[];
  readonly clip: ClipSummary | null;
  readonly idempotentReplay: boolean;
  readonly user: UserRow;
  readonly nowMs: number;
}): FileUploadInitResponse {
  return {
    uploadId: params.upload.id,
    clipId: params.upload.clip_id,
    chunkSize: params.upload.chunk_size,
    chunkCount: params.upload.chunk_count,
    totalBytes: params.upload.total_bytes,
    fileName: params.upload.file_name,
    receivedChunks: params.receivedChunks,
    status: params.upload.status,
    ...(params.clip ? { clip: params.clip } : {}),
    idempotentReplay: params.idempotentReplay,
    revision: params.user.revision,
    serverTime: params.nowMs,
    usage: buildUsageSnapshot(params.user),
  };
}

export async function deleteClipPrefix(
  bucket: R2Bucket,
  userId: string,
  clipId: string,
): Promise<void> {
  if (!USER_ID_RE.test(userId) || !CLIP_ID_RE.test(clipId)) return;
  const prefix = fileClipPrefix(userId, clipId);
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    if (listed.objects.length > 0) {
      await bucket.delete(listed.objects.map((object) => object.key));
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

export async function deleteClipPrefixesBestEffort(params: {
  readonly bucket: R2Bucket | undefined;
  readonly userId: string;
  readonly clipIds: readonly string[];
  readonly onError?: (clipId: string, err: unknown) => void;
}): Promise<void> {
  if (!params.bucket || params.clipIds.length === 0) return;
  for (const clipId of params.clipIds) {
    try {
      await deleteClipPrefix(params.bucket, params.userId, clipId);
    } catch (err) {
      params.onError?.(clipId, err);
    }
  }
}

// Atomically delete a pending upload in D1 first, and only then delete its R2 objects.
// This guarantees a completed upload can never have its R2 objects or chunk metadata wiped by a race.
async function discardPendingUploadAtomic(params: {
  readonly db: D1Database;
  readonly bucket: R2Bucket;
  readonly uploadId: string;
  readonly userId: string;
  readonly clipId: string;
  readonly requireExpired: boolean;
  readonly nowMs: number;
}): Promise<boolean> {
  const deleteUploadStmt = params.requireExpired
    ? params.db
        .prepare(
          `DELETE FROM file_uploads
           WHERE id = ?1 AND user_id = ?2 AND status = 'pending' AND session_expires_at <= ?3`,
        )
        .bind(params.uploadId, params.userId, params.nowMs)
    : params.db
        .prepare(
          `DELETE FROM file_uploads
           WHERE id = ?1 AND user_id = ?2 AND status = 'pending'`,
        )
        .bind(params.uploadId, params.userId);

  const results = await params.db.batch([
    deleteUploadStmt,
    params.db
      .prepare(
        `DELETE FROM clip_file_chunks
         WHERE clip_id = ?1 AND user_id = ?2
           AND NOT EXISTS (SELECT 1 FROM clips WHERE id = ?1)
           AND NOT EXISTS (SELECT 1 FROM file_uploads WHERE clip_id = ?1)`,
      )
      .bind(params.clipId, params.userId),
  ]);

  const deletedUpload = (results[0]?.meta.changes ?? 0) === 1;
  if (deletedUpload) {
    try {
      await deleteClipPrefix(params.bucket, params.userId, params.clipId);
    } catch {
      // Best-effort cleanup after D1 state transition has already committed.
    }
  }
  return deletedUpload;
}

function mapFileWriteError(
  err: unknown,
  config: RuntimeConfig,
  user: UserRow,
  rateWindows?: RateLimitWindows,
): AppError {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('ERR_IDEMPOTENCY_DELETED')) {
    return new AppError(409, 'CLIP_ALREADY_DELETED', '该记录已被删除，延迟重试不会重新恢复已删内容。');
  }
  if (message.includes('ERR_RATE_LIMIT_MINUTE')) {
    return new AppError(
      429,
      'RATE_LIMIT_MINUTE',
      `发送过于频繁（每分钟最多 ${config.rateLimitPerMinute} 条），请稍候再试。`,
      rateWindows?.minuteResetSeconds,
    );
  }
  if (message.includes('ERR_RATE_LIMIT_DAY')) {
    return new AppError(
      429,
      'RATE_LIMIT_DAY',
      `今日发送已达上限（每天最多 ${config.rateLimitPerDay} 条），将于 UTC 00:00 后重置。`,
      rateWindows?.dayResetSeconds,
    );
  }
  if (message.includes('ERR_USER_QUOTA_COUNT')) {
    return new AppError(
      409,
      'USER_QUOTA_COUNT_EXCEEDED',
      `个人空间已达 ${user.max_items} 条上限，请删除部分记录后重试。`,
    );
  }
  if (message.includes('ERR_USER_QUOTA_BYTES')) {
    return new AppError(409, 'USER_QUOTA_BYTES_EXCEEDED', '个人空间已达容量上限，请删除部分记录后重试。');
  }
  if (message.includes('ERR_SITE_QUOTA_BYTES')) {
    return new AppError(507, 'SITE_STORAGE_FULL', '站点有效载荷空间已达上限，暂停新增，请清理旧记录。');
  }
  if (message.includes('ERR_FILE_CHUNKS_INCOMPLETE')) {
    return new AppError(409, 'FILE_CHUNKS_INCOMPLETE', '文件分块不完整，请继续上传后再确认。');
  }
  if (err instanceof AppError) return err;
  return new AppError(500, 'DB_WRITE_FAILED', '保存文件记录失败，请稍后重试。');
}

async function assertRateLimitAllowsPreflight(params: {
  readonly db: D1Database;
  readonly userId: UserId;
  readonly config: RuntimeConfig;
  readonly nowMs: number;
}): Promise<void> {
  const rateWindows = getRateLimitWindows(params.nowMs);
  const rows = await params.db
    .prepare(
      `SELECT bucket_type, count FROM rate_limits
       WHERE user_id = ?1
         AND ((bucket_type = 'minute' AND bucket_key = ?2)
           OR (bucket_type = 'day' AND bucket_key = ?3))`,
    )
    .bind(params.userId, rateWindows.minuteKey, rateWindows.dayKey)
    .all<{ bucket_type: string; count: number }>();

  for (const row of rows.results) {
    if (row.bucket_type === 'minute' && row.count >= params.config.rateLimitPerMinute) {
      throw new AppError(
        429,
        'RATE_LIMIT_MINUTE',
        `发送过于频繁（每分钟最多 ${params.config.rateLimitPerMinute} 条），请稍候再试。`,
        rateWindows.minuteResetSeconds,
      );
    }
    if (row.bucket_type === 'day' && row.count >= params.config.rateLimitPerDay) {
      throw new AppError(
        429,
        'RATE_LIMIT_DAY',
        `今日发送已达上限（每天最多 ${params.config.rateLimitPerDay} 条），将于 UTC 00:00 后重置。`,
        rateWindows.dayResetSeconds,
      );
    }
  }
}

async function assertStorageAllows(params: {
  readonly db: D1Database;
  readonly config: RuntimeConfig;
  readonly user: UserRow;
  readonly totalBytes: number;
  readonly getDbSizeOverride?: () => Promise<number | null>;
}): Promise<void> {
  if (params.user.item_count + 1 > params.user.max_items) {
    throw new AppError(
      409,
      'USER_QUOTA_COUNT_EXCEEDED',
      `个人空间已达 ${params.user.max_items} 条上限，请删除部分记录后重试。`,
    );
  }
  if (params.user.total_bytes + params.totalBytes > params.user.max_bytes) {
    throw new AppError(409, 'USER_QUOTA_BYTES_EXCEEDED', '个人空间剩余容量不足，无法发送这个文件。');
  }
  const { siteStats, dbBytes } = await getSiteStatsWithDbSize(
    params.db,
    params.config,
    params.getDbSizeOverride,
  );
  const siteStatus = computeSiteStatus({ siteStats, dbBytes, config: params.config });
  if (!siteStatus.writesAllowed) {
    throw new AppError(507, 'SITE_STORAGE_FULL', siteStatus.reason ?? '站点空间已达保护上限，暂停新增。');
  }
  if (siteStats.total_payload_bytes + params.totalBytes > params.config.siteMaxPayloadBytes) {
    throw new AppError(507, 'SITE_STORAGE_FULL', '站点有效载荷空间不足，暂停新增。');
  }
}

export async function initFileUpload(
  params: {
    readonly db: D1Database;
    readonly bucket: R2Bucket;
    readonly user: UserRow;
    readonly config: RuntimeConfig;
    readonly nowMs: number;
    readonly fileName: string;
    readonly mimeType: string;
    readonly totalBytes: number;
    readonly deviceAlias: string;
    readonly idempotencyKey: string;
    readonly getDbSizeOverride?: () => Promise<number | null>;
  },
  attempt = 0,
): Promise<FileUploadInitResponse> {
  assertPositiveFileSize(params.totalBytes);
  const chunkSize = LIMITS.FILE_CHUNK_BYTES;
  const chunkCount = fileChunkCount(params.totalBytes, chunkSize);
  if (chunkCount < 1 || chunkCount > fileChunkCount(LIMITS.FILE_MAX_BYTES, chunkSize)) {
    throw new AppError(400, 'FILE_CHUNK_PLAN_INVALID', '无法为该文件规划分块。');
  }

  const existing = await params.db
    .prepare(
      `SELECT id, user_id, clip_id, idempotency_key, file_name, mime_type, total_bytes,
              chunk_size, chunk_count, device_alias, ttl_seconds, expires_at, created_at,
              session_expires_at, status
       FROM file_uploads WHERE user_id = ?1 AND idempotency_key = ?2`,
    )
    .bind(params.user.id, params.idempotencyKey)
    .first<UploadRow>();

  if (existing) {
    if (existing.total_bytes !== params.totalBytes || existing.file_name !== params.fileName) {
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', '相同请求标识对应了不同的文件，请重新选择后再发送。');
    }
    if (existing.status === 'complete') {
      const clip = await loadFileSummary(params.db, params.user.id, existing.clip_id);
      if (!clip) {
        throw new AppError(409, 'CLIP_ALREADY_DELETED', '该文件此前已发送，但记录已不存在。');
      }
      return initBody({
        upload: existing,
        receivedChunks: await receivedChunkIndexes(params.db, params.user.id, existing.clip_id),
        clip,
        idempotentReplay: true,
        user: params.user,
        nowMs: params.nowMs,
      });
    }

    if (existing.session_expires_at <= params.nowMs) {
      const discarded = await discardPendingUploadAtomic({
        db: params.db,
        bucket: params.bucket,
        uploadId: existing.id,
        userId: existing.user_id,
        clipId: existing.clip_id,
        requireExpired: true,
        nowMs: params.nowMs,
      });
      if (!discarded && attempt < 2) {
        return initFileUpload(params, attempt + 1);
      }
      // Fall through to create a fresh upload session for this retry.
    } else {
      const sessionExpiresAt = params.nowMs + LIMITS.FILE_UPLOAD_SESSION_MS;
      const updated = await params.db
        .prepare(
          `UPDATE file_uploads
           SET session_expires_at = ?1
           WHERE id = ?2 AND user_id = ?3 AND status = 'pending' AND session_expires_at > ?4`,
        )
        .bind(sessionExpiresAt, existing.id, params.user.id, params.nowMs)
        .run();
      if ((updated.meta.changes ?? 0) === 0 && attempt < 2) {
        return initFileUpload(params, attempt + 1);
      }
      return initBody({
        upload: { ...existing, session_expires_at: sessionExpiresAt },
        receivedChunks: await receivedChunkIndexes(params.db, params.user.id, existing.clip_id),
        clip: null,
        idempotentReplay: true,
        user: params.user,
        nowMs: params.nowMs,
      });
    }
  }

  // Reject collision with an existing clip (e.g. text/image) before accepting any file chunks.
  const existingClip = await params.db
    .prepare('SELECT id, kind FROM clips WHERE user_id = ?1 AND idempotency_key = ?2')
    .bind(params.user.id, params.idempotencyKey)
    .first<{ id: string; kind: string }>();
  if (existingClip) {
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', '相同请求标识已被其他记录使用，请重新选择后再发送。');
  }

  const tombstone = await params.db
    .prepare(
      'SELECT clip_id FROM idempotency_tombstones WHERE user_id = ?1 AND idempotency_key = ?2 AND expires_at > ?3',
    )
    .bind(params.user.id, params.idempotencyKey, params.nowMs)
    .first<{ clip_id: string }>();
  if (tombstone) {
    throw new AppError(409, 'CLIP_ALREADY_DELETED', '该记录已被删除，延迟重试不会重新恢复已删内容。');
  }

  await assertRateLimitAllowsPreflight({
    db: params.db,
    userId: params.user.id,
    config: params.config,
    nowMs: params.nowMs,
  });
  await assertStorageAllows(params);

  const pending = await params.db
    .prepare(
      `SELECT COUNT(*) AS n FROM file_uploads
       WHERE user_id = ?1 AND status = 'pending' AND session_expires_at > ?2`,
    )
    .bind(params.user.id, params.nowMs)
    .first<{ n: number }>();
  if ((pending?.n ?? 0) >= LIMITS.FILE_MAX_PENDING_UPLOADS) {
    throw new AppError(429, 'FILE_UPLOAD_BUSY', '还有未完成的文件上传，请先完成或取消后再试。');
  }

  const upload: UploadRow = {
    id: randomPrefixedId('upl'),
    user_id: params.user.id,
    clip_id: randomPrefixedId('clp'),
    idempotency_key: params.idempotencyKey,
    file_name: params.fileName,
    mime_type: params.mimeType,
    total_bytes: params.totalBytes,
    chunk_size: chunkSize,
    chunk_count: chunkCount,
    device_alias: params.deviceAlias,
    ttl_seconds: DEFAULT_TTL_SECONDS,
    created_at: params.nowMs,
    expires_at: params.nowMs + DEFAULT_TTL_SECONDS * 1000,
    session_expires_at: params.nowMs + LIMITS.FILE_UPLOAD_SESSION_MS,
    status: 'pending',
  };

  try {
    await params.db
      .prepare(
        `INSERT INTO file_uploads (
           id, user_id, clip_id, idempotency_key, file_name, mime_type, total_bytes,
           chunk_size, chunk_count, device_alias, ttl_seconds, expires_at, created_at,
           session_expires_at, status
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 'pending')`,
      )
      .bind(
        upload.id,
        upload.user_id,
        upload.clip_id,
        upload.idempotency_key,
        upload.file_name,
        upload.mime_type,
        upload.total_bytes,
        upload.chunk_size,
        upload.chunk_count,
        upload.device_alias,
        upload.ttl_seconds,
        upload.expires_at,
        upload.created_at,
        upload.session_expires_at,
      )
      .run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('UNIQUE') && message.includes('idempotency_key') && attempt < 2) {
      return initFileUpload(params, attempt + 1);
    }
    throw mapFileWriteError(err, params.config, params.user);
  }

  return initBody({
    upload,
    receivedChunks: [],
    clip: null,
    idempotentReplay: false,
    user: params.user,
    nowMs: params.nowMs,
  });
}

export async function abortFileUpload(params: {
  readonly db: D1Database;
  readonly bucket: R2Bucket;
  readonly userId: UserId;
  readonly uploadId: string;
  readonly nowMs: number;
}): Promise<{ readonly aborted: boolean }> {
  const upload = await loadUpload(params.db, params.userId, params.uploadId);
  if (!upload || upload.status !== 'pending') {
    return { aborted: false };
  }
  const aborted = await discardPendingUploadAtomic({
    db: params.db,
    bucket: params.bucket,
    uploadId: upload.id,
    userId: upload.user_id,
    clipId: upload.clip_id,
    requireExpired: false,
    nowMs: params.nowMs,
  });
  return { aborted };
}

export async function putFileChunk(params: {
  readonly db: D1Database;
  readonly bucket: R2Bucket;
  readonly keyRing: KeyRing;
  readonly userId: UserId;
  readonly uploadId: string;
  readonly chunkIndex: number;
  readonly plaintext: Uint8Array;
  readonly nowMs: number;
}): Promise<{ readonly alreadyStored: boolean; readonly chunkIndex: number }> {
  const upload = await loadUpload(params.db, params.userId, params.uploadId);
  if (!upload || upload.status !== 'pending') {
    throw new AppError(404, 'UPLOAD_NOT_FOUND', '上传任务不存在或已结束。');
  }
  if (upload.session_expires_at <= params.nowMs) {
    await discardPendingUploadAtomic({
      db: params.db,
      bucket: params.bucket,
      uploadId: upload.id,
      userId: upload.user_id,
      clipId: upload.clip_id,
      requireExpired: true,
      nowMs: params.nowMs,
    });
    throw new AppError(410, 'UPLOAD_EXPIRED', '上传任务已过期，请重新发送文件。');
  }
  if (
    !Number.isSafeInteger(params.chunkIndex) ||
    params.chunkIndex < 0 ||
    params.chunkIndex >= upload.chunk_count
  ) {
    throw new AppError(400, 'FILE_CHUNK_INDEX_INVALID', '文件分块序号无效。');
  }
  const expected = fileChunkPlainBytes(upload.total_bytes, params.chunkIndex, upload.chunk_size);
  if (params.plaintext.byteLength !== expected) {
    throw new AppError(400, 'FILE_CHUNK_SIZE_INVALID', '文件分块大小与声明不一致。');
  }

  const existing = await params.db
    .prepare(
      'SELECT plain_bytes FROM clip_file_chunks WHERE clip_id = ?1 AND user_id = ?2 AND chunk_index = ?3',
    )
    .bind(upload.clip_id, params.userId, params.chunkIndex)
    .first<{ plain_bytes: number }>();
  if (existing) {
    return { alreadyStored: true, chunkIndex: params.chunkIndex };
  }

  const enc = await params.keyRing.encryptFileChunk({
    plaintext: params.plaintext,
    userId: params.userId,
    clipId: upload.clip_id,
    chunkIndex: params.chunkIndex,
    expiresAt: upload.expires_at,
  });
  // Bind each R2 object key to its unique 96-bit nonce so concurrent PUTs of the same chunk
  // can never overwrite the winning ciphertext referenced by D1.
  const objectKey = fileObjectKey(params.userId, upload.clip_id, params.chunkIndex, enc.nonce);
  await params.bucket.put(objectKey, enc.ciphertext, {
    httpMetadata: { contentType: 'application/octet-stream' },
  });

  try {
    const insertResult = await params.db
      .prepare(
        `INSERT INTO clip_file_chunks (clip_id, user_id, chunk_index, key_version, nonce, plain_bytes)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6
         WHERE EXISTS (
           SELECT 1 FROM file_uploads
           WHERE id = ?7 AND user_id = ?2 AND status = 'pending' AND session_expires_at > ?8
         )`,
      )
      .bind(
        upload.clip_id,
        params.userId,
        params.chunkIndex,
        enc.keyVersion,
        enc.nonce,
        params.plaintext.byteLength,
        upload.id,
        params.nowMs,
      )
      .run();

    if ((insertResult.meta.changes ?? 0) === 0) {
      await params.bucket.delete(objectKey).catch(() => {});
      const latest = await loadUpload(params.db, params.userId, params.uploadId);
      if (latest && latest.status === 'pending' && latest.session_expires_at <= params.nowMs) {
        throw new AppError(410, 'UPLOAD_EXPIRED', '上传任务已过期，请重新发送文件。');
      }
      throw new AppError(404, 'UPLOAD_NOT_FOUND', '上传任务不存在或已结束。');
    }
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    await params.bucket.delete(objectKey).catch(() => {});
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('UNIQUE') || message.includes('PRIMARY KEY')) {
      return { alreadyStored: true, chunkIndex: params.chunkIndex };
    }
    throw new AppError(500, 'FILE_CHUNK_STORE_FAILED', '保存文件分块失败，请重试。');
  }
  return { alreadyStored: false, chunkIndex: params.chunkIndex };
}

export async function completeFileUpload(params: {
  readonly db: D1Database;
  readonly bucket: R2Bucket;
  readonly user: UserRow;
  readonly config: RuntimeConfig;
  readonly uploadId: string;
  readonly nowMs: number;
  readonly getDbSizeOverride?: () => Promise<number | null>;
}): Promise<{
  readonly clip: ClipSummary;
  readonly idempotentReplay: boolean;
  readonly user: UserRow;
  readonly usage: UsageSnapshot;
}> {
  const upload = await loadUpload(params.db, params.user.id, params.uploadId);
  if (!upload) {
    throw new AppError(404, 'UPLOAD_NOT_FOUND', '上传任务不存在或已结束。');
  }
  if (upload.status === 'complete') {
    const clip = await loadFileSummary(params.db, params.user.id, upload.clip_id);
    if (!clip) {
      throw new AppError(409, 'CLIP_ALREADY_DELETED', '该文件此前已发送，但记录已不存在。');
    }
    return { clip, idempotentReplay: true, user: params.user, usage: buildUsageSnapshot(params.user) };
  }
  if (upload.session_expires_at <= params.nowMs) {
    await discardPendingUploadAtomic({
      db: params.db,
      bucket: params.bucket,
      uploadId: upload.id,
      userId: upload.user_id,
      clipId: upload.clip_id,
      requireExpired: true,
      nowMs: params.nowMs,
    });
    throw new AppError(410, 'UPLOAD_EXPIRED', '上传任务已过期，请重新发送文件。');
  }

  const chunks = await params.db
    .prepare(
      `SELECT chunk_index, plain_bytes FROM clip_file_chunks
       WHERE clip_id = ?1 AND user_id = ?2 ORDER BY chunk_index`,
    )
    .bind(upload.clip_id, params.user.id)
    .all<{ chunk_index: number; plain_bytes: number }>();
  if (chunks.results.length !== upload.chunk_count) {
    throw new AppError(409, 'FILE_CHUNKS_INCOMPLETE', '文件分块尚未传完，请继续上传后再确认。');
  }
  let sum = 0;
  for (let index = 0; index < upload.chunk_count; index += 1) {
    const row = chunks.results[index];
    const expected = fileChunkPlainBytes(upload.total_bytes, index, upload.chunk_size);
    if (!row || row.chunk_index !== index || row.plain_bytes !== expected) {
      throw new AppError(409, 'FILE_CHUNKS_INCOMPLETE', '文件分块不完整或顺序错误。');
    }
    sum += row.plain_bytes;
  }
  if (sum !== upload.total_bytes) {
    throw new AppError(409, 'FILE_CHUNKS_INCOMPLETE', '文件分块大小合计与原文件不一致。');
  }

  await assertStorageAllows({
    db: params.db,
    config: params.config,
    user: params.user,
    totalBytes: upload.total_bytes,
    ...(params.getDbSizeOverride ? { getDbSizeOverride: params.getDbSizeOverride } : {}),
  });

  const rateWindows = getRateLimitWindows(params.nowMs);

  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO rate_limits (user_id, bucket_type, bucket_key, count, limit_value, expires_at)
           VALUES (?1, 'minute', ?2, 1, ?3, ?4)
           ON CONFLICT (user_id, bucket_type, bucket_key)
           DO UPDATE SET count = count + 1, limit_value = excluded.limit_value`,
        )
        .bind(
          params.user.id,
          rateWindows.minuteKey,
          params.config.rateLimitPerMinute,
          rateWindows.minuteExpiresAt,
        ),
      params.db
        .prepare(
          `INSERT INTO rate_limits (user_id, bucket_type, bucket_key, count, limit_value, expires_at)
           VALUES (?1, 'day', ?2, 1, ?3, ?4)
           ON CONFLICT (user_id, bucket_type, bucket_key)
           DO UPDATE SET count = count + 1, limit_value = excluded.limit_value`,
        )
        .bind(
          params.user.id,
          rateWindows.dayKey,
          params.config.rateLimitPerDay,
          rateWindows.dayExpiresAt,
        ),
      params.db
        .prepare(
          `UPDATE users
           SET item_count = item_count + 1,
               total_bytes = total_bytes + ?1,
               revision = revision + 1,
               updated_at = ?2
           WHERE id = ?3`,
        )
        .bind(upload.total_bytes, params.nowMs, params.user.id),
      params.db
        .prepare(
          `UPDATE site_stats
           SET total_items = total_items + 1,
               total_payload_bytes = total_payload_bytes + ?1,
               max_payload_bytes = ?2,
               updated_at = ?3
           WHERE id = 1`,
        )
        .bind(upload.total_bytes, params.config.siteMaxPayloadBytes, params.nowMs),
      params.db
        .prepare(
          `INSERT INTO clips (
             id, user_id, kind, device_alias, idempotency_key,
             payload_bytes, mime_type, file_name, chunk_count, chunk_size,
             ttl_seconds, created_at, expires_at
           ) VALUES (?1, ?2, 'file', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
        )
        .bind(
          upload.clip_id,
          params.user.id,
          upload.device_alias,
          upload.idempotency_key,
          upload.total_bytes,
          upload.mime_type,
          upload.file_name,
          upload.chunk_count,
          upload.chunk_size,
          upload.ttl_seconds,
          upload.created_at,
          upload.expires_at,
        ),
      params.db
        .prepare(
          `UPDATE file_uploads SET status = 'complete'
           WHERE id = ?1 AND user_id = ?2 AND status = 'pending'`,
        )
        .bind(upload.id, params.user.id),
    ]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isConcurrentComplete =
      message.includes('ERR_FILE_UPLOAD_NOT_PENDING') ||
      (message.includes('UNIQUE') &&
        (message.includes('clips.id') || message.includes('idempotency_key')));
    if (isConcurrentComplete) {
      const clip = await loadFileSummary(params.db, params.user.id, upload.clip_id);
      if (clip) {
        const user = await getUserById(params.db, params.user.id);
        return { clip, idempotentReplay: true, user, usage: buildUsageSnapshot(user) };
      }
      if (message.includes('ERR_FILE_UPLOAD_NOT_PENDING')) {
        throw new AppError(404, 'UPLOAD_NOT_FOUND', '上传任务不存在或已结束。');
      }
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', '相同请求标识已被其他记录使用。');
    }
    throw mapFileWriteError(err, params.config, params.user, rateWindows);
  }

  const clip = await loadFileSummary(params.db, params.user.id, upload.clip_id);
  if (!clip) {
    throw new AppError(500, 'DB_READ_AFTER_WRITE_FAILED', '文件记录写入后读取失败。');
  }
  const user = await getUserById(params.db, params.user.id);
  return { clip, idempotentReplay: false, user, usage: buildUsageSnapshot(user) };
}

export async function readFileChunk(params: {
  readonly db: D1Database;
  readonly bucket: R2Bucket;
  readonly keyRing: KeyRing;
  readonly userId: UserId;
  readonly clipId: string;
  readonly chunkIndex: number;
}): Promise<Uint8Array> {
  if (
    !CLIP_ID_RE.test(params.clipId) ||
    !Number.isSafeInteger(params.chunkIndex) ||
    params.chunkIndex < 0
  ) {
    throw new AppError(404, 'CLIP_NOT_FOUND', '记录不存在。');
  }
  const row = await params.db
    .prepare(
      `SELECT c.expires_at, k.key_version, k.nonce, k.plain_bytes
       FROM clips c
       INNER JOIN clip_file_chunks k
         ON k.clip_id = c.id AND k.user_id = c.user_id AND k.chunk_index = ?3
       WHERE c.id = ?1 AND c.user_id = ?2 AND c.kind = 'file'`,
    )
    .bind(params.clipId, params.userId, params.chunkIndex)
    .first<{
      expires_at: number;
      key_version: string;
      nonce: unknown;
      plain_bytes: number;
    }>();
  if (!row) {
    throw new AppError(404, 'CLIP_NOT_FOUND', '文件分块不存在。');
  }
  const nonceBytes = toUint8Array(row.nonce);
  const object = await params.bucket.get(
    fileObjectKey(params.userId, params.clipId, params.chunkIndex, nonceBytes),
  );
  if (!object) {
    throw new AppError(500, 'FILE_OBJECT_MISSING', '文件内容缺失，请删除后重新发送。');
  }
  const ciphertext = new Uint8Array(await object.arrayBuffer());
  const plain = await params.keyRing.decryptFileChunk({
    keyVersion: row.key_version,
    nonce: nonceBytes,
    ciphertext,
    userId: params.userId,
    clipId: params.clipId,
    chunkIndex: params.chunkIndex,
    expiresAt: row.expires_at,
  });
  if (plain.byteLength !== row.plain_bytes) {
    throw new AppError(500, 'FILE_OBJECT_MISMATCH', '文件分块大小校验失败。');
  }
  return plain;
}

export async function purgeExpiredFileUploads(params: {
  readonly db: D1Database;
  readonly bucket: R2Bucket | undefined;
  readonly nowMs: number;
}): Promise<number> {
  if (!params.bucket) return 0;
  const expired = await params.db
    .prepare(
      `SELECT id, user_id, clip_id FROM file_uploads
       WHERE status = 'pending' AND session_expires_at <= ?1
       LIMIT ?2`,
    )
    .bind(params.nowMs, PURGE_BATCH_SIZE)
    .all<{ id: string; user_id: string; clip_id: string }>();
  let purged = 0;
  for (const row of expired.results) {
    const discarded = await discardPendingUploadAtomic({
      db: params.db,
      bucket: params.bucket,
      uploadId: row.id,
      userId: row.user_id,
      clipId: row.clip_id,
      requireExpired: true,
      nowMs: params.nowMs,
    });
    if (discarded) {
      purged += 1;
    }
  }
  return purged;
}
