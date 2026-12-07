import { getExtendedAIPolicy } from "./bot-settings";
import { DiscordAdminREST, validDiscordId } from "./discord-admin";
import { resolveDiscordNLAdmin } from "./discord-tools";
import { recordModerationAudit, type NLEnv, type NLPlatform } from "./nl-moderation";
import type { UserTier } from "./permissions";
import { resolveTelegramNLAdmin, tgBotApi } from "./telegram-tools";

const BURST_WINDOW_MS = 8_000;
const BURST_THRESHOLD = 5;
const WARN_COOLDOWN_MS = 30_000;

const URL_EXTRACT_RE = /https?:\/\/[^\s<>()]+/gi;
const PHISHING_DOMAIN_RE = /\b(?:dlscord|discorcl|disc0rd|discord-?nitro|free-?nitro|nitro-?gift|steamcornmunity|steancommunity|stearncornmunity|steam-?gift|csgo-?free|airdrop-?claim)(?:-[a-z0-9]+)*\.[a-z]{2,10}\b/i;
const IP_LITERAL_URL_RE = /https?:\/\/(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:\/|\b)/i;
const SHORTENER_URL_RE = /https?:\/\/(?:bit\.ly|tinyurl\.com|cutt\.ly|rb\.gy|t\.ly|is\.gd)\/[^\s]+/i;
const SCAM_LURE_RE = /\b(?:free\s+nitro|claim\s+nitro|gift\s+nitro|airdrop|nhận\s+quà|tặng\s+nitro|free\s+steam|crypto\s+giveaway|hack\s+acc)\b/i;
const TG_INVITE_SPAM_RE = /https?:\/\/t\.me\/(?:\+|joinchat\/)[a-zA-Z0-9_-]{8,}/i;

export interface AntiSpamInput {
  platform: NLPlatform;
  scopeId: string;
  chatId: string;
  threadId?: string;
  messageId: string;
  userId: string;
  userTier: UserTier;
  text: string;
  now?: number;
}

export interface AntiSpamResult {
  checked: boolean;
  triggered: boolean;
  reason?: "suspicious_link" | "burst_flood";
  deleted?: boolean;
  warned?: boolean;
}

export function detectSuspiciousLinkReason(text: string): string | null {
  const input = (text ?? "").trim();
  if (!input) return null;
  if (PHISHING_DOMAIN_RE.test(input)) return "phishing_domain";
  if (IP_LITERAL_URL_RE.test(input)) return "ip_literal_url";
  if (SHORTENER_URL_RE.test(input) && SCAM_LURE_RE.test(input)) return "shortener_scam_lure";
  if (TG_INVITE_SPAM_RE.test(input) && SCAM_LURE_RE.test(input)) return "invite_scam_lure";
  const urls = input.match(URL_EXTRACT_RE);
  if (urls && urls.length >= 4) return "excessive_links";
  return null;
}

async function deleteSpamMessage(
  env: NLEnv,
  input: AntiSpamInput,
  fetcher: typeof fetch,
): Promise<boolean> {
  try {
    if (input.platform === "discord") {
      if (!env.DISCORD_BOT_TOKEN || !validDiscordId(input.chatId) || !validDiscordId(input.messageId)) return false;
      const rest = new DiscordAdminREST(env.DISCORD_BOT_TOKEN, fetcher);
      await rest.request("DELETE", `/channels/${input.chatId}/messages/${input.messageId}`);
      return true;
    }
    if (!env.TELEGRAM_BOT_TOKEN) return false;
    const msgId = Number(input.messageId);
    if (!Number.isInteger(msgId) || msgId <= 0) return false;
    await tgBotApi(env.TELEGRAM_BOT_TOKEN, "deleteMessage", {
      chat_id: input.chatId,
      message_id: msgId,
    }, fetcher);
    return true;
  } catch {
    return false;
  }
}

async function sendRateLimitedWarning(
  env: NLEnv,
  input: AntiSpamInput,
  reason: "suspicious_link" | "burst_flood",
  fetcher: typeof fetch,
): Promise<boolean> {
  const detail = reason === "suspicious_link"
    ? "phát hiện liên kết đáng ngờ / có dấu hiệu lừa đảo"
    : "gửi tin nhắn quá nhanh (spam)";
  const text = input.platform === "discord"
    ? `🛡️ **Anti-Spam:** Đã tự động xóa tin nhắn của <@${input.userId}> (${detail}).`
    : `🛡️ Anti-Spam: Đã tự động xóa tin nhắn vi phạm (${detail}). Vui lòng tuân thủ nội quy nhóm.`;
  try {
    if (input.platform === "discord") {
      if (!env.DISCORD_BOT_TOKEN || !validDiscordId(input.chatId)) return false;
      const rest = new DiscordAdminREST(env.DISCORD_BOT_TOKEN, fetcher);
      await rest.request("POST", `/channels/${input.chatId}/messages`, {
        content: text,
        allowed_mentions: { parse: [] },
      });
      return true;
    }
    if (!env.TELEGRAM_BOT_TOKEN) return false;
    const payload: Record<string, unknown> = { chat_id: input.chatId, text };
    if (input.threadId && /^\d{1,20}$/.test(input.threadId)) {
      payload.message_thread_id = Number(input.threadId);
    }
    await tgBotApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", payload, fetcher);
    return true;
  } catch {
    return false;
  }
}

/**
 * Lightweight deterministic Anti-Spam engine.
 * Runs ONLY when `antispam_enabled === 1` for the guild/group. Never consumes AI quota.
 */
export async function checkAndEnforceAntiSpam(
  env: NLEnv,
  db: D1Database,
  input: AntiSpamInput,
  fetcher: typeof fetch = fetch,
): Promise<AntiSpamResult> {
  const now = input.now ?? Date.now();
  const policy = await getExtendedAIPolicy(db, {
    guildId: input.scopeId,
    channelId: input.chatId,
    isDM: false,
    platform: input.platform,
  });
  if (!policy.antispamEnabled) {
    return { checked: false, triggered: false };
  }

  // Always exempt owners, managers, and verified platform admins.
  if (input.userTier === "owner" || input.userTier === "manager") {
    return { checked: true, triggered: false };
  }

  const linkReason = detectSuspiciousLinkReason(input.text);

  // Update per-scope per-user sliding window counter in D1
  const existing = await db.prepare(
    "SELECT window_start, msg_count, warned_at FROM bot_antispam_counters WHERE scope_id = ? AND user_id = ?",
  ).bind(input.scopeId, input.userId).first<{ window_start: number; msg_count: number; warned_at: number }>();

  let nextWindowStart = now;
  let nextCount = 1;
  const prevWarnedAt = existing?.warned_at ?? 0;
  if (existing && now - existing.window_start <= BURST_WINDOW_MS) {
    nextWindowStart = existing.window_start;
    nextCount = existing.msg_count + 1;
  }

  const isBurst = nextCount >= BURST_THRESHOLD;
  const triggerReason: "suspicious_link" | "burst_flood" | undefined = linkReason
    ? "suspicious_link"
    : isBurst
      ? "burst_flood"
      : undefined;

  if (!triggerReason) {
    await db.prepare(
      `INSERT INTO bot_antispam_counters(scope_id, user_id, window_start, msg_count, warned_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope_id, user_id) DO UPDATE SET window_start = excluded.window_start, msg_count = excluded.msg_count`,
    ).bind(input.scopeId, input.userId, nextWindowStart, nextCount, prevWarnedAt).run();
    return { checked: true, triggered: false };
  }

  // Only check native platform admin status when a spam trigger fires (saves API calls on normal messages).
  const adminCheck = input.platform === "discord"
    ? await resolveDiscordNLAdmin(env, db, input.scopeId, input.userId, input.userTier, fetcher)
    : await resolveTelegramNLAdmin(env, db, input.chatId, input.userId, input.userTier, fetcher);

  if (adminCheck.isAdmin) {
    return { checked: true, triggered: false };
  }

  const deleted = await deleteSpamMessage(env, input, fetcher);
  const shouldWarn = now - prevWarnedAt >= WARN_COOLDOWN_MS;
  const warned = shouldWarn ? await sendRateLimitedWarning(env, input, triggerReason, fetcher) : false;

  await db.prepare(
    `INSERT INTO bot_antispam_counters(scope_id, user_id, window_start, msg_count, warned_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(scope_id, user_id) DO UPDATE SET window_start = excluded.window_start, msg_count = excluded.msg_count, warned_at = excluded.warned_at`,
  ).bind(
    input.scopeId,
    input.userId,
    nextWindowStart,
    nextCount,
    warned ? now : prevWarnedAt,
  ).run();

  await recordModerationAudit(db, {
    platform: input.platform,
    scopeId: input.scopeId,
    actorId: "system:antispam",
    action: "antispam_delete",
    targetId: input.userId,
    status: deleted ? "completed" : "failed",
    reasonCode: linkReason ?? triggerReason,
    now,
  });

  return { checked: true, triggered: true, reason: triggerReason, deleted, warned };
}
