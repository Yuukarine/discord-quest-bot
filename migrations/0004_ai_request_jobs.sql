-- Quota is per guild, per Vietnam calendar day. Privileged jobs do not increment it.
CREATE TABLE IF NOT EXISTS daily_ai_requests (
  guild_id TEXT NOT NULL,
  day TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count BETWEEN 0 AND 1000),
  PRIMARY KEY(guild_id, day)
);
CREATE TABLE IF NOT EXISTS ai_jobs (
  request_key TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  day TEXT NOT NULL,
  exempt INTEGER NOT NULL DEFAULT 0 CHECK (exempt IN (0,1)),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','generating','generated','delivering','completed')),
  content TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(guild_id, day) REFERENCES daily_ai_requests(guild_id, day)
);
CREATE TRIGGER IF NOT EXISTS count_admitted_ai_request AFTER INSERT ON ai_jobs
WHEN NEW.exempt = 0
BEGIN
  UPDATE daily_ai_requests SET request_count = request_count + 1 WHERE guild_id = NEW.guild_id AND day = NEW.day;
END;
CREATE INDEX IF NOT EXISTS ai_jobs_created_at ON ai_jobs(created_at);
