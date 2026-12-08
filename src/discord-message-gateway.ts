export const DISCORD_GATEWAY_INTENTS = (1 << 9) | (1 << 12);
export const DISCORD_GATEWAY_VERSION = 10;

export interface DiscordMessage {
  id: string;
  content: string;
  channel_id?: string;
  guild_id?: string;
  author?: { id?: string; bot?: boolean; system?: boolean };
  webhook_id?: string;
}

export type GatewayDispatch = (prompt: string, message: DiscordMessage) => Promise<void>;

export const shouldIgnoreDiscordMessage = (
  message: DiscordMessage,
  botUserId: string,
): boolean => message.author?.id === botUserId
  || message.author?.bot === true
  || message.author?.system === true
  || typeof message.webhook_id === "string";

export const extractMentionPrompt = (content: string, botUserId: string): string | null => {
  const mention = new RegExp(`<@!?${escapeRegExp(botUserId)}>`, "");
  if (!mention.test(content)) return null;
  return content.replace(mention, "").trim();
};

const WAKE_WORD_LEADING_RE = /^(?:(?:ê|này|nè|nầy|hey|hi|hello|alo|chào|ơi)\s+)?yuuka(?:\s+(?:ơi|à|nhé|nha))?(?:$|[\s,:;!?.]+(?:\s*[-–—]\s*)?|\s+[-–—]\s*)([\s\S]*)$/iu;
const WAKE_WORD_TRAILING_RE = /^([\s\S]+?)(?:[\s,!?.\-–—]+)yuuka(?:\s+(?:ơi|à|nhé|nha))?([?!.\s]*)$/iu;

export const extractWakeWordPrompt = (content: string): string | null => {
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
  private readonly seen = new Set<string>();
  private sequence: number | null = null;
  private sessionId: string | null = null;
  private heartbeatMs = 41_250;
  private readonly botUserId: string;
  private readonly dispatch: GatewayDispatch;

  constructor(botUserId: string, dispatch: GatewayDispatch) {
    this.botUserId = botUserId;
    this.dispatch = dispatch;
  }

  get intents(): number {
    return DISCORD_GATEWAY_INTENTS;
  }

  identify(token: string): Record<string, unknown> {
    return {
      op: 2,
      d: {
        token,
        intents: this.intents,
        properties: { os: "linux", browser: "yuka-bot", device: "yuka-bot" },
      },
    };
  }

  resume(token: string): Record<string, unknown> | null {
    if (!this.sessionId || this.sequence === null) return null;
    return {
      op: 6,
      d: { token, session_id: this.sessionId, seq: this.sequence },
    };
  }

  heartbeat(): Record<string, unknown> {
    return { op: 1, d: this.sequence };
  }

  heartbeatInterval(): number {
    return this.heartbeatMs;
  }

  async receive(packet: { op: number; t?: string | null; s?: number | null; d?: unknown }): Promise<"ignore" | "dispatch" | "reconnect" | "ready" | "resumed"> {
    if (typeof packet.s === "number") this.sequence = packet.s;
    if (packet.op === 10) {
      const interval = (packet.d as { heartbeat_interval?: unknown } | undefined)?.heartbeat_interval;
      if (typeof interval === "number" && Number.isFinite(interval) && interval > 0) this.heartbeatMs = interval;
      return "ignore";
    }
    if (packet.op === 7) return "reconnect";
    if (packet.op === 9) {
      if (packet.d === false) this.sessionId = null;
      return "reconnect";
    }
    if (packet.op !== 0) return "ignore";
    if (packet.t === "READY") {
      const sessionId = (packet.d as { session_id?: unknown } | undefined)?.session_id;
      if (typeof sessionId === "string") this.sessionId = sessionId;
      return "ready";
    }
    if (packet.t === "RESUMED") return "resumed";
    if (packet.t !== "MESSAGE_CREATE" || !packet.d) return "ignore";
    const message = packet.d as DiscordMessage;
    if (this.seen.has(message.id) || shouldIgnoreDiscordMessage(message, this.botUserId)) return "ignore";
    let prompt: string | null = null;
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
    this.seen.add(message.id);
    if (this.seen.size > 1_000) this.seen.delete(this.seen.values().next().value!);
    return "dispatch";
  }
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
