CREATE TABLE IF NOT EXISTS discord_gateway_messages (
  message_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discord_gateway_messages_created_at
  ON discord_gateway_messages(created_at);
