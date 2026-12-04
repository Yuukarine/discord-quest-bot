CREATE TABLE IF NOT EXISTS bot_managers (
  user_id TEXT PRIMARY KEY,
  granted_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('grant_manager','revoke_manager')),
  target_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
