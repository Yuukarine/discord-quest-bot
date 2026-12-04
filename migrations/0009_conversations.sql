-- Opt-in conversation data, not operational logs. No cross-user/channel context.
CREATE TABLE ai_conversations (
  session_key TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  epoch INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE TABLE ai_conversation_turns (
  request_key TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  answer TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX ai_conversation_turns_session ON ai_conversation_turns(session_key, epoch, created_at);
CREATE INDEX ai_conversation_turns_expiry ON ai_conversation_turns(expires_at);
CREATE TABLE ai_conversation_locks (
  session_key TEXT PRIMARY KEY,
  request_key TEXT NOT NULL,
  lease_until INTEGER NOT NULL
);
CREATE TABLE ai_conversation_buttons (
  nonce TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('button','modal')),
  session_key TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX ai_conversation_buttons_expiry ON ai_conversation_buttons(expires_at);
ALTER TABLE ai_jobs ADD COLUMN session_key TEXT;
ALTER TABLE ai_jobs ADD COLUMN conversation_epoch INTEGER;
ALTER TABLE ai_jobs ADD COLUMN outcome TEXT;
ALTER TABLE ai_jobs ADD COLUMN finished_at INTEGER;
CREATE INDEX ai_jobs_session ON ai_jobs(session_key, status);
