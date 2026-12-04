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
    const prompt = message.guild_id ? extractMentionPrompt(message.content, this.botUserId) : typeof message.content === "string" ? message.content.trim() : null;
    if (prompt === null) return "ignore";
    await this.dispatch(prompt, message);
    this.#seen.add(message.id);
    if (this.#seen.size > 1_000) this.#seen.delete(this.#seen.values().next().value);
    return "dispatch";
  }
}
