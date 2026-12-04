ALTER TABLE discord_gateway_messages
  ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'
  CHECK (status IN ('processing', 'completed'));
