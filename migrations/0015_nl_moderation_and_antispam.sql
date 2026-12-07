-- Migration 0015: Natural Language Moderation (Hybrid Tool Calling) & Per-Scope Anti-Spam

ALTER TABLE bot_ai_settings ADD COLUMN nl_moderation_enabled INTEGER NOT NULL DEFAULT 0 CHECK(nl_moderation_enabled IN (0, 1));
ALTER TABLE bot_ai_settings ADD COLUMN antispam_enabled INTEGER NOT NULL DEFAULT 0 CHECK(antispam_enabled IN (0, 1));

ALTER TABLE bot_settings_drafts ADD COLUMN nl_moderation_enabled INTEGER NOT NULL DEFAULT 0 CHECK(nl_moderation_enabled IN (0, 1));
ALTER TABLE bot_settings_drafts ADD COLUMN antispam_enabled INTEGER NOT NULL DEFAULT 0 CHECK(antispam_enabled IN (0, 1));

CREATE TABLE IF NOT EXISTS bot_nl_mod_confirmations (
  nonce TEXT PRIMARY KEY CHECK(length(nonce) = 32),
  platform TEXT NOT NULL CHECK(platform IN ('discord', 'telegram')),
  scope_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  thread_id TEXT,
  actor_id TEXT NOT NULL,
  actions_json TEXT NOT NULL CHECK(json_valid(actions_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'executing', 'completed', 'failed', 'cancelled')),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nl_mod_conf_expiry ON bot_nl_mod_confirmations(expires_at);

CREATE TABLE IF NOT EXISTS bot_moderation_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL CHECK(platform IN ('discord', 'telegram')),
  scope_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'completed', 'denied', 'failed', 'cancelled')),
  reason_code TEXT NOT NULL DEFAULT '',
  confirmation_nonce TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mod_audit_scope_time ON bot_moderation_audit(scope_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mod_audit_created ON bot_moderation_audit(created_at DESC);

CREATE TABLE IF NOT EXISTS bot_antispam_counters (
  scope_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  msg_count INTEGER NOT NULL DEFAULT 1,
  warned_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_antispam_window ON bot_antispam_counters(window_start);
