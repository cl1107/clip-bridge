-- Clip Bridge file transfer.
-- Allows clips.kind = 'file' and stores encrypted chunk metadata.
-- Ciphertext lives in R2, not D1. Rebuilds clips/clip_blobs statement-by-statement
-- so foreign keys can stay enabled (D1 ignores PRAGMA foreign_keys=OFF).

CREATE TABLE clip_blobs_v3 (
  clip_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  blob_kind TEXT NOT NULL CHECK (blob_kind IN ('text', 'thumb', 'image')),
  key_version TEXT NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  PRIMARY KEY (clip_id, blob_kind)
);

INSERT INTO clip_blobs_v3 (clip_id, user_id, blob_kind, key_version, nonce, ciphertext)
SELECT clip_id, user_id, blob_kind, key_version, nonce, ciphertext FROM clip_blobs;

DROP TABLE clip_blobs;

CREATE TABLE clips_v3 (
  sort_id INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'image', 'file')),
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
  file_name TEXT,
  chunk_count INTEGER,
  chunk_size INTEGER,
  ttl_seconds INTEGER NOT NULL CHECK (ttl_seconds IN (600, 3600, 86400, 604800)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  UNIQUE (user_id, idempotency_key)
);

INSERT INTO clips_v3 (
  sort_id, id, user_id, kind, device_alias, idempotency_key,
  payload_bytes, text_char_count, mime_type,
  image_width, image_height, image_bytes,
  thumb_mime_type, thumb_width, thumb_height, thumb_bytes,
  ttl_seconds, created_at, expires_at
)
SELECT
  sort_id, id, user_id, kind, device_alias, idempotency_key,
  payload_bytes, text_char_count, mime_type,
  image_width, image_height, image_bytes,
  thumb_mime_type, thumb_width, thumb_height, thumb_bytes,
  ttl_seconds, created_at, expires_at
FROM clips;

DROP TABLE clips;

ALTER TABLE clips_v3 RENAME TO clips;

CREATE INDEX idx_clips_user_order ON clips (user_id, sort_id DESC);
CREATE INDEX idx_clips_user_kind_order ON clips (user_id, kind, sort_id DESC);
CREATE INDEX idx_clips_expires ON clips (expires_at);
CREATE INDEX idx_clips_user_expires ON clips (user_id, expires_at);

CREATE TRIGGER trg_clips_no_resurrect_tombstone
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

CREATE TRIGGER trg_clips_file_requires_pending_upload
BEFORE INSERT ON clips
WHEN NEW.kind = 'file'
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM file_uploads
      WHERE clip_id = NEW.id
        AND user_id = NEW.user_id
        AND status = 'pending'
    )
    THEN RAISE(ABORT, 'ERR_FILE_UPLOAD_NOT_PENDING')
    WHEN NEW.chunk_count IS NULL OR NEW.chunk_count < 1 OR (
      SELECT COUNT(*) FROM clip_file_chunks
      WHERE clip_id = NEW.id AND user_id = NEW.user_id
    ) != NEW.chunk_count
    THEN RAISE(ABORT, 'ERR_FILE_CHUNKS_INCOMPLETE')
  END;
END;

CREATE TABLE clip_blobs (
  clip_id TEXT NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  blob_kind TEXT NOT NULL CHECK (blob_kind IN ('text', 'thumb', 'image')),
  key_version TEXT NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  PRIMARY KEY (clip_id, blob_kind)
);

INSERT INTO clip_blobs (clip_id, user_id, blob_kind, key_version, nonce, ciphertext)
SELECT clip_id, user_id, blob_kind, key_version, nonce, ciphertext FROM clip_blobs_v3;

DROP TABLE clip_blobs_v3;

CREATE INDEX idx_clip_blobs_user_clip ON clip_blobs (user_id, clip_id);

CREATE TABLE file_uploads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  clip_id TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  total_bytes INTEGER NOT NULL CHECK (total_bytes > 0),
  chunk_size INTEGER NOT NULL CHECK (chunk_size > 0),
  chunk_count INTEGER NOT NULL CHECK (chunk_count > 0),
  device_alias TEXT NOT NULL,
  ttl_seconds INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  session_expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'complete')),
  UNIQUE (user_id, idempotency_key)
);

CREATE INDEX idx_file_uploads_user_status
  ON file_uploads (user_id, status, session_expires_at);

CREATE TABLE clip_file_chunks (
  clip_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  key_version TEXT NOT NULL,
  nonce BLOB NOT NULL,
  plain_bytes INTEGER NOT NULL CHECK (plain_bytes > 0),
  PRIMARY KEY (clip_id, chunk_index)
);

CREATE INDEX idx_clip_file_chunks_user
  ON clip_file_chunks (user_id, clip_id);
