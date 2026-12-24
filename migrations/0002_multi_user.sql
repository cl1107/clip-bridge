-- Clip Bridge multi-user upgrade migration (incremental on top of 0001_init.sql)
-- Preserves all existing users, user IDs, encrypted clips, clip_blobs, and site_stats.

ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'super_admin'));
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled'));
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1));
ALTER TABLE users ADD COLUMN password_updated_at INTEGER;
ALTER TABLE users ADD COLUMN last_login_at INTEGER;
ALTER TABLE users ADD COLUMN default_ttl_seconds INTEGER NOT NULL DEFAULT 86400 CHECK (default_ttl_seconds IN (600, 3600, 86400, 604800));
ALTER TABLE users ADD COLUMN max_ttl_seconds INTEGER NOT NULL DEFAULT 604800 CHECK (max_ttl_seconds IN (600, 3600, 86400, 604800));

CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  idle_expires_at INTEGER NOT NULL,
  absolute_expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoke_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user
  ON user_sessions (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_sessions_idle_expires
  ON user_sessions (idle_expires_at);

CREATE INDEX IF NOT EXISTS idx_user_sessions_abs_expires
  ON user_sessions (absolute_expires_at);

CREATE TABLE IF NOT EXISTS login_rate_limits (
  scope TEXT NOT NULL CHECK (scope IN ('email', 'ip')),
  key_hash TEXT NOT NULL,
  fail_count INTEGER NOT NULL DEFAULT 0 CHECK (fail_count >= 0),
  window_start INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (scope, key_hash)
);

CREATE INDEX IF NOT EXISTS idx_login_rate_limits_expires
  ON login_rate_limits (expires_at);
