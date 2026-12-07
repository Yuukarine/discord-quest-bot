-- Durable per-chunk delivery ledger for incremental SSE streaming.
-- Each safety-checked chunk is persisted with a monotonic sequence number before Discord delivery.
CREATE TABLE IF NOT EXISTS ai_job_chunks (
  request_key TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  content TEXT NOT NULL,
  safety_checked INTEGER NOT NULL DEFAULT 0 CHECK (safety_checked IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'aborted')),
  discord_message_id TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  PRIMARY KEY (request_key, seq),
  FOREIGN KEY (request_key) REFERENCES ai_jobs(request_key) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ai_job_chunks_status ON ai_job_chunks(request_key, status, seq);
ALTER TABLE ai_jobs ADD COLUMN sent_chunks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_jobs ADD COLUMN stream_state TEXT NOT NULL DEFAULT 'idle';
