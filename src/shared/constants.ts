export const ALLOWED_TTL_SECONDS = [600, 3600, 86400, 604800] as const;
export type AllowedTtlSeconds = (typeof ALLOWED_TTL_SECONDS)[number];

export const DEFAULT_TTL_SECONDS: AllowedTtlSeconds = 86400;
export const MAX_TTL_SECONDS: AllowedTtlSeconds = 604800;

export const SESSION_POLICY = {
  IDLE_TTL_MS: 7 * 24 * 60 * 60 * 1000, // 7 days sliding idle window
  ABSOLUTE_MAX_MS: 30 * 24 * 60 * 60 * 1000, // 30 days hard cap
  RENEW_WRITE_THROTTLE_MS: 5 * 60 * 1000, // Update D1 session at most once per 5 min on active use
  LOGIN_WINDOW_MS: 15 * 60 * 1000, // 15-minute login failure window
  LOGIN_EMAIL_MAX_FAILS: 5,
  LOGIN_IP_MAX_FAILS: 20,
  PASSWORD_MIN_LENGTH: 12,
  PASSWORD_MAX_LENGTH: 128,
  PBKDF2_ITERATIONS: 50_000, // Balanced for Cloudflare Workers Free 10 ms CPU limit (including 2x PBKDF2 on change-password)
} as const;

export const LIMITS = {
  TEXT_MAX_BYTES: 64 * 1024, // 64 KiB UTF-8
  IMAGE_INPUT_MAX_BYTES: 10 * 1024 * 1024, // 10 MiB client input
  IMAGE_MAX_PIXELS: 16_000_000, // 16 MP
  IMAGE_MAX_LONG_EDGE: 2560, // px
  IMAGE_PROCESSED_MAX_BYTES: 1024 * 1024, // 1 MiB
  THUMB_MAX_BYTES: 32 * 1024, // 32 KiB
  THUMB_MAX_EDGE: 320, // px
  USER_MAX_ITEMS: 100,
  USER_MAX_BYTES: 50 * 1024 * 1024, // 50 MiB
  USER_QUOTA_ITEMS_HARD_CAP: 1000,
  USER_QUOTA_BYTES_HARD_CAP: 250 * 1024 * 1024, // 250 MiB
  SITE_MAX_PAYLOAD_BYTES: 250 * 1024 * 1024, // 250 MiB
  SITE_DB_WARN_BYTES: 350_000_000, // 350 MB
  SITE_DB_STOP_BYTES: 400_000_000, // 400 MB
  RATE_LIMIT_PER_MINUTE: 10,
  RATE_LIMIT_PER_DAY: 200,
  DEVICE_ALIAS_MAX_CHARS: 40,
  IDEMPOTENCY_KEY_MAX_CHARS: 128,
  TOMBSTONE_TTL_MS: 30 * 60 * 1000, // 30 minutes
  DEFAULT_PAGE_SIZE: 20,
  MAX_PAGE_SIZE: 50,
  TEXT_PREVIEW_MAX_CHARS: 200,
  TEXT_INLINE_MAX_BYTES: 8 * 1024, // Include full text inline in list summaries up to 8 KiB
  CLEANUP_BATCH_SIZE: 40,
  // 1 MiB matches the already-shipped image encryption budget on Workers Free (10 ms CPU).
  // A 50 MiB file is therefore 50 requests, not one invocation.
  FILE_MAX_BYTES: 50 * 1024 * 1024,
  FILE_CHUNK_BYTES: 1024 * 1024,
  FILE_NAME_MAX_CHARS: 180,
  FILE_UPLOAD_SESSION_MS: 2 * 60 * 60 * 1000,
  FILE_MAX_PENDING_UPLOADS: 3,
} as const;

export const POLLING = {
  ACTIVE_MS: 15_000,
  IDLE_MS: 60_000,
  IDLE_THRESHOLD_MS: 120_000,
  WARN_ACTIVE_MS: 45_000,
  WARN_IDLE_MS: 120_000,
  BUDGET_WARN_RATIO: 0.7,
  BUDGET_STOP_RATIO: 0.9,
} as const;

export const SUPPORTED_IMAGE_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

export type SupportedImageMime = (typeof SUPPORTED_IMAGE_MIMES)[number];

export function isAllowedTtl(value: number): value is AllowedTtlSeconds {
  return (ALLOWED_TTL_SECONDS as readonly number[]).includes(value);
}

export function isSupportedImageMime(value: string): value is SupportedImageMime {
  return (SUPPORTED_IMAGE_MIMES as readonly string[]).includes(value);
}

export function fileChunkCount(
  totalBytes: number,
  chunkSize: number = LIMITS.FILE_CHUNK_BYTES,
): number {
  if (!Number.isInteger(totalBytes) || totalBytes < 1) return 0;
  if (!Number.isInteger(chunkSize) || chunkSize < 1) return 0;
  return Math.ceil(totalBytes / chunkSize);
}

export function fileChunkPlainBytes(
  totalBytes: number,
  chunkIndex: number,
  chunkSize: number = LIMITS.FILE_CHUNK_BYTES,
): number {
  const count = fileChunkCount(totalBytes, chunkSize);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= count) return 0;
  if (chunkIndex < count - 1) return chunkSize;
  const remainder = totalBytes % chunkSize;
  return remainder === 0 ? chunkSize : remainder;
}
