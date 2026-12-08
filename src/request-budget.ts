export const DAILY_REQUEST_LIMIT = 2000;
// Bounded generation window (780s) + delivery + D1/scheduling margin.
export const AI_JOB_LEASE_MS = 870_000;

const VIETNAM_DATE_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Ho_Chi_Minh",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function vietnamDate(now = new Date()): string {
  return VIETNAM_DATE_FORMAT.format(now);
}

export interface JobRow {
  status: string;
  content: string | null;
  lease_until: number;
  created_at: number;
  session_key: string | null;
  conversation_epoch: number | null;
  outcome: string | null;
  sent_chunks: number;
  stream_state: string;
}

export interface JobChunkRow {
  seq: number;
  content: string;
  safety_checked: number;
  status: string;
  discord_message_id: string | null;
}

export class RequestBudget {
  constructor(readonly db: D1Database) {}

  async admit(
    key: string,
    guildId: string,
    exempt = false,
    now = new Date(),
    conversation?: { sessionKey: string; epoch: number | null },
    dailyLimit = DAILY_REQUEST_LIMIT,
  ): Promise<"accepted" | "duplicate" | "limited" | "busy"> {
    const day = vietnamDate(now);
    const effectiveLimit = Math.max(1, Math.min(DAILY_REQUEST_LIMIT, Math.trunc(dailyLimit)));
    const results = await this.db.batch([
      this.db.prepare("INSERT OR IGNORE INTO daily_ai_requests(guild_id, day) VALUES (?, ?)").bind(guildId, day),
      this.db.prepare(`INSERT OR IGNORE INTO ai_jobs(request_key, guild_id, day, exempt, created_at, session_key, conversation_epoch)
        SELECT ?, guild_id, day, ?, ?, ?, ? FROM daily_ai_requests
        WHERE guild_id = ? AND day = ? AND (request_count < ? OR ? = 1)
          AND (? IS NULL OR (SELECT COUNT(*) FROM ai_jobs WHERE session_key = ? AND status != 'completed') < 3)`)
        .bind(key, exempt ? 1 : 0, now.getTime(), conversation?.sessionKey ?? null, conversation?.epoch ?? null, guildId, day, effectiveLimit, exempt ? 1 : 0, conversation?.sessionKey ?? null, conversation?.sessionKey ?? null),
    ]);
    if (results[1].meta.changes === 1) return "accepted";
    if (await this.get(key)) return "duplicate";
    if (conversation) {
      const pending = await this.db.prepare("SELECT COUNT(*) AS count FROM ai_jobs WHERE session_key = ? AND status != 'completed'")
        .bind(conversation.sessionKey).first<{ count: number }>();
      if ((pending?.count ?? 0) >= 3) return "busy";
    }
    return "limited";
  }

  async usage(guildId: string, now = new Date()): Promise<number> {
    const row = await this.db.prepare("SELECT request_count FROM daily_ai_requests WHERE guild_id = ? AND day = ?")
      .bind(guildId, vietnamDate(now)).first<{ request_count: number }>();
    return row?.request_count ?? 0;
  }

  get(key: string): Promise<JobRow | null> {
    return this.db.prepare(
      "SELECT status, content, lease_until, created_at, session_key, conversation_epoch, outcome, sent_chunks, stream_state FROM ai_jobs WHERE request_key = ?",
    ).bind(key).first<JobRow>();
  }

  async claim(key: string, phase: "generating" | "delivering", now = Date.now()): Promise<boolean> {
    const previous = phase === "generating" ? "queued" : "generated";
    const result = await this.db.prepare(`UPDATE ai_jobs SET status = ?, lease_until = ?
      WHERE request_key = ? AND (status = ? OR (status = ? AND lease_until < ?))`)
      .bind(phase, now + AI_JOB_LEASE_MS, key, previous, phase, now).run();
    return result.meta.changes === 1;
  }

  async renewLease(key: string, phase: "generating" | "delivering", now = Date.now()): Promise<void> {
    await this.db.prepare("UPDATE ai_jobs SET lease_until = ? WHERE request_key = ? AND status = ?")
      .bind(now + AI_JOB_LEASE_MS, key, phase).run();
  }

  async generated(key: string, content: string | null, outcome = "answered", streamState = "idle"): Promise<void> {
    await this.db.prepare("UPDATE ai_jobs SET status = 'generated', content = ?, outcome = ?, stream_state = ?, lease_until = 0 WHERE request_key = ?")
      .bind(content, outcome, streamState, key).run();
  }

  async setStreamState(key: string, streamState: string, outcome?: string, now = Date.now()): Promise<void> {
    if (outcome !== undefined) {
      await this.db.prepare("UPDATE ai_jobs SET stream_state = ?, outcome = ?, lease_until = ? WHERE request_key = ?")
        .bind(streamState, outcome, now + AI_JOB_LEASE_MS, key).run();
    } else {
      await this.db.prepare("UPDATE ai_jobs SET stream_state = ?, lease_until = ? WHERE request_key = ?")
        .bind(streamState, now + AI_JOB_LEASE_MS, key).run();
    }
  }

  async recordChunk(key: string, seq: number, content: string, safetyChecked = true, now = Date.now(), markStreaming = false): Promise<boolean> {
    if (markStreaming) {
      const results = await this.db.batch([
        this.db.prepare(
          `INSERT OR IGNORE INTO ai_job_chunks(request_key, seq, content, safety_checked, status, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?)`,
        ).bind(key, seq, content, safetyChecked ? 1 : 0, now),
        this.db.prepare(
          "UPDATE ai_jobs SET stream_state = 'streaming', outcome = 'answered', lease_until = ? WHERE request_key = ?",
        ).bind(now + AI_JOB_LEASE_MS, key),
      ]);
      return results[0].meta.changes === 1;
    }
    const result = await this.db.prepare(
      `INSERT OR IGNORE INTO ai_job_chunks(request_key, seq, content, safety_checked, status, created_at)
       VALUES (?, ?, ?, ?, 'pending', ?)`,
    ).bind(key, seq, content, safetyChecked ? 1 : 0, now).run();
    return result.meta.changes === 1;
  }

  async markChunkSent(
    key: string,
    seq: number,
    discordMessageId?: string,
    now = Date.now(),
    sessionKey?: string,
    topicMark?: { platform: "discord" | "telegram"; channelId: string; topicId: string; rootMessageId: string },
  ): Promise<void> {
    const statements = [
      this.db.prepare(
        "UPDATE ai_job_chunks SET status = 'sent', discord_message_id = ?, sent_at = ? WHERE request_key = ? AND seq = ?",
      ).bind(discordMessageId ?? null, now, key, seq),
      this.db.prepare(
        "UPDATE ai_jobs SET sent_chunks = CASE WHEN sent_chunks < ? THEN ? ELSE sent_chunks END, lease_until = ? WHERE request_key = ?",
      ).bind(seq + 1, seq + 1, now + AI_JOB_LEASE_MS, key),
    ];
    if (sessionKey) {
      statements.push(
        this.db.prepare("UPDATE ai_conversation_locks SET lease_until = ? WHERE session_key = ? AND request_key = ?")
          .bind(now + AI_JOB_LEASE_MS, sessionKey, key),
      );
    }
    if (topicMark && discordMessageId) {
      statements.push(
        this.db.prepare(
          `INSERT OR IGNORE INTO ai_message_topics(platform, channel_id, message_id, topic_id, root_message_id, speaker_id, created_at)
           VALUES (?, ?, ?, ?, ?, 'bot', ?)`,
        ).bind(topicMark.platform, topicMark.channelId, discordMessageId, topicMark.topicId, topicMark.rootMessageId, now),
      );
    }
    await this.db.batch(statements);
  }

  async pendingChunks(key: string): Promise<JobChunkRow[]> {
    const rows = await this.db.prepare(
      `SELECT seq, content, safety_checked, status, discord_message_id
       FROM ai_job_chunks
       WHERE request_key = ? AND status = 'pending' AND safety_checked = 1
       ORDER BY seq ASC`,
    ).bind(key).all<JobChunkRow>();
    return rows.results;
  }

  async allChunks(key: string): Promise<JobChunkRow[]> {
    const rows = await this.db.prepare(
      `SELECT seq, content, safety_checked, status, discord_message_id
       FROM ai_job_chunks
       WHERE request_key = ?
       ORDER BY seq ASC`,
    ).bind(key).all<JobChunkRow>();
    return rows.results;
  }

  async nextChunkSeq(key: string): Promise<number> {
    const row = await this.db.prepare(
      "SELECT COALESCE(MAX(seq) + 1, 0) AS next_seq FROM ai_job_chunks WHERE request_key = ?",
    ).bind(key).first<{ next_seq: number }>();
    return row?.next_seq ?? 0;
  }

  async clearPendingChunks(key: string): Promise<void> {
    await this.db.prepare(
      "UPDATE ai_job_chunks SET status = 'aborted', content = '' WHERE request_key = ? AND status = 'pending'",
    ).bind(key).run();
  }

  async abandon(key: string): Promise<void> {
    await this.db.batch([
      this.db.prepare("UPDATE ai_job_chunks SET status = CASE WHEN status = 'pending' THEN 'aborted' ELSE status END, content = '' WHERE request_key = ?").bind(key),
      this.db.prepare("UPDATE ai_jobs SET status = 'completed', outcome = 'delivery_exhausted', content = NULL, lease_until = 0, finished_at = ? WHERE request_key = ?")
        .bind(Date.now(), key),
    ]);
  }

  async delivery(key: string, completed: boolean, outcome?: string, streamState?: string): Promise<void> {
    if (outcome !== undefined || streamState !== undefined) {
      await this.db.prepare(
        `UPDATE ai_jobs
         SET status = ?, lease_until = 0, finished_at = ?,
             outcome = COALESCE(?, outcome),
             stream_state = COALESCE(?, stream_state)
         WHERE request_key = ?`,
      ).bind(completed ? "completed" : "generated", completed ? Date.now() : null, outcome ?? null, streamState ?? null, key).run();
      return;
    }
    await this.db.prepare("UPDATE ai_jobs SET status = ?, lease_until = 0, finished_at = ? WHERE request_key = ?")
      .bind(completed ? "completed" : "generated", completed ? Date.now() : null, key).run();
  }
}
