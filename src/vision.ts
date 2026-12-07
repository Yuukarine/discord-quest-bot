export const MAX_IMAGES_PER_REQUEST = 3;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MiB per image (safe for Worker RAM + LLM API)
const IMAGE_FETCH_TIMEOUT_MS = 15_000;

export const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const DISCORD_IMAGE_HOSTS = new Set([
  "cdn.discordapp.com",
  "media.discordapp.net",
]);

export interface ImageAttachmentRef {
  url?: string;
  telegramFileId?: string;
  mimeType: string;
}

export interface ResolvedImage {
  dataUrl: string;
  mimeType: string;
  byteLength: number;
}

export function normalizeImageMime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const base = value.split(";")[0].trim().toLowerCase();
  if (base === "image/jpg") return "image/jpeg";
  return ALLOWED_IMAGE_MIMES.has(base) ? base : null;
}

export function isAllowedDiscordImageUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) return false;
    return DISCORD_IMAGE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function sanitizeDiscordImageRefs(raw: unknown): ImageAttachmentRef[] {
  if (!Array.isArray(raw)) return [];
  const out: ImageAttachmentRef[] = [];
  for (const item of raw) {
    if (out.length >= MAX_IMAGES_PER_REQUEST) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const ref = item as { url?: unknown; mimeType?: unknown };
    const mimeType = normalizeImageMime(ref.mimeType);
    if (!mimeType || !isAllowedDiscordImageUrl(ref.url)) continue;
    out.push({ url: ref.url, mimeType });
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = Number(response.headers.get("Content-Length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Image exceeds maximum allowed byte size");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty image body");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Image exceeds maximum allowed byte size");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) throw new Error("Empty image body");
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

async function resolveTelegramImageUrl(
  fileId: string,
  botToken: string,
  fetcher: typeof fetch,
): Promise<string> {
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(fileId)) throw new Error("Invalid Telegram file_id");
  const res = await fetcher(`https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Telegram getFile HTTP ${res.status}`);
  const data = await res.json() as { ok?: boolean; result?: { file_path?: string; file_size?: number } };
  const filePath = data?.result?.file_path;
  if (!data?.ok || typeof filePath !== "string" || !filePath || filePath.includes("..") || filePath.startsWith("/")) {
    throw new Error("Invalid Telegram file_path");
  }
  if (typeof data.result?.file_size === "number" && data.result.file_size > MAX_IMAGE_BYTES) {
    throw new Error("Telegram image exceeds byte limit");
  }
  return `https://api.telegram.org/file/bot${botToken}/${filePath}`;
}

/**
 * Downloads validated Discord CDN or Telegram Bot API images with strict SSRF,
 * MIME, count, and byte-size limits, returning base64 data URLs for multimodal LLM requests.
 */
export async function fetchValidatedImages(
  refs: ImageAttachmentRef[] | undefined,
  options: { fetcher?: typeof fetch; telegramBotToken?: string } = {},
): Promise<ResolvedImage[]> {
  if (!refs?.length) return [];
  const fetcher = options.fetcher ?? fetch;
  const resolved: ResolvedImage[] = [];

  for (const ref of refs.slice(0, MAX_IMAGES_PER_REQUEST)) {
    let targetUrl: string;
    if (ref.url) {
      if (!isAllowedDiscordImageUrl(ref.url)) continue;
      targetUrl = ref.url;
    } else if (ref.telegramFileId && options.telegramBotToken) {
      targetUrl = await resolveTelegramImageUrl(ref.telegramFileId, options.telegramBotToken, fetcher);
    } else {
      continue;
    }

    const response = await fetcher(targetUrl, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Image fetch HTTP ${response.status}`);
    const responseMime = normalizeImageMime(response.headers.get("Content-Type")) ?? normalizeImageMime(ref.mimeType);
    if (!responseMime) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Unsupported image MIME type");
    }
    const bytes = await readBoundedBytes(response, MAX_IMAGE_BYTES);
    resolved.push({
      dataUrl: `data:${responseMime};base64,${bytesToBase64(bytes)}`,
      mimeType: responseMime,
      byteLength: bytes.byteLength,
    });
  }
  return resolved;
}
