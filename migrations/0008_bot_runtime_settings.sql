-- Native, deterministic configuration. No prompts, credentials or AI output.
CREATE TABLE IF NOT EXISTS bot_ai_settings (
  scope_id TEXT PRIMARY KEY,
  ai_enabled INTEGER NOT NULL DEFAULT 1 CHECK(ai_enabled IN (0,1)),
  memory_enabled INTEGER NOT NULL DEFAULT 0 CHECK(memory_enabled IN (0,1)),
  allowed_channels TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(allowed_channels)),
  version INTEGER NOT NULL DEFAULT 0,
  update_nonce TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS bot_settings_drafts (
  nonce TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  expected_version INTEGER NOT NULL,
  ai_enabled INTEGER NOT NULL CHECK(ai_enabled IN (0,1)),
  memory_enabled INTEGER NOT NULL CHECK(memory_enabled IN (0,1)),
  allowed_channels TEXT NOT NULL CHECK(json_valid(allowed_channels)),
  revision INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS bot_settings_drafts_expiry ON bot_settings_drafts(expires_at);
CREATE TABLE IF NOT EXISTS bot_settings_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(scope_id, version)
);
