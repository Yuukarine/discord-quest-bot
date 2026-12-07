import type { ProviderConfig } from "./llm";

export interface ChatContext { guildId?: string; channelId?: string; isDM?: boolean }

export const REFUSAL = "Mình không thể cung cấp nội dung đó. Bạn có thể hỏi theo hướng an toàn hơn.";

export type SecretEnv = ProviderConfig & {
  /** Legacy secret retained strictly for redaction; never used for a classifier call. */
  SAFETY_API_KEY?: string;
  DISCORD_BOT_TOKEN?: string;
  GATEWAY_SHARED_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
};

/** Security-only secret redaction; no separate AI content classifier is invoked. */
export function redactSecrets(content: string, env: SecretEnv): string {
  for (const secret of [
    env.LLM_API_KEY,
    env.SAFETY_API_KEY,
    env.DISCORD_BOT_TOKEN,
    env.GATEWAY_SHARED_SECRET,
    env.TELEGRAM_BOT_TOKEN,
    env.TELEGRAM_WEBHOOK_SECRET,
  ]) {
    if (secret && secret.length >= 8) content = content.split(secret).join("[REDACTED]");
  }
  return content
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|mfa\.[A-Za-z0-9_-]{20,})\b/g, "[REDACTED]")
    .replace(/\b[A-Za-z0-9_-]{24,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b/g, "[REDACTED]")
    .replace(/(?:\bbot|\b)\d{8,12}:[A-Za-z0-9_-]{30,50}\b/g, "[REDACTED]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]");
}
