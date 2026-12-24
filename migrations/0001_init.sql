-- Clip Bridge v0.2 initial D1 schema (idempotent)
-- Enforces per-user isolation, encrypted blob separation, atomic quotas,
-- per-user rate limits, and idempotency tombstones.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  auth_issuer TEXT NOT NULL,
  auth_subject TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  total_bytes INTEGER NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
  max_items INTEGER NOT NULL DEFAULT 100 CHECK (max_items > 0),
  max_bytes INTEGER NOT NULL DEFAULT 52428800 CHECK (max_bytes > 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (auth_issuer, auth_subject)
);

CREATE TABLE IF NOT EXISTS site_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  total_items INTEGER NOT NULL DEFAULT 0 CHECK (total_items >= 0),
  total_payload_bytes INTEGER NOT NULL DEFAULT 0 CHECK (total_payload_bytes >= 0),
  max_payload_bytes INTEGER NOT NULL DEFAULT 262144000 CHECK (max_payload_bytes > 0),
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO site_stats (id, total_items, total_payload_bytes, max_payload_bytes, updated_at)
VALUES (1, 0, 0, 262144000, 0);

CREATE TABLE IF NOT EXISTS clips (
  sort_id INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'image')),
  device_alias TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_bytes INTEGER NOT NULL CHECK (payload_bytes > 0),
  text_char_count INTEGER,
  mime_type TEXT NOT NULL,
  image_width INTEGER,
  image_height INTEGER,
  image_bytes INTEGER,
  thumb_mime_type TEXT,
  thumb_width INTEGER,
  thumb_height INTEGER,
  thumb_bytes INTEGER,
  ttl_seconds INTEGER NOT NULL CHECK (ttl_seconds IN (600, 3600, 86400, 604800)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_clips_user_order
  ON clips (user_id, sort_id DESC);

CREATE INDEX IF NOT EXISTS idx_clips_user_kind_order
  ON clips (user_id, kind, sort_id DESC);

CREATE INDEX IF NOT EXISTS idx_clips_expires
  ON clips (expires_at);

CREATE INDEX IF NOT EXISTS idx_clips_user_expires
  ON clips (user_id, expires_at);

CREATE TABLE IF NOT EXISTS clip_blobs (
  clip_id TEXT NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  blob_kind TEXT NOT NULL CHECK (blob_kind IN ('text', 'thumb', 'image')),
  key_version TEXT NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  PRIMARY KEY (clip_id, blob_kind)
);

CREATE INDEX IF NOT EXISTS idx_clip_blobs_user_clip
  ON clip_blobs (user_id, clip_id);

CREATE TABLE IF NOT EXISTS idempotency_tombstones (
  user_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  clip_id TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_tombstones_expires
  ON idempotency_tombstones (expires_at);

CREATE TABLE IF NOT EXISTS rate_limits (
  user_id TEXT NOT NULL,
  bucket_type TEXT NOT NULL CHECK (bucket_type IN ('minute', 'day')),
  bucket_key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  limit_value INTEGER NOT NULL CHECK (limit_value > 0),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, bucket_type, bucket_key)
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_expires
  ON rate_limits (expires_at);

-- Atomic trigger: enforce user count and byte quotas
CREATE TRIGGER IF NOT EXISTS trg_users_quota_check
BEFORE UPDATE ON users
WHEN NEW.item_count > OLD.item_count OR NEW.total_bytes > OLD.total_bytes
BEGIN
  SELECT CASE
    WHEN NEW.item_count > NEW.max_items
    THEN RAISE(ABORT, 'ERR_USER_QUOTA_COUNT')
    WHEN NEW.total_bytes > NEW.max_bytes
    THEN RAISE(ABORT, 'ERR_USER_QUOTA_BYTES')
  END;
END;

-- Atomic trigger: enforce site-wide payload quota
CREATE TRIGGER IF NOT EXISTS trg_site_stats_quota_check
BEFORE UPDATE ON site_stats
WHEN NEW.total_payload_bytes > OLD.total_payload_bytes
BEGIN
  SELECT CASE
    WHEN NEW.total_payload_bytes > NEW.max_payload_bytes
    THEN RAISE(ABORT, 'ERR_SITE_QUOTA_BYTES')
  END;
END;

-- Atomic triggers: enforce per-user minute and day rate limits
CREATE TRIGGER IF NOT EXISTS trg_rate_limits_insert_check
BEFORE INSERT ON rate_limits
BEGIN
  SELECT CASE
    WHEN NEW.bucket_type = 'minute' AND NEW.count > NEW.limit_value
    THEN RAISE(ABORT, 'ERR_RATE_LIMIT_MINUTE')
    WHEN NEW.bucket_type = 'day' AND NEW.count > NEW.limit_value
    THEN RAISE(ABORT, 'ERR_RATE_LIMIT_DAY')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_rate_limits_update_check
BEFORE UPDATE ON rate_limits
BEGIN
  SELECT CASE
    WHEN NEW.bucket_type = 'minute' AND NEW.count > NEW.limit_value
    THEN RAISE(ABORT, 'ERR_RATE_LIMIT_MINUTE')
    WHEN NEW.bucket_type = 'day' AND NEW.count > NEW.limit_value
    THEN RAISE(ABORT, 'ERR_RATE_LIMIT_DAY')
  END;
END;

-- Atomic trigger: prevent delayed retries from resurrecting a deleted clip
CREATE TRIGGER IF NOT EXISTS trg_clips_no_resurrect_tombstone
BEFORE INSERT ON clips
BEGIN
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM idempotency_tombstones
      WHERE user_id = NEW.user_id
        AND idempotency_key = NEW.idempotency_key
        AND expires_at > NEW.created_at
    )
    THEN RAISE(ABORT, 'ERR_IDEMPOTENCY_DELETED')
  END;
END;
