export const ALLOWED_TTL_SECONDS = [600, 3600, 86400, 604800] as const;
export type AllowedTtlSeconds = (typeof ALLOWED_TTL_SECONDS)[number];

export const DEFAULT_TTL_SECONDS: AllowedTtlSeconds = 86400;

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
  CLEANUP_BATCH_SIZE: 40,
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
