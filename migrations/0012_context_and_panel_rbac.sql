-- Phase 1 Multi-User Context Synchronization (Reply-Chain Graph + Thread/Topic + Speaker-Tag)
-- and Granular Manager RBAC + Extended 7-Tab Control Panel schema.

CREATE TABLE IF NOT EXISTS ai_message_topics (
  platform TEXT NOT NULL CHECK(platform IN ('discord', 'telegram')),
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  root_message_id TEXT NOT NULL,
  speaker_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(platform, channel_id, message_id)
);
CREATE INDEX IF NOT EXISTS ai_message_topics_created ON ai_message_topics(created_at);
CREATE INDEX IF NOT EXISTS ai_message_topics_topic ON ai_message_topics(topic_id);

ALTER TABLE ai_conversation_turns ADD COLUMN speaker_id TEXT;
ALTER TABLE ai_conversation_turns ADD COLUMN speaker_label TEXT;

-- Granular per-manager capabilities & scope restrictions (owner-configured in DM panel).
-- Stored in a companion table so bot_managers keeps its original 3-column schema.
-- Managers without a profile row default to 'moderator' preset with '*' scope.
CREATE TABLE IF NOT EXISTS bot_manager_profiles (
  user_id TEXT PRIMARY KEY REFERENCES bot_managers(user_id) ON DELETE CASCADE,
  preset TEXT NOT NULL DEFAULT 'moderator' CHECK(preset IN ('observer', 'operator', 'moderator', 'custom')),
  capabilities TEXT NOT NULL CHECK(json_valid(capabilities)),
  allowed_scopes TEXT NOT NULL DEFAULT '*',
  updated_at INTEGER NOT NULL DEFAULT 0
);

-- Extended guild/group AI feature switches, shared context mode, quota override, and block switch.
ALTER TABLE bot_ai_settings ADD COLUMN shared_context_mode TEXT NOT NULL DEFAULT 'off' CHECK(shared_context_mode IN ('off', 'reply_and_thread'));
ALTER TABLE bot_ai_settings ADD COLUMN vision_enabled INTEGER NOT NULL DEFAULT 1 CHECK(vision_enabled IN (0, 1));
ALTER TABLE bot_ai_settings ADD COLUMN code_file_enabled INTEGER NOT NULL DEFAULT 1 CHECK(code_file_enabled IN (0, 1));
ALTER TABLE bot_ai_settings ADD COLUMN daily_quota_override INTEGER CHECK(daily_quota_override IS NULL OR (daily_quota_override BETWEEN 1 AND 2000));
ALTER TABLE bot_ai_settings ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN (0, 1));

ALTER TABLE bot_settings_drafts ADD COLUMN shared_context_mode TEXT NOT NULL DEFAULT 'off';
ALTER TABLE bot_settings_drafts ADD COLUMN vision_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE bot_settings_drafts ADD COLUMN code_file_enabled INTEGER NOT NULL DEFAULT 1;

-- Global owner policy & manager capability ceiling.
CREATE TABLE IF NOT EXISTS bot_global_policy (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Extended single-use, actor-bound confirmations (120s TTL) for panel mutations.
CREATE TABLE IF NOT EXISTS bot_panel_actions (
  nonce TEXT PRIMARY KEY CHECK(length(nonce) = 32),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS bot_panel_actions_expiry ON bot_panel_actions(expires_at);

-- Metadata-only audit log for extended panel mutations (never stores prompts/outputs/secrets).
CREATE TABLE IF NOT EXISTS bot_panel_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_panel_audit_created ON bot_panel_audit(created_at);
