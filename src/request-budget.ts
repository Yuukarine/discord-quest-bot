export const DAILY_REQUEST_LIMIT = 1000;
export function vietnamDate(now = new Date()): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const v = Object.fromEntries(p.map(x => [x.type, x.value]));
  return `${v.year}-${v.month}-${v.day}`;
}
export interface JobRow { status: string; content: string | null; lease_until: number; session_key: string | null; conversation_epoch: number | null; outcome: string | null }
export class RequestBudget {
  constructor(readonly db: D1Database) {}
  async admit(key: string, guildId: string, exempt = false, now = new Date(), conversation?: { sessionKey: string; epoch: number | null }): Promise<"accepted" | "duplicate" | "limited" | "busy"> {
    const day = vietnamDate(now);
    const results = await this.db.batch([
      this.db.prepare("INSERT OR IGNORE INTO daily_ai_requests(guild_id, day) VALUES (?, ?)").bind(guildId, day),
      this.db.prepare(`INSERT OR IGNORE INTO ai_jobs(request_key, guild_id, day, exempt, created_at, session_key, conversation_epoch)
        SELECT ?, guild_id, day, ?, ?, ?, ? FROM daily_ai_requests
        WHERE guild_id = ? AND day = ? AND (request_count < ? OR ? = 1)
          AND (? IS NULL OR (SELECT COUNT(*) FROM ai_jobs WHERE session_key = ? AND status != 'completed') < 3)`)
        .bind(key, exempt ? 1 : 0, now.getTime(), conversation?.sessionKey ?? null, conversation?.epoch ?? null, guildId, day, DAILY_REQUEST_LIMIT, exempt ? 1 : 0, conversation?.sessionKey ?? null, conversation?.sessionKey ?? null),
    ]);
    if (results[1].meta.changes === 1) return "accepted";
    if (await this.get(key)) return "duplicate";
    if (conversation) {
      const pending = await this.db.prepare("SELECT COUNT(*) AS count FROM ai_jobs WHERE session_key = ? AND status != 'completed'")
        .bind(conversation.sessionKey).first<{count:number}>();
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
    return this.db.prepare("SELECT status, content, lease_until, session_key, conversation_epoch, outcome FROM ai_jobs WHERE request_key = ?").bind(key).first<JobRow>();
  }
  async claim(key: string, phase: "generating" | "delivering", now = Date.now()): Promise<boolean> {
    const previous = phase === "generating" ? "queued" : "generated";
    const result = await this.db.prepare(`UPDATE ai_jobs SET status = ?, lease_until = ?
      WHERE request_key = ? AND (status = ? OR (status = ? AND lease_until < ?))`)
      .bind(phase, now + 240_000, key, previous, phase, now).run();
    return result.meta.changes === 1;
  }
  async generated(key: string, content: string, outcome = "answered"): Promise<void> {
    await this.db.prepare("UPDATE ai_jobs SET status = 'generated', content = ?, outcome = ?, lease_until = 0 WHERE request_key = ?")
      .bind(content, outcome, key).run();
  }
  async abandon(key: string): Promise<void> {
    await this.db.prepare("UPDATE ai_jobs SET status = 'completed', outcome = 'delivery_exhausted', content = NULL, lease_until = 0, finished_at = ? WHERE request_key = ?")
      .bind(Date.now(), key).run();
  }
  async delivery(key: string, completed: boolean): Promise<void> {
    await this.db.prepare("UPDATE ai_jobs SET status = ?, lease_until = 0, finished_at = ? WHERE request_key = ?")
      .bind(completed ? "completed" : "generated", completed ? Date.now() : null, key).run();
  }
}
