-- Explicit, short-lived, one-use native Discord administration confirmations.
CREATE TABLE IF NOT EXISTS bot_admin_actions (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','executing','completed','failed')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_admin_actions_expiry ON bot_admin_actions(expires_at);
CREATE TABLE IF NOT EXISTS bot_guild_audit (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','executing','completed','failed')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_guild_audit_guild ON bot_guild_audit(guild_id, created_at);
