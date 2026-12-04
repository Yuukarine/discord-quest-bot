import { splitDiscordContent } from "./discord-content";

// A complete multi-chunk delivery must fit within the shared 240s generation/session lease.
export const DELIVERY_DEADLINE_MS = 60_000;
function deliverySignal(deadline: number): AbortSignal {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Discord delivery deadline exceeded");
  return AbortSignal.timeout(Math.min(10_000, remaining));
}
const messageData = (content: string) => ({
  content,
  allowed_mentions: { parse: [] as string[] },
});

/** Edit a previously deferred private admin response; only native handler payloads reach this function. */
export async function editWebhookPayload(applicationId: string, interactionToken: string, payload: Record<string, unknown>, fetcher: typeof fetch): Promise<void> {
  if (!/^\d{1,20}$/.test(applicationId) || !interactionToken || interactionToken.length > 512) throw new Error("Invalid interaction reply target");
  const { flags: _flags, ...editable } = payload;
  const result = await fetcher(`https://discord.com/api/v10/webhooks/${applicationId}/${encodeURIComponent(interactionToken)}/messages/@original`, {
    method: "PATCH", redirect: "error", signal: AbortSignal.timeout(10_000), headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...editable, allowed_mentions: { parse: [] } }),
  });
  if (!result.ok) throw new Error(`Discord HTTP ${result.status}`);
}

export async function sendChannelPayload(channelId: string, payload: Record<string, unknown>, token: string | undefined, fetcher: typeof fetch): Promise<void> {
  if (!token || !/^\d{1,20}$/.test(channelId)) throw new Error("Invalid channel or missing bot token");
  const response = await fetcher(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, allowed_mentions: { parse: [] } }),
  });
  if (!response.ok) throw new Error(`Discord HTTP ${response.status}`);
}

export const createChannelMessage = async (
  channelId: string,
  content: string,
  token: string | undefined,
  fetcher: typeof fetch,
  nonce?: string,
  components?: Array<Record<string, unknown>>,
): Promise<void> => {
  if (!token || !/^\d{1,20}$/.test(channelId)) throw new Error("Invalid channel or missing bot token");
  const chunks = splitDiscordContent(content), deadline = Date.now() + DELIVERY_DEADLINE_MS;
  for (const [index, chunk] of chunks.entries()) {
    const response = await fetcher(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: "POST", redirect: "error", signal: deliverySignal(deadline),
      headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...messageData(chunk),
        ...(index === 0 && components?.length ? { components } : {}),
        ...(nonce ? { nonce: `${nonce.slice(0, 20)}:${index}`, enforce_nonce: true } : {}),
      }),
    });
    if (!response.ok) throw new Error(`Discord HTTP ${response.status}`);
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
  const safeToken = encodeURIComponent(interactionToken);
  const chunks = splitDiscordContent(content), deadline = Date.now() + DELIVERY_DEADLINE_MS;
  for (const [index, chunk] of chunks.entries()) {
    const url = index === 0
      ? `https://discord.com/api/v10/webhooks/${applicationId}/${safeToken}/messages/@original`
      : `https://discord.com/api/v10/webhooks/${applicationId}/${safeToken}`;
    const response = await fetcher(url, {
      method: index === 0 ? "PATCH" : "POST", redirect: "error", signal: deliverySignal(deadline),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...messageData(chunk), ...(index === 0 && components?.length ? { components } : {}) }),
    });
    if (!response.ok) throw new Error(`Discord HTTP ${response.status}`);
  }
};
