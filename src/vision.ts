export const MAX_IMAGES_PER_REQUEST = 3;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MiB per image (safe for Worker RAM + LLM API)
export const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MiB cumulative cap per request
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

export function inferImageMimeFromFilename(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.split("?")[0].split("#")[0].trim().toLowerCase();
  if (clean.endsWith(".png")) return "image/png";
  if (clean.endsWith(".jpg") || clean.endsWith(".jpeg")) return "image/jpeg";
  if (clean.endsWith(".webp")) return "image/webp";
  if (clean.endsWith(".gif")) return "image/gif";
  return null;
}

/** Verifies actual binary magic bytes so spoofed HTML/SVG/text cannot masquerade as an image. */
export function detectImageMagicMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.byteLength >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return "image/gif";
  }
  if (bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  return null;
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
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_IMAGES_PER_REQUEST) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const ref = item as { url?: unknown; mimeType?: unknown };
    if (!isAllowedDiscordImageUrl(ref.url) || seen.has(ref.url)) continue;
    const explicitMime = typeof ref.mimeType === "string" && ref.mimeType.trim() ? ref.mimeType : null;
    const mimeType = explicitMime ? normalizeImageMime(explicitMime) : inferImageMimeFromFilename(ref.url);
    if (!mimeType) continue;
    seen.add(ref.url);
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
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Telegram getFile HTTP ${res.status}`);
  }
  const metaBytes = await readBoundedBytes(res, 64 * 1024);
  const data = JSON.parse(new TextDecoder().decode(metaBytes)) as { ok?: boolean; result?: { file_path?: string; file_size?: number } };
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
 * MIME, magic-byte signature, count, and cumulative byte-size limits.
 */
export async function fetchValidatedImages(
  refs: ImageAttachmentRef[] | undefined,
  options: { fetcher?: typeof fetch; telegramBotToken?: string } = {},
): Promise<ResolvedImage[]> {
  if (!refs?.length) return [];
  const fetcher = options.fetcher ?? fetch;
  const resolved: ResolvedImage[] = [];
  let cumulativeBytes = 0;

  for (const ref of refs.slice(0, MAX_IMAGES_PER_REQUEST)) {
    const remainingBudget = MAX_TOTAL_IMAGE_BYTES - cumulativeBytes;
    if (remainingBudget <= 0) break;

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
    const declaredMime = normalizeImageMime(response.headers.get("Content-Type")) ?? normalizeImageMime(ref.mimeType);
    if (!declaredMime) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Unsupported image MIME type");
    }
    const bytes = await readBoundedBytes(response, Math.min(MAX_IMAGE_BYTES, remainingBudget));
    const magicMime = detectImageMagicMime(bytes);
    if (!magicMime) {
      throw new Error("Invalid image magic signature");
    }
    cumulativeBytes += bytes.byteLength;
    resolved.push({
      dataUrl: `data:${magicMime};base64,${bytesToBase64(bytes)}`,
      mimeType: magicMime,
      byteLength: bytes.byteLength,
    });
  }
  return resolved;
}
