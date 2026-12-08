import { httpFailure } from "./failure-details";
import { splitDiscordContent } from "./discord-content";
import { PLATFORM_MAX_FILE_BYTES, type CodeAttachment } from "./code-attachments";
import type { BinaryAttachment } from "./image-gen";

// A complete multi-chunk delivery must fit within the shared 870s generation/session lease.
export const DELIVERY_DEADLINE_MS = 60_000;
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RATE_LIMIT_WAIT_MS = 5_000;
const MAX_DISCORD_META_BYTES = 32_768;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function deliverySignal(deadline: number): AbortSignal {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Discord delivery deadline exceeded");
  return AbortSignal.timeout(Math.min(10_000, remaining));
}

function discordRetryAfterMs(response: Response): number {
  const header = response.headers.get("Retry-After");
  if (!header?.trim()) return 1_000;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(100, Math.ceil(ms))) : 1_000;
}

const messageData = (content: string) => ({
  content,
  allowed_mentions: { parse: [] as string[] },
});

const messageReactionURL = (channelId: string, messageId: string, emoji: string): string =>
  `https://discord.com/api/v10/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`;

/** Preserves full 20-digit snowflakes plus seq within Discord's 25-character nonce limit. */
export const chunkNonce = (requestKey: string, seq: number): string => `${requestKey.slice(0, 21)}:${seq}`;

async function extractDiscordMessageId(response: Response): Promise<string | undefined> {
  if (response.status === 204 || !response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let raw = "", size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_DISCORD_META_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      raw += decoder.decode(value, { stream: true });
    }
    const data = JSON.parse(raw + decoder.decode()) as { id?: unknown };
    return typeof data?.id === "string" && /^\d{1,20}$/.test(data.id) ? data.id : undefined;
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
}

async function fetchWithRateLimit(
  url: string,
  init: Omit<RequestInit, "signal">,
  deadline: number,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetcher(url, { ...init, signal: deliverySignal(deadline) });
    if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const delay = discordRetryAfterMs(response);
      if (Date.now() + delay < deadline) {
        await response.body?.cancel().catch(() => undefined);
        await wait(delay);
        continue;
      }
    }
    return response;
  }
}

function buildDiscordPayloadBody(
  payload: Record<string, unknown>,
  attachments?: CodeAttachment[],
  mediaAttachments?: BinaryAttachment[],
): { body: string | FormData; headers: Record<string, string> } {
  const textFiles = attachments ?? [];
  const binaryFiles = mediaAttachments ?? [];
  if (!textFiles.length && !binaryFiles.length) {
    return { body: JSON.stringify(payload), headers: { "Content-Type": "application/json" } };
  }
  const totalBytes = textFiles.reduce((sum, item) => sum + item.byteLength, 0)
    + binaryFiles.reduce((sum, item) => sum + item.byteLength, 0);
  if (totalBytes > PLATFORM_MAX_FILE_BYTES.discord) {
    throw new Error("Attachment payload exceeds Discord file size limit");
  }
  const form = new FormData();
  const metaList: Array<{ id: number; filename: string }> = [];
  let idx = 0;
  for (const item of textFiles) {
    metaList.push({ id: idx, filename: item.filename });
    form.append(`files[${idx}]`, new Blob([item.content], { type: item.mimeType }), item.filename);
    idx++;
  }
  for (const item of binaryFiles) {
    metaList.push({ id: idx, filename: item.filename });
    const copy = new Uint8Array(item.bytes);
    form.append(`files[${idx}]`, new Blob([copy], { type: item.mimeType }), item.filename);
    idx++;
  }
  form.append("payload_json", JSON.stringify({ ...payload, attachments: metaList }));
  return { body: form, headers: {} };
}

/** Best-effort visual progress marker; a missing Add Reactions permission must not block chat. */
export async function addMessageReaction(channelId: string, messageId: string, emoji: string,
  token: string | undefined, fetcher: typeof fetch): Promise<void> {
  if (!token || !/^\d{1,20}$/.test(channelId) || !/^\d{1,20}$/.test(messageId)) return;
  try {
    const res = await fetcher(messageReactionURL(channelId, messageId, emoji), {
      method: "PUT", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bot ${token}` },
    });
    await res.body?.cancel().catch(() => undefined);
  } catch { /* cosmetic only */ }
}

/** Remove the request's own progress marker after the answer has been delivered. */
export async function removeMessageReaction(channelId: string, messageId: string, emoji: string,
  token: string | undefined, fetcher: typeof fetch): Promise<void> {
  if (!token || !/^\d{1,20}$/.test(channelId) || !/^\d{1,20}$/.test(messageId)) return;
  try {
    const res = await fetcher(messageReactionURL(channelId, messageId, emoji), {
      method: "DELETE", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bot ${token}` },
    });
    await res.body?.cancel().catch(() => undefined);
  } catch { /* cosmetic only */ }
}

/** Best-effort typing indicator refresh during heavy attachment/LLM phases. */
export async function sendChannelTyping(
  channelId: string,
  token: string | undefined,
  fetcher: typeof fetch,
): Promise<void> {
  if (!token || !/^\d{1,20}$/.test(channelId)) return;
  try {
    const res = await fetcher(`https://discord.com/api/v10/channels/${channelId}/typing`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(4_000),
      headers: { Authorization: `Bot ${token}` },
    });
    await res.body?.cancel().catch(() => undefined);
  } catch { /* cosmetic only */ }
}

/** Edit a previously deferred private admin response; only native handler payloads reach this function. */
export async function editWebhookPayload(applicationId: string, interactionToken: string, payload: Record<string, unknown>, fetcher: typeof fetch): Promise<void> {
  if (!/^\d{1,20}$/.test(applicationId) || !interactionToken || interactionToken.length > 512) throw new Error("Invalid interaction reply target");
  const { flags: _flags, ...editable } = payload;
  const result = await fetcher(`https://discord.com/api/v10/webhooks/${applicationId}/${encodeURIComponent(interactionToken)}/messages/@original`, {
    method: "PATCH", redirect: "error", signal: AbortSignal.timeout(10_000), headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...editable, allowed_mentions: { parse: [] } }),
  });
  if (!result.ok) throw await httpFailure(result, "discord");
  await result.body?.cancel().catch(() => undefined);
}

export async function sendChannelPayload(channelId: string, payload: Record<string, unknown>, token: string | undefined, fetcher: typeof fetch): Promise<void> {
  if (!token || !/^\d{1,20}$/.test(channelId)) throw new Error("Invalid channel or missing bot token");
  const response = await fetcher(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, allowed_mentions: { parse: [] } }),
  });
  if (!response.ok) throw await httpFailure(response, "discord");
  await response.body?.cancel().catch(() => undefined);
}

export interface SendChunkOptions {
  seq: number;
  nonce?: string;
  components?: Array<Record<string, unknown>>;
  replyToMessageId?: string;
  attachments?: CodeAttachment[];
  mediaAttachments?: BinaryAttachment[];
  deadline?: number;
  wait?: (ms: number) => Promise<void>;
}

/** Send one ordered chunk (with optional code-file or image attachments) to a Discord channel/DM. */
export async function sendChannelChunk(
  channelId: string,
  chunk: string,
  token: string | undefined,
  fetcher: typeof fetch,
  options: SendChunkOptions,
): Promise<{ discordMessageId?: string }> {
  if (!token || !/^\d{1,20}$/.test(channelId)) throw new Error("Invalid channel or missing bot token");
  const deadline = options.deadline ?? (Date.now() + DELIVERY_DEADLINE_MS);
  const payload: Record<string, unknown> = {
    ...messageData(chunk),
    ...(options.components?.length ? { components: options.components } : {}),
    ...(options.seq === 0 && options.replyToMessageId && /^\d{1,20}$/.test(options.replyToMessageId)
      ? { message_reference: { message_id: options.replyToMessageId, fail_if_not_exists: false } } : {}),
    ...(options.nonce ? { nonce: chunkNonce(options.nonce, options.seq), enforce_nonce: true } : {}),
  };
  const encoded = buildDiscordPayloadBody(payload, options.attachments, options.mediaAttachments);
  const response = await fetchWithRateLimit(
    `https://discord.com/api/v10/channels/${channelId}/messages`,
    {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bot ${token}`, ...encoded.headers },
      body: encoded.body,
    },
    deadline,
    fetcher,
    options.wait,
  );
  if (!response.ok) throw await httpFailure(response, "discord");
  return { discordMessageId: await extractDiscordMessageId(response) };
}

/** Send one ordered chunk (with optional code-file or image attachments) to a deferred interaction webhook. */
export async function sendWebhookChunk(
  applicationId: string,
  interactionToken: string,
  chunk: string,
  fetcher: typeof fetch,
  options: Pick<SendChunkOptions, "seq" | "components" | "attachments" | "mediaAttachments" | "deadline" | "wait">,
): Promise<{ discordMessageId?: string }> {
  if (!/^\d{1,20}$/.test(applicationId) || !interactionToken || interactionToken.length > 512) {
    throw new Error("Invalid application or interaction token");
  }
  const safeToken = encodeURIComponent(interactionToken);
  const deadline = options.deadline ?? (Date.now() + DELIVERY_DEADLINE_MS);
  const url = options.seq === 0
    ? `https://discord.com/api/v10/webhooks/${applicationId}/${safeToken}/messages/@original`
    : `https://discord.com/api/v10/webhooks/${applicationId}/${safeToken}`;
  const payload: Record<string, unknown> = {
    ...messageData(chunk),
    ...(options.components?.length ? { components: options.components } : {}),
  };
  const encoded = buildDiscordPayloadBody(payload, options.attachments, options.mediaAttachments);
  const response = await fetchWithRateLimit(
    url,
    {
      method: options.seq === 0 ? "PATCH" : "POST",
      redirect: "error",
      headers: encoded.headers,
      body: encoded.body,
    },
    deadline,
    fetcher,
    options.wait,
  );
  if (!response.ok) throw await httpFailure(response, "discord");
  return { discordMessageId: await extractDiscordMessageId(response) };
}

export const createChannelMessage = async (
  channelId: string,
  content: string,
  token: string | undefined,
  fetcher: typeof fetch,
  nonce?: string,
  components?: Array<Record<string, unknown>>,
  replyToMessageId?: string,
): Promise<void> => {
  if (!token || !/^\d{1,20}$/.test(channelId)) throw new Error("Invalid channel or missing bot token");
  const chunks = splitDiscordContent(content), deadline = Date.now() + DELIVERY_DEADLINE_MS;
  for (const [index, chunk] of chunks.entries()) {
    await sendChannelChunk(channelId, chunk, token, fetcher, {
      seq: index,
      nonce,
      components: index === 0 ? components : undefined,
      replyToMessageId,
      deadline,
    });
  }
};

export const editWebhookResponse = async (
  applicationId: string,
  interactionToken: string,
  content: string,
  fetcher: typeof fetch,
  components?: Array<Record<string, unknown>>,
): Promise<void> => {
  if (!/^\d{1,20}$/.test(applicationId) || !interactionToken || interactionToken.length > 512) throw new Error("Invalid application or interaction token");
  const chunks = splitDiscordContent(content), deadline = Date.now() + DELIVERY_DEADLINE_MS;
  for (const [index, chunk] of chunks.entries()) {
    await sendWebhookChunk(applicationId, interactionToken, chunk, fetcher, {
      seq: index,
      components: index === 0 ? components : undefined,
      deadline,
    });
  }
};

/**
 * Deletes up to `limit` (1..50) recent messages authored strictly by the bot itself
 * in the specified channel/DM. Never deletes member messages.
 */
export async function cleanBotMessages(
  channelId: string,
  limit: number,
  token: string | undefined,
  fetcher: typeof fetch,
): Promise<{ deleted: number; scanned: number }> {
  if (!token || !/^\d{1,20}$/.test(channelId)) throw new Error("Invalid channel or missing bot token");
  const capped = Math.max(1, Math.min(50, Math.trunc(limit)));
  const meRes = await fetcher("https://discord.com/api/v10/users/@me", {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bot ${token}` },
  });
  if (!meRes.ok) throw await httpFailure(meRes, "discord");
  const me = await meRes.json() as { id?: string };
  if (!me?.id || !/^\d{1,20}$/.test(me.id)) throw new Error("Cannot verify bot identity");

  const listRes = await fetcher(`https://discord.com/api/v10/channels/${channelId}/messages?limit=100`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bot ${token}` },
  });
  if (!listRes.ok) throw await httpFailure(listRes, "discord");
  const msgs = await listRes.json() as Array<{ id?: string; author?: { id?: string } }>;
  if (!Array.isArray(msgs)) return { deleted: 0, scanned: 0 };

  const ownIds = msgs
    .filter(m => m?.author?.id === me.id && typeof m.id === "string" && /^\d{1,20}$/.test(m.id))
    .slice(0, capped)
    .map(m => m.id!);

  let deleted = 0;
  for (const msgId of ownIds) {
    const delRes = await fetcher(`https://discord.com/api/v10/channels/${channelId}/messages/${msgId}`, {
      method: "DELETE",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bot ${token}` },
    });
    await delRes.body?.cancel().catch(() => undefined);
    if (delRes.ok || delRes.status === 204) deleted += 1;
    else if (delRes.status === 429) break;
  }
  return { deleted, scanned: msgs.length };
}

/** Sends a non-pinging announcement embed to a Discord guild's system or first writable text channel. */
export async function sendGuildAnnouncement(
  guildId: string,
  title: string,
  description: string,
  token: string | undefined,
  fetcher: typeof fetch,
): Promise<{ sent: boolean; channelId?: string }> {
  if (!token || !/^\d{1,20}$/.test(guildId)) return { sent: false };
  const guildRes = await fetcher(`https://discord.com/api/v10/guilds/${guildId}`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bot ${token}` },
  });
  if (!guildRes.ok) {
    await guildRes.body?.cancel().catch(() => undefined);
    return { sent: false };
  }
  const guild = await guildRes.json() as { system_channel_id?: string | null };
  const candidateIds: string[] = [];
  if (guild?.system_channel_id && /^\d{1,20}$/.test(guild.system_channel_id)) {
    candidateIds.push(guild.system_channel_id);
  }
  const chRes = await fetcher(`https://discord.com/api/v10/guilds/${guildId}/channels`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bot ${token}` },
  });
  if (chRes.ok) {
    const chs = await chRes.json() as Array<{ id?: string; type?: number }>;
    if (Array.isArray(chs)) {
      for (const ch of chs) {
        if ((ch.type === 0 || ch.type === 5) && ch.id && /^\d{1,20}$/.test(ch.id) && !candidateIds.includes(ch.id)) {
          candidateIds.push(ch.id);
          if (candidateIds.length >= 5) break;
        }
      }
    }
  } else {
    await chRes.body?.cancel().catch(() => undefined);
  }

  for (const cid of candidateIds) {
    try {
      await sendChannelPayload(cid, {
        embeds: [{ title: title.slice(0, 200), description: description.slice(0, 2000), color: 0x8b5cf6 }],
      }, token, fetcher);
      return { sent: true, channelId: cid };
    } catch {
      continue;
    }
  }
  return { sent: false };
}

