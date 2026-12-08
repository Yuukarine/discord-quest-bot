export const MAX_AUDIO_BYTES = 4 * 1024 * 1024; // 4 MiB max per voice note
export const MAX_AUDIO_DURATION_SECONDS = 180; // 3 minutes max per voice note
export const MAX_TRANSCRIPT_CHARS = 3_000;
const AUDIO_FETCH_TIMEOUT_MS = 15_000;
export const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";

export const ALLOWED_AUDIO_MIMES = new Set([
  "audio/ogg",
  "audio/opus",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/wav",
  "audio/x-wav",
  "audio/webm",
]);

const DISCORD_AUDIO_HOSTS = new Set([
  "cdn.discordapp.com",
  "media.discordapp.net",
]);

export interface AudioAttachmentRef {
  url?: string;
  telegramFileId?: string;
  mimeType: string;
  durationSeconds?: number;
}

export interface WorkersAIBinding {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

export function normalizeAudioMime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const base = value.split(";")[0].trim().toLowerCase();
  return ALLOWED_AUDIO_MIMES.has(base) ? base : null;
}

export function inferAudioMimeFromFilename(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.split("?")[0].split("#")[0].trim().toLowerCase();
  if (clean.endsWith(".ogg") || clean.endsWith(".oga") || clean.endsWith(".opus")) return "audio/ogg";
  if (clean.endsWith(".mp3")) return "audio/mpeg";
  if (clean.endsWith(".m4a")) return "audio/mp4";
  if (clean.endsWith(".wav")) return "audio/wav";
  if (clean.endsWith(".webm")) return "audio/webm";
  return null;
}

export function isAllowedDiscordAudioUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) return false;
    return DISCORD_AUDIO_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function sanitizeDiscordAudioRef(raw: unknown): AudioAttachmentRef | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const ref = raw as { url?: unknown; mimeType?: unknown; durationSeconds?: unknown };
  const mimeType = normalizeAudioMime(ref.mimeType);
  if (!mimeType || !isAllowedDiscordAudioUrl(ref.url)) return undefined;
  const durationSeconds = typeof ref.durationSeconds === "number" && Number.isFinite(ref.durationSeconds) && ref.durationSeconds > 0
    ? Math.trunc(ref.durationSeconds)
    : undefined;
  if (durationSeconds !== undefined && durationSeconds > MAX_AUDIO_DURATION_SECONDS) return undefined;
  return {
    url: ref.url,
    mimeType,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
  };
}

/** Verifies audio binary header magic bytes (OGG/Opus, MP3/ID3, WAV, M4A/MP4, WebM/EBML). */
export function detectAudioMagicMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 4) return null;
  // OGG ("OggS")
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return "audio/ogg";
  }
  // ID3v2 MP3 ("ID3") or raw MPEG frame sync (0xFF 0xE0..0xFF)
  if ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33)
    || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) {
    return "audio/mpeg";
  }
  // RIFF....WAVE
  if (bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) {
    return "audio/wav";
  }
  // ISO BMFF / MP4 / M4A (....ftyp)
  if (bytes.byteLength >= 8
    && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return "audio/mp4";
  }
  // EBML / WebM / Matroska (1A 45 DF A3)
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return "audio/webm";
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function readBoundedAudioBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = Number(response.headers.get("Content-Length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Audio exceeds maximum allowed byte size");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty audio body");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Audio exceeds maximum allowed byte size");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) throw new Error("Empty audio body");
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

async function resolveTelegramAudioUrl(
  fileId: string,
  botToken: string,
  fetcher: typeof fetch,
): Promise<string> {
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(fileId)) throw new Error("Invalid Telegram audio file_id");
  const res = await fetcher(`https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(AUDIO_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Telegram getFile HTTP ${res.status}`);
  }
  const metaBytes = await readBoundedAudioBytes(res, 64 * 1024);
  const data = JSON.parse(new TextDecoder().decode(metaBytes)) as { ok?: boolean; result?: { file_path?: string; file_size?: number } };
  const filePath = data?.result?.file_path;
  if (!data?.ok || typeof filePath !== "string" || !filePath || filePath.includes("..") || filePath.startsWith("/")) {
    throw new Error("Invalid Telegram audio file_path");
  }
  if (typeof data.result?.file_size === "number" && data.result.file_size > MAX_AUDIO_BYTES) {
    throw new Error("Telegram audio exceeds byte limit");
  }
  return `https://api.telegram.org/file/bot${botToken}/${filePath}`;
}

/**
 * Downloads validated Discord CDN or Telegram voice/audio with strict SSRF, magic-byte,
 * and 4 MiB bounds, then transcribes using Cloudflare Workers AI Whisper Turbo.
 */
export async function transcribeValidatedAudio(
  ref: AudioAttachmentRef,
  options: {
    ai?: WorkersAIBinding;
    fetcher?: typeof fetch;
    telegramBotToken?: string;
  } = {},
): Promise<string> {
  if (!options.ai) throw new Error("Workers AI binding not configured");
  if (ref.durationSeconds !== undefined && ref.durationSeconds > MAX_AUDIO_DURATION_SECONDS) {
    throw new Error("Audio exceeds duration limit");
  }
  const fetcher = options.fetcher ?? fetch;
  let targetUrl: string;
  if (ref.url) {
    if (!isAllowedDiscordAudioUrl(ref.url)) throw new Error("Disallowed audio host");
    targetUrl = ref.url;
  } else if (ref.telegramFileId && options.telegramBotToken) {
    targetUrl = await resolveTelegramAudioUrl(ref.telegramFileId, options.telegramBotToken, fetcher);
  } else {
    throw new Error("Missing audio source");
  }

  const response = await fetcher(targetUrl, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(AUDIO_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Audio fetch HTTP ${response.status}`);
  const bytes = await readBoundedAudioBytes(response, MAX_AUDIO_BYTES);
  if (!detectAudioMagicMime(bytes)) {
    throw new Error("Invalid audio magic signature");
  }

  const result = await options.ai.run(WHISPER_MODEL, {
    audio: bytesToBase64(bytes),
    task: "transcribe",
  }) as { text?: unknown } | null;

  const text = typeof result?.text === "string"
    ? result.text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_TRANSCRIPT_CHARS)
    : "";
  if (!text) throw new Error("Empty audio transcript");
  return text;
}
