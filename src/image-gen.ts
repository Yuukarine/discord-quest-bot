import { detectImageMagicMime } from "./vision";
import type { WorkersAIBinding } from "./voice";

export const FLUX_IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
export const MAX_GENERATED_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_IMAGE_PROMPT_CHARS = 500;

export interface BinaryAttachment {
  filename: string;
  bytes: Uint8Array;
  mimeType: string;
  byteLength: number;
  caption?: string;
}

/**
 * Detects explicit user intent asking the bot to generate/draw an image in natural chat.
 * Intentionally excludes code/diagram requests (mermaid, ascii, svg, html, chart) so normal chat stays streamed.
 */
export function isImageGenerationIntent(prompt: string): boolean {
  const clean = prompt.trim();
  if (!clean || clean.length > 1000) return false;
  if (/\b(?:mermaid|ascii|plantuml|graphviz|svg|html|css|canvas|matplotlib|chart\.js|code|script)\b/i.test(clean)) {
    return false;
  }
  if (/(?:sơ\s*đồ|biểu\s*đồ|đồ\s*thị|lưu\s*đồ|kiến\s*trúc|bảng\s*tính)/i.test(clean)) {
    return false;
  }
  return /(?:^|[\s,.:;!?])(?:vẽ\s+(?:giúp|cho|hộ|một|1|ảnh|hình|tranh|bức|con|cô|anh|chú|cảnh|phong\s+cảnh|nhân\s+vật|logo|avatar|poster|banner|chibi|anime|người)|tạo\s+(?:giúp\s+|cho\s+|hộ\s+)?(?:một\s+|1\s+)?(?:bức\s+)?(?:hình\s+)?(?:ảnh|tranh|avatar|logo|poster|banner)|sinh\s+ảnh|vẽ\s+tranh|draw\s+(?:me\s+)?(?:a|an|the)?\s*\S+|generate\s+(?:an?\s+)?(?:image|picture|photo|illustration|art)|create\s+(?:an?\s+)?(?:image|picture|illustration|artwork)|make\s+(?:me\s+)?(?:an?\s+)?(?:image|picture))/i.test(clean);
}

export function sanitizeImagePrompt(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_IMAGE_PROMPT_CHARS);
}

/**
 * Extracts and removes a single `[[GENERATE_IMAGE: ...]]` directive emitted by the LLM.
 */
export function extractGenerateImageDirective(text: string): { cleanText: string; imagePrompt?: string } {
  const match = text.match(/\[\[GENERATE_IMAGE:\s*([^\]]{4,600})\]\]/i);
  if (!match) return { cleanText: text };
  const imagePrompt = sanitizeImagePrompt(match[1]);
  const cleanText = text.replace(/\[\[GENERATE_IMAGE:[^\]]*\]\]/gi, "").replace(/\n{3,}/g, "\n\n").trim();
  return {
    cleanText,
    ...(imagePrompt.length >= 4 ? { imagePrompt } : {}),
  };
}

function base64ToBytes(b64: string): Uint8Array {
  const stripped = b64.includes(",") ? b64.slice(b64.indexOf(",") + 1) : b64;
  const bin = atob(stripped.trim());
  if (bin.length > MAX_GENERATED_IMAGE_BYTES) {
    throw new Error("Generated image exceeds maximum byte limit");
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function readBoundedImageStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_GENERATED_IMAGE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Generated image stream exceeds maximum byte limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Generates an image using Cloudflare Workers AI Flux 1 Schnell and validates the output magic bytes.
 */
export async function generateImageWithWorkersAI(
  rawPrompt: string,
  ai: WorkersAIBinding | undefined,
  options: { steps?: number; caption?: string } = {},
): Promise<BinaryAttachment> {
  if (!ai) throw new Error("Workers AI binding not configured");
  const prompt = sanitizeImagePrompt(rawPrompt);
  if (prompt.length < 3) throw new Error("Image prompt is too short");
  const steps = Math.max(1, Math.min(8, Math.trunc(options.steps ?? 4)));

  const rawResult = await ai.run(FLUX_IMAGE_MODEL, { prompt, steps });
  let bytes: Uint8Array;
  if (rawResult instanceof Uint8Array) {
    bytes = rawResult;
  } else if (rawResult instanceof ArrayBuffer) {
    bytes = new Uint8Array(rawResult);
  } else if (rawResult && typeof (rawResult as ReadableStream<Uint8Array>).getReader === "function") {
    bytes = await readBoundedImageStream(rawResult as ReadableStream<Uint8Array>);
  } else if (rawResult && typeof rawResult === "object" && typeof (rawResult as { image?: unknown }).image === "string") {
    bytes = base64ToBytes((rawResult as { image: string }).image);
  } else {
    throw new Error("Unsupported Workers AI image output shape");
  }

  if (bytes.byteLength === 0 || bytes.byteLength > MAX_GENERATED_IMAGE_BYTES) {
    throw new Error("Generated image has invalid byte length");
  }
  const mimeType = detectImageMagicMime(bytes);
  if (!mimeType) {
    throw new Error("Generated output failed image magic-byte check");
  }
  const ext = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
  return {
    filename: `yuuka-image.${ext}`,
    bytes,
    mimeType,
    byteLength: bytes.byteLength,
    ...(options.caption ? { caption: options.caption.slice(0, 900) } : {}),
  };
}
