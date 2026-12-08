import { AI_JOB_LEASE_MS } from "./request-budget";
import { hashGatewayMessageId } from "./gateway-auth";
import type { ConversationTurn } from "./llm";
import type { Env } from "./llm-queue";
import { getExtendedAIPolicy, type SharedContextMode } from "./bot-settings";
import type { BotPlatform } from "./code-attachments";

export const MEMORY_TTL_MS = 24 * 60 * 60_000;
const BUTTON_TTL_MS = 15 * 60_000;
// Hard Worker/parser memory ceiling, not a token economy: never silently trim/summarize history.
export const MAX_HISTORY_BYTES = 1_048_576;

export interface ConversationContext {
  platform?: BotPlatform;
  userId?: string;
  guildId?: string;
  channelId?: string;
  threadId?: string;
  isThread?: boolean;
  isDM?: boolean;
  messageId?: string;
  replyToMessageId?: string;
  speakerName?: string;
}

export interface ConversationBinding {
  sessionKey: string;
  epoch: number | null;
  shared?: boolean;
  rootMessageId?: string;
}

interface Session { enabled: number; epoch: number; expires_at: number }
const id = (s: unknown): s is string => typeof s === "string" && /^-?\d{1,20}$/.test(s);
const scopeToken = (s: unknown): s is string => typeof s === "string" && /^(?:\d{1,20}|tg:-?\d{1,20})$/.test(s);
const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, "0")).join("");
const mentions = { parse: [] as string[] };
const response = (data: unknown, type = 4) => new Response(JSON.stringify({ type, data }), { headers: { "Content-Type": "application/json" } });
const notice = (content: string) => response({ content, flags: 64, allowed_mentions: mentions });

/** Spoof-proof speaker label bound to stable userId suffix; strips control & delimiter chars. */
export function formatSpeakerLabel(userId?: string, rawName?: string): string | undefined {
  if (!userId) return undefined;
  const suffix = userId.slice(-4);
  const safeName = (rawName ?? "")
    .replace(/[\r\n\t\[\]<>`@#]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
  return safeName ? `u:${suffix} (${safeName})` : `u:${suffix}`;
}

export async function conversationKey(context: ConversationContext): Promise<string | null> {
  if (!id(context.userId) || !id(context.channelId) || (!context.isDM && !scopeToken(context.guildId))) return null;
  return hashGatewayMessageId(`conversation:${context.isDM ? "dm" : context.guildId}:${context.channelId}:${context.userId}`);
}

/** Every read/write checks consent, epoch and expiry. Forget/off invalidates in-flight writes and buttons. */
export class Conversations {
  constructor(readonly db: D1Database) {}

  async state(key: string, now = Date.now()): Promise<Session | null> {
    return this.db.prepare("SELECT enabled, epoch, expires_at FROM ai_conversations WHERE session_key = ? AND expires_at > ?")
      .bind(key, now).first<Session>();
  }

  async setEnabled(key: string, enabled: boolean, now = Date.now()): Promise<void> {
    await this.db.batch([
      this.db.prepare(`INSERT INTO ai_conversations(session_key, enabled, epoch, expires_at) VALUES (?, ?, 1, ?)
        ON CONFLICT(session_key) DO UPDATE SET enabled = excluded.enabled, epoch = epoch + 1, expires_at = excluded.expires_at`)
        .bind(key, enabled ? 1 : 0, now + MEMORY_TTL_MS),
      this.db.prepare("DELETE FROM ai_conversation_turns WHERE session_key = ?").bind(key),
      this.db.prepare("DELETE FROM ai_conversation_buttons WHERE session_key = ?").bind(key),
    ]);
  }

  async forget(key: string, _now = Date.now()): Promise<void> {
    await this.db.batch([
      this.db.prepare("UPDATE ai_conversations SET epoch = epoch + 1 WHERE session_key = ?").bind(key),
      this.db.prepare("DELETE FROM ai_conversation_turns WHERE session_key = ?").bind(key),
      this.db.prepare("DELETE FROM ai_conversation_buttons WHERE session_key = ?").bind(key),
      // Erase cached answers in jobs and chunk ledgers for this user's session, not quota/audit metadata.
      this.db.prepare("UPDATE ai_job_chunks SET content = '' WHERE request_key IN (SELECT request_key FROM ai_jobs WHERE session_key = ?)").bind(key),
      this.db.prepare("UPDATE ai_jobs SET content = NULL WHERE session_key = ? AND status = 'completed'").bind(key),
    ]);
  }

  async recordMessageTopic(
    platform: BotPlatform,
    channelId: string,
    messageId: string,
    topicId: string,
    rootMessageId: string,
    speakerId: string,
    now = Date.now(),
  ): Promise<void> {
    await this.db.prepare(
      `INSERT OR IGNORE INTO ai_message_topics(platform, channel_id, message_id, topic_id, root_message_id, speaker_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(platform, channelId, messageId, topicId, rootMessageId, speakerId, now).run();
  }

  async lookupMessageTopic(
    platform: BotPlatform,
    channelId: string,
    messageId: string,
  ): Promise<{ topic_id: string; root_message_id: string } | null> {
    return this.db.prepare(
      "SELECT topic_id, root_message_id FROM ai_message_topics WHERE platform = ? AND channel_id = ? AND message_id = ?",
    ).bind(platform, channelId, messageId).first<{ topic_id: string; root_message_id: string }>();
  }

  private async ensureSharedSession(key: string, now = Date.now()): Promise<number> {
    const existing = await this.state(key, now);
    if (existing?.enabled === 1) return existing.epoch;
    await this.db.prepare(
      `INSERT INTO ai_conversations(session_key, enabled, epoch, expires_at) VALUES (?, 1, 1, ?)
       ON CONFLICT(session_key) DO UPDATE SET enabled = 1, epoch = CASE WHEN expires_at <= ? THEN epoch + 1 ELSE epoch END, expires_at = excluded.expires_at`,
    ).bind(key, now + MEMORY_TTL_MS, now).run();
    const after = await this.state(key, now);
    return after?.epoch ?? 1;
  }

  /**
   * Resolves personal OR Phase-1 multi-user shared topic binding:
   * - DM or sharedContextMode === "off": strictly personal (guild, channel, user).
   * - sharedContextMode === "reply_and_thread" (server opted-in):
   *   1) Discord Thread / Telegram Forum Topic -> shared thread topic.
   *   2) Reply to an indexed message -> inherits topic_id (cross-user sync, survives restarts).
   *   3) Reply to an unindexed message -> deterministic topic keyed on replied message ID.
   *   4) Fresh guild message -> personal session if enabled, or replyable topic seeded by messageId.
   */
  async binding(
    context: ConversationContext,
    memoryPermitted: boolean,
    sharedMode: SharedContextMode = "off",
    now = Date.now(),
  ): Promise<ConversationBinding | undefined> {
    const platform: BotPlatform = context.platform === "telegram" ? "telegram" : "discord";
    if (!context.isDM && memoryPermitted && sharedMode === "reply_and_thread"
      && scopeToken(context.guildId) && id(context.channelId) && id(context.userId)) {
      let sharedKey: string | null = null;
      let rootMessageId = context.messageId ?? context.channelId;

      if (context.isThread || context.threadId) {
        const threadScope = context.threadId ?? context.channelId;
        sharedKey = await hashGatewayMessageId(`shared_topic:${platform}:${context.guildId}:thread:${threadScope}`);
        rootMessageId = threadScope;
      } else if (context.replyToMessageId && id(context.replyToMessageId)) {
        const parent = await this.lookupMessageTopic(platform, context.channelId, context.replyToMessageId);
        if (parent) {
          sharedKey = parent.topic_id;
          rootMessageId = parent.root_message_id;
        } else {
          sharedKey = await hashGatewayMessageId(`shared_topic:${platform}:${context.guildId}:reply:${context.channelId}:${context.replyToMessageId}`);
          rootMessageId = context.replyToMessageId;
        }
      } else if (context.messageId && id(context.messageId)) {
        // Fresh guild message under shared mode: seed a topic keyed on this message so anyone replying joins seamlessly.
        const personalKey = await conversationKey(context);
        const personalState = personalKey ? await this.state(personalKey, now) : null;
        if (personalState?.enabled === 1 && personalKey) {
          await this.recordMessageTopic(platform, context.channelId, context.messageId, personalKey, context.messageId, context.userId, now);
          return { sessionKey: personalKey, epoch: personalState.epoch, shared: false, rootMessageId: context.messageId };
        }
        sharedKey = await hashGatewayMessageId(`shared_topic:${platform}:${context.guildId}:reply:${context.channelId}:${context.messageId}`);
        rootMessageId = context.messageId;
      }

      if (sharedKey) {
        const epoch = await this.ensureSharedSession(sharedKey, now);
        if (context.messageId && id(context.messageId)) {
          await this.recordMessageTopic(platform, context.channelId, context.messageId, sharedKey, rootMessageId, context.userId, now);
        }
        return { sessionKey: sharedKey, epoch, shared: true, rootMessageId };
      }
    }

    const key = await conversationKey(context);
    if (!key) return undefined;
    let s = memoryPermitted ? await this.state(key, now) : null;
    if (context.isDM && memoryPermitted && !s) {
      // Private 1-on-1 DM (owner/manager only) auto-enables 24h memory unless explicitly opted out via /memory off.
      const raw = await this.db.prepare("SELECT enabled, epoch, expires_at FROM ai_conversations WHERE session_key = ?")
        .bind(key).first<Session>();
      if (!raw || raw.enabled === 1) {
        const epoch = await this.ensureSharedSession(key, now);
        s = { enabled: 1, epoch, expires_at: now + MEMORY_TTL_MS };
      }
    }
    if (s?.enabled === 1 && context.messageId && id(context.messageId) && context.channelId && context.userId) {
      await this.recordMessageTopic(platform, context.channelId, context.messageId, key, context.messageId, context.userId, now).catch(() => undefined);
    }
    return { sessionKey: key, epoch: s?.enabled === 1 ? s.epoch : null, shared: false, rootMessageId: context.messageId };
  }

  async historyWithMeta(
    binding: ConversationBinding,
    now = Date.now(),
  ): Promise<{ turns: ConversationTurn[]; latestTurnCreatedAt: number | null }> {
    if (binding.epoch === null) return { turns: [], latestTurnCreatedAt: null };
    const [stateRes, turnsRes] = await this.db.batch([
      this.db.prepare("SELECT enabled, epoch, expires_at FROM ai_conversations WHERE session_key = ? AND expires_at > ?")
        .bind(binding.sessionKey, now),
      this.db.prepare(`SELECT prompt, answer, speaker_label, created_at FROM ai_conversation_turns
        WHERE session_key = ? AND epoch = ? AND expires_at > ? ORDER BY created_at, rowid`)
        .bind(binding.sessionKey, binding.epoch, now),
    ]);
    const s = stateRes.results[0] as Session | undefined;
    if (s?.enabled !== 1 || s.epoch !== binding.epoch) return { turns: [], latestTurnCreatedAt: null };
    const rows = turnsRes.results as Array<{ prompt: string; answer: string; speaker_label?: string | null; created_at?: number }>;
    const turns = rows.flatMap(x => [
      { role: "user" as const, content: x.speaker_label ? `[${x.speaker_label}]: ${x.prompt}` : x.prompt },
      { role: "assistant" as const, content: x.answer },
    ]);
    if (new TextEncoder().encode(JSON.stringify(turns)).byteLength > MAX_HISTORY_BYTES) throw new Error("Conversation capacity exceeded; use /forget");
    let latestTurnCreatedAt: number | null = null;
    for (const r of rows) {
      if (typeof r.created_at === "number" && (latestTurnCreatedAt === null || r.created_at > latestTurnCreatedAt)) {
        latestTurnCreatedAt = r.created_at;
      }
    }
    return { turns, latestTurnCreatedAt };
  }

  async history(binding: ConversationBinding, now = Date.now()): Promise<ConversationTurn[]> {
    const res = await this.historyWithMeta(binding, now);
    return res.turns;
  }

  async remember(
    binding: ConversationBinding,
    requestKey: string,
    prompt: string,
    answer: string,
    now = Date.now(),
    context?: ConversationContext,
    speaker?: { id?: string; label?: string },
  ): Promise<void> {
    if (binding.epoch === null) return;
    const platGlobal = context?.platform === "telegram" || context?.guildId?.startsWith("tg:")
      ? "global_telegram"
      : "global_discord";
    await this.db.prepare(`INSERT OR IGNORE INTO ai_conversation_turns(request_key, session_key, epoch, prompt, answer, speaker_id, speaker_label, created_at, expires_at)
      SELECT ?, session_key, epoch, ?, ?, ?, ?, ?, MIN(expires_at, ?) FROM ai_conversations
      WHERE session_key = ? AND epoch = ? AND enabled = 1 AND expires_at > ?
        AND NOT EXISTS (SELECT 1 FROM bot_ai_settings WHERE scope_id IN ('global', ?) AND ai_enabled != 1)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM bot_ai_settings WHERE scope_id = ? AND memory_enabled = 1 AND ai_enabled = 1 AND blocked = 0
          AND (allowed_channels = '[]' OR EXISTS(SELECT 1 FROM json_each(allowed_channels) WHERE value = ?))))`)
      .bind(
        requestKey,
        prompt,
        answer,
        speaker?.id ?? null,
        speaker?.label ?? null,
        now,
        now + MEMORY_TTL_MS,
        binding.sessionKey,
        binding.epoch,
        now,
        platGlobal,
        context?.isDM ? null : context?.guildId ?? null,
        context?.guildId ?? null,
        context?.channelId ?? null,
      ).run();
  }

  async lock(key: string, requestKey: string, now = Date.now()): Promise<boolean> {
    // A duplicate of the same request cannot steal a live lock either.
    const result = await this.db.prepare(`INSERT INTO ai_conversation_locks(session_key, request_key, lease_until) SELECT ?, ?, ? WHERE NOT EXISTS (
        SELECT 1 FROM ai_jobs AS earlier JOIN ai_jobs AS current ON current.request_key = ?
        WHERE earlier.session_key = ? AND earlier.status != 'completed' AND earlier.rowid < current.rowid)
      ON CONFLICT(session_key) DO UPDATE SET request_key = excluded.request_key, lease_until = excluded.lease_until
      WHERE ai_conversation_locks.lease_until < ?`).bind(key, requestKey, now + AI_JOB_LEASE_MS, requestKey, key, now).run();
    return result.meta.changes === 1;
  }

  async renewLock(key: string, requestKey: string, now = Date.now()): Promise<void> {
    await this.db.prepare("UPDATE ai_conversation_locks SET lease_until = ? WHERE session_key = ? AND request_key = ?")
      .bind(now + AI_JOB_LEASE_MS, key, requestKey).run();
  }

  async unlock(key: string, requestKey: string): Promise<void> {
    await this.db.prepare("DELETE FROM ai_conversation_locks WHERE session_key = ? AND request_key = ?").bind(key, requestKey).run();
  }

  async controls(binding: ConversationBinding, now = Date.now()): Promise<Array<Record<string, unknown>>> {
    if (binding.epoch === null) return [];
    const s = await this.state(binding.sessionKey, now);
    if (s?.enabled !== 1 || s.epoch !== binding.epoch) return [];
    const key = nonce();
    await this.db.prepare("INSERT INTO ai_conversation_buttons(nonce, kind, session_key, epoch, expires_at) VALUES (?, 'button', ?, ?, ?)")
      .bind(key, binding.sessionKey, binding.epoch, Math.min(now + BUTTON_TTL_MS, s.expires_at)).run();
    return [{ type: 1, components: [
      { type: 2, style: 1, label: "Tiếp tục", custom_id: `chat:continue:${key}` },
      { type: 2, style: 2, label: "Cuộc trò chuyện mới", custom_id: `chat:forget:${key}` },
    ] }];
  }

  async telegramControls(binding: ConversationBinding, now = Date.now()): Promise<Record<string, unknown> | undefined> {
    if (binding.epoch === null) return undefined;
    const s = await this.state(binding.sessionKey, now);
    if (s?.enabled !== 1 || s.epoch !== binding.epoch) return undefined;
    const key = nonce();
    await this.db.prepare("INSERT INTO ai_conversation_buttons(nonce, kind, session_key, epoch, expires_at) VALUES (?, 'button', ?, ?, ?)")
      .bind(key, binding.sessionKey, binding.epoch, Math.min(now + BUTTON_TTL_MS, s.expires_at)).run();
    return {
      inline_keyboard: [[
        { text: "🆕 Cuộc trò chuyện mới", callback_data: `tgchat:f:${key}` },
      ]],
    };
  }
}

interface ConversationInteraction {
  type: number; guild_id?: string; channel_id?: string; user?: { id?: string }; member?: { user?: { id?: string } };
  data?: { name?: string; custom_id?: string; options?: Array<{ name?: string; value?: unknown }>;
    components?: Array<{ components?: Array<{ custom_id?: string; value?: string }> }> };
}

export async function handleConversationInteraction(data: ConversationInteraction, env: Env): Promise<{ response: Response } | { prompt: string }> {
  const context = { isDM: !data.guild_id, guildId: data.guild_id, channelId: data.channel_id,
    userId: data.guild_id ? data.member?.user?.id : data.user?.id };
  const key = await conversationKey(context);
  if (!key) return { response: notice("Không xác minh được phiên hội thoại.") };
  const store = new Conversations(env.LLM_USAGE_DB);
  if (data.type === 2 && data.data?.name === "forget") {
    await store.forget(key);
    return { response: notice("Đã xóa memory của bạn trong kênh này và bắt đầu cuộc trò chuyện mới. Request đang xử lý trước đó không được ghi lại vào memory mới; nội dung đã gửi trên Discord không bị xóa.") };
  }
  const policy = await getExtendedAIPolicy(env.LLM_USAGE_DB, context);
  if (data.type === 2 && data.data?.name === "memory") {
    const action = data.data.options?.find(x => x.name === "action")?.value ?? "status";
    if (action === "off") {
      await store.setEnabled(key, false); await store.forget(key);
      return { response: notice("Đã tắt và xóa memory của bạn trong kênh này, vô hiệu các nút cũ.") };
    }
    if (action === "on") {
      if (!policy.memoryEnabled || !policy.allowed) return { response: notice("AI/memory chưa được bật cho kênh này. Nhờ chủ bot/người quản lí kiểm tra /settings.") };
      // Repeated /memory on is idempotent, not an accidental reset.
      if ((await store.state(key))?.enabled !== 1) await store.setEnabled(key, true);
    } else if (action !== "status") return { response: notice("Dùng /memory on, off hoặc status.") };
    const state = await store.state(key);
    return { response: notice(`Memory của bạn trong kênh này: ${state?.enabled === 1 ? "bật" : "tắt"}; chính sách server/AI: ${policy.memoryEnabled && policy.allowed ? "cho phép" : "không cho phép"}; ngữ cảnh chung (Reply & Thread): ${policy.sharedContextMode === "reply_and_thread" ? "bật" : "tắt"}. Opt-in tối đa 24 giờ, không tự gia hạn; dùng /forget để xóa. Chỉ lưu lượt chat đã che khóa bí mật và gửi thành công, không đọc chat nền hay kênh khác.`) };
  }
  const match = data.data?.custom_id?.match(/^chat:(continue|forget|send):([0-9a-f]{32})$/);
  if (!match || ![3, 5].includes(data.type)) return { response: notice("Nút hội thoại không hợp lệ.") };
  const [, action, token] = match, now = Date.now();
  const s = await store.state(key, now);
  const record = await env.LLM_USAGE_DB.prepare(`SELECT epoch, kind FROM ai_conversation_buttons
    WHERE nonce = ? AND session_key = ? AND consumed_at IS NULL AND expires_at > ?`).bind(token, key, now).first<{ epoch: number; kind: string }>();
  if (!record || !s || s.enabled !== 1 || s.epoch !== record.epoch) return { response: notice("Nút đã hết hạn, memory đã đổi hoặc không thuộc phiên của bạn. Gọi \"Yuuka ...\", tag hoặc reply để bắt đầu lại.") };
  if (action === "forget" && data.type === 3 && record.kind === "button") {
    await store.forget(key); return { response: notice("Đã xóa memory của bạn trong kênh này. Câu hỏi tiếp theo bắt đầu cuộc trò chuyện mới.") };
  }
  if (!policy.allowed || !policy.memoryEnabled) return { response: notice("AI/memory đang tắt cho phiên này. Bạn vẫn có thể dùng /forget hoặc /memory off.") };
  if (action === "continue" && data.type === 3 && record.kind === "button") {
    const modal = nonce();
    await env.LLM_USAGE_DB.prepare("INSERT INTO ai_conversation_buttons(nonce, kind, session_key, epoch, expires_at) VALUES (?, 'modal', ?, ?, ?)")
      .bind(modal, key, s.epoch, Math.min(now + BUTTON_TTL_MS, s.expires_at)).run();
    return { response: response({ custom_id: `chat:send:${modal}`, title: "Tiếp tục trò chuyện với Yuuka",
      components: [{ type: 1, components: [{ type: 4, custom_id: "prompt", label: "Câu hỏi tiếp theo (tính một request mới)", style: 2, required: true, max_length: 4000 }] }] }, 9) };
  }
  if (action === "send" && data.type === 5 && record.kind === "modal") {
    const prompt = data.data?.components?.flatMap(x => x.components ?? []).find(x => x.custom_id === "prompt")?.value?.trim();
    if (!prompt || prompt.length > 4000) return { response: notice("Câu hỏi phải từ 1 đến 4.000 ký tự.") };
    const claim = await env.LLM_USAGE_DB.prepare(`UPDATE ai_conversation_buttons SET consumed_at = ?
      WHERE nonce = ? AND session_key = ? AND consumed_at IS NULL AND expires_at > ?`).bind(now, token, key, now).run();
    if (claim.meta.changes !== 1) return { response: notice("Form này đã dùng hoặc hết hạn. Mở lại nút Tiếp tục.") };
    return { prompt };
  }
  return { response: notice("Thao tác hội thoại không hợp lệ.") };
}
