-- Owner-DM grant/revoke confirmations: opaque, actor-bound, expiring and single-use.
CREATE TABLE IF NOT EXISTS bot_panel_confirmations (
  nonce TEXT PRIMARY KEY CHECK(length(nonce) = 32),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('grant', 'revoke')),
  target_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS bot_panel_confirmations_expiry ON bot_panel_confirmations(expires_at);
