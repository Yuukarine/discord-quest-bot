-- Raise daily per-group AI request quota from 1,000 to 2,000 cleanly under
-- Cloudflare D1 foreign_keys=ON without data loss or trigger double-counting,
-- and add composite index for dashboard/history queries.
DROP TRIGGER IF EXISTS count_admitted_ai_request;
CREATE TABLE _bak_ai_job_chunks AS SELECT * FROM ai_job_chunks;
CREATE TABLE _bak_ai_jobs AS SELECT * FROM ai_jobs;
CREATE TABLE daily_ai_requests_next (
  guild_id TEXT NOT NULL,
  day TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count BETWEEN 0 AND 2000),
  PRIMARY KEY(guild_id, day)
);
INSERT INTO daily_ai_requests_next(guild_id, day, request_count)
SELECT guild_id, day, request_count FROM daily_ai_requests;
DELETE FROM ai_job_chunks;
DELETE FROM ai_jobs;
DROP TABLE daily_ai_requests;
ALTER TABLE daily_ai_requests_next RENAME TO daily_ai_requests;
INSERT INTO ai_jobs SELECT * FROM _bak_ai_jobs;
INSERT INTO ai_job_chunks SELECT * FROM _bak_ai_job_chunks;
DROP TABLE _bak_ai_job_chunks;
DROP TABLE _bak_ai_jobs;
CREATE TRIGGER IF NOT EXISTS count_admitted_ai_request AFTER INSERT ON ai_jobs
WHEN NEW.exempt = 0
BEGIN
  UPDATE daily_ai_requests SET request_count = request_count + 1 WHERE guild_id = NEW.guild_id AND day = NEW.day;
END;
CREATE INDEX IF NOT EXISTS ai_jobs_guild_created ON ai_jobs(guild_id, created_at);
