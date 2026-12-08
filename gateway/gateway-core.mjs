import { createHmac } from "node:crypto";

export const DISCORD_GATEWAY_VERSION = 10;
export const DISCORD_GATEWAY_INTENTS = (1 << 9) | (1 << 12);

export const signGatewayRequest = (secret, timestamp, body) =>
  `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

export const shouldIgnoreDiscordMessage = (message, botUserId) =>
  message.author?.id === botUserId
  || message.author?.bot === true
  || message.author?.system === true
  || typeof message.webhook_id === "string";

export const extractMentionPrompt = (content, botUserId) => {
  const mention = new RegExp(`<@!?${botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>`);
  if (!mention.test(content)) return null;
  return content.replace(mention, "").trim();
};

const WAKE_WORD_LEADING_RE = /^(?:(?:ê|này|nè|nầy|hey|hi|hello|alo|chào|ơi)\s+)?yuuka(?:\s+(?:ơi|à|nhé|nha))?(?:$|[\s,:;!?.]+(?:\s*[-–—]\s*)?|\s+[-–—]\s*)([\s\S]*)$/iu;
const WAKE_WORD_TRAILING_RE = /^([\s\S]+?)(?:[\s,!?.\-–—]+)yuuka(?:\s+(?:ơi|à|nhé|nha))?([?!.\s]*)$/iu;

/**
 * Matches Waku-bot style direct addressing ("Yuuka ...", "Yuuka ơi ...", "Hey Yuuka, ...", "... Yuuka?")
 * without requiring a mention or reply, while avoiding false triggers on usernames ("Yuukarine"),
 * hyphenated tokens ("yuuka-bot"), mid-sentence third-person mentions, or slash commands.
 */
export const extractWakeWordPrompt = (content) => {
  if (typeof content !== "string") return null;
  const text = content.trim();
  if (!text || text.startsWith("/")) return null;
  const lead = text.match(WAKE_WORD_LEADING_RE);
  if (lead) return (lead[1] ?? "").trim();
  const trail = text.match(WAKE_WORD_TRAILING_RE);
  if (trail) {
    const body = (trail[1] ?? "").replace(/[\s,:;.\-–—]+$/, "").trim();
    if (!body) return "";
    const trailingPunct = (trail[2] ?? "").trim();
    return trailingPunct.includes("?") && !body.endsWith("?") ? `${body}?` : body;
  }
  return null;
};

export class DiscordMessageGateway {
  #seen = new Set();
  #sequence = null;
  #sessionId = null;
  #heartbeatMs = 41_250;

  constructor(botUserId, dispatch) {
    this.botUserId = botUserId;
    this.dispatch = dispatch;
  }

  get intents() {
    return DISCORD_GATEWAY_INTENTS;
  }

  identify(token) {
    return {
      op: 2,
      d: {
        token,
        intents: this.intents,
        properties: { os: "linux", browser: "yuka-bot", device: "yuka-bot" },
      },
    };
  }

  resume(token) {
    return this.#sessionId && this.#sequence !== null
      ? { op: 6, d: { token, session_id: this.#sessionId, seq: this.#sequence } }
      : null;
  }

  heartbeat() {
    return { op: 1, d: this.#sequence };
  }

  heartbeatInterval() {
    return this.#heartbeatMs;
  }

  async receive(packet) {
    if (typeof packet.s === "number") this.#sequence = packet.s;
    if (packet.op === 10) {
      const interval = packet.d?.heartbeat_interval;
      if (typeof interval === "number" && Number.isFinite(interval) && interval > 0) this.#heartbeatMs = interval;
      return "ignore";
    }
    if (packet.op === 7) return "reconnect";
    if (packet.op === 9) {
      if (packet.d === false) this.#sessionId = null;
      return "reconnect";
    }
    if (packet.op !== 0) return "ignore";
    if (packet.t === "READY") {
      if (typeof packet.d?.session_id === "string") this.#sessionId = packet.d.session_id;
      return "ready";
    }
    if (packet.t === "RESUMED") return "resumed";
    if (packet.t !== "MESSAGE_CREATE" || !packet.d) return "ignore";
    const message = packet.d;
    if (this.#seen.has(message.id) || shouldIgnoreDiscordMessage(message, this.botUserId)) return "ignore";
    let prompt = null;
    if (message.guild_id) {
      const mention = extractMentionPrompt(message.content, this.botUserId);
      if (mention !== null) {
        prompt = mention;
      } else {
        const wake = extractWakeWordPrompt(message.content);
        if (wake !== null) prompt = wake || message.content.trim();
      }
    } else if (typeof message.content === "string") {
      prompt = message.content.trim();
    }
    if (prompt === null) return "ignore";
    await this.dispatch(prompt, message);
    this.#seen.add(message.id);
    if (this.#seen.size > 1_000) this.#seen.delete(this.#seen.values().next().value);
    return "dispatch";
  }
}
