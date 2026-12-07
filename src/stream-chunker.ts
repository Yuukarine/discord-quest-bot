import { decodeHtmlEntities, normalizeDiscordContent, splitDiscordContent } from "./discord-content";

export const DISCORD_MESSAGE_LIMIT = 2_000;
export const TELEGRAM_MESSAGE_LIMIT = 4_000;
export const MAX_PLATFORM_MESSAGE_LIMIT = 4_096;
export const DEFAULT_FLUSH_TARGET_CHARS = 1_800;
export const DEFAULT_MIN_TIMED_FLUSH_CHARS = 600;
export const DEFAULT_FLUSH_INTERVAL_MS = 4_000;
export const DEFAULT_HOLDBACK_CHARS = 128;
export const MAX_STREAM_CHUNKS = 35;
export const MAX_STREAM_OUTPUT_CHARS = 60_000;

export interface StreamChunkerOptions {
  limit?: number;
  flushTargetChars?: number;
  minTimedFlushChars?: number;
  flushIntervalMs?: number;
  holdbackChars?: number;
  maxChunks?: number;
  maxOutputChars?: number;
  now?: () => number;
}

export interface PushResult {
  chunks: string[];
  limitReached: boolean;
}

function findCleanBoundary(value: string, maxCut: number, minCut: number): number {
  const window = value.slice(0, maxCut + 1);
  const candidates = [
    window.lastIndexOf("\n\n"),
    window.lastIndexOf("\n"),
    Math.max(
      window.lastIndexOf(". "),
      window.lastIndexOf("! "),
      window.lastIndexOf("? "),
      window.lastIndexOf("… "),
    ) + 1,
    window.lastIndexOf(" "),
  ];
  for (const index of candidates) {
    if (index >= minCut && index <= maxCut) return index;
  }
  return -1;
}

function lastOpenFenceLanguage(text: string): string {
  const match = text.match(/```([^\n`]*)[^]*$/);
  const raw = match?.[1]?.trim() ?? "";
  return raw.slice(0, 32);
}

/**
 * Coalesces incremental SSE deltas into platform-sized chunks (Discord <= 2,000,
 * Telegram <= 4,000) without buffering the full response in RAM, preserving code
 * fences and keeping holdback tail to avoid splitting secrets across chunk boundaries.
 */
export class DiscordStreamChunker {
  private readonly limit: number;
  private readonly flushTargetChars: number;
  private readonly minTimedFlushChars: number;
  private readonly flushIntervalMs: number;
  private readonly holdbackChars: number;
  private readonly maxChunks: number;
  private readonly maxOutputChars: number;
  private readonly now: () => number;

  private pending = "";
  private lastFlushAt: number;
  private emitted = 0;
  private totalIngested = 0;
  private limitHit = false;

  constructor(options: StreamChunkerOptions = {}) {
    this.limit = Math.max(64, Math.min(MAX_PLATFORM_MESSAGE_LIMIT, options.limit ?? DISCORD_MESSAGE_LIMIT));
    this.holdbackChars = Math.max(0, Math.min(256, options.holdbackChars ?? DEFAULT_HOLDBACK_CHARS));
    const safeTarget = Math.max(32, this.limit - 40);
    const defaultTarget = this.limit > DISCORD_MESSAGE_LIMIT ? this.limit - 200 : DEFAULT_FLUSH_TARGET_CHARS;
    this.flushTargetChars = Math.min(safeTarget, Math.max(32, options.flushTargetChars ?? defaultTarget));
    this.minTimedFlushChars = Math.min(this.flushTargetChars, Math.max(1, options.minTimedFlushChars ?? DEFAULT_MIN_TIMED_FLUSH_CHARS));
    this.flushIntervalMs = Math.max(0, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    this.maxChunks = Math.max(1, options.maxChunks ?? MAX_STREAM_CHUNKS);
    this.maxOutputChars = Math.max(this.limit, options.maxOutputChars ?? MAX_STREAM_OUTPUT_CHARS);
    this.now = options.now ?? (() => Date.now());
    this.lastFlushAt = this.now();
  }

  get emittedCount(): number { return this.emitted; }
  get totalChars(): number { return this.totalIngested; }
  get hasPending(): boolean { return this.pending.trim().length > 0; }
  get reachedLimit(): boolean { return this.limitHit; }

  push(delta: string): PushResult {
    const chunks: string[] = [];
    if (this.limitHit || !delta) return { chunks, limitReached: this.limitHit };

    let normalized = delta.replace(/\r\n?/g, "\n");
    const remainingBudget = this.maxOutputChars - this.totalIngested;
    if (remainingBudget <= 0) {
      this.limitHit = true;
      return { chunks, limitReached: true };
    }
    if (normalized.length > remainingBudget) {
      normalized = normalized.slice(0, remainingBudget);
      this.limitHit = true;
    }
    this.totalIngested += normalized.length;
    this.pending += normalized;

    while (this.pending.length >= this.flushTargetChars) {
      if (this.emitted >= this.maxChunks) {
        this.pending = "";
        this.limitHit = true;
        return { chunks, limitReached: true };
      }
      const chunk = this.extractOne(false);
      if (!chunk) break;
      chunks.push(chunk);
    }

    if (!chunks.length && !this.limitHit && this.emitted < this.maxChunks
      && this.pending.length >= this.minTimedFlushChars
      && (this.now() - this.lastFlushAt) >= this.flushIntervalMs) {
      const chunk = this.extractTimed();
      if (chunk) chunks.push(chunk);
    }

    return { chunks, limitReached: this.limitHit };
  }

  flush(): string[] {
    const chunks: string[] = [];
    if (!this.pending.trim()) {
      this.pending = "";
      return chunks;
    }
    if (this.emitted >= this.maxChunks) {
      this.pending = "";
      this.limitHit = true;
      return chunks;
    }
    const finalText = normalizeDiscordContent(this.pending);
    this.pending = "";
    if (!finalText) return chunks;
    for (const part of splitDiscordContent(finalText, this.limit)) {
      if (!part) continue;
      if (this.emitted >= this.maxChunks) {
        this.limitHit = true;
        break;
      }
      chunks.push(part);
      this.emitted += 1;
      this.lastFlushAt = this.now();
    }
    return chunks;
  }

  private extractTimed(): string | null {
    // Keep holdback tail on timed flushes too so tokens/secrets are never cut in half mid-stream.
    const maxCut = Math.min(this.pending.length - Math.min(this.holdbackChars, Math.floor(this.pending.length / 4)), this.limit - 40);
    if (maxCut < this.minTimedFlushChars) return null;
    const minCut = Math.max(1, Math.floor(this.minTimedFlushChars * 0.6));
    const cut = findCleanBoundary(this.pending, maxCut, minCut);
    if (cut < minCut) return null;
    return this.commitCut(cut);
  }

  private extractOne(force: boolean): string | null {
    const maxFenceReserve = 40;
    const maxCut = Math.min(this.limit - maxFenceReserve, this.pending.length);
    const preferredMax = force
      ? maxCut
      : Math.max(Math.floor(maxCut / 2), Math.min(maxCut, this.pending.length - this.holdbackChars));
    const minCut = Math.max(1, Math.floor(preferredMax / 2));

    let cut = findCleanBoundary(this.pending, preferredMax, minCut);
    if (cut < 0) {
      cut = preferredMax;
    }
    if (cut <= 0) return null;
    return this.commitCut(cut);
  }

  private commitCut(cut: number): string | null {
    let rawChunk = this.pending.slice(0, cut);
    let rest = this.pending.slice(cut);

    const incompleteFence = rawChunk.match(/`{1,2}$/);
    if (incompleteFence && rest.startsWith("`")) {
      const shift = incompleteFence[0].length;
      if (cut > shift) {
        rawChunk = this.pending.slice(0, cut - shift);
        rest = this.pending.slice(cut - shift);
      }
    }
    const incompleteEntity = rawChunk.match(/&(?:#x?[\da-f]{0,8}|[a-z]{0,10})$/i);
    if (incompleteEntity && cut > incompleteEntity[0].length) {
      const shift = incompleteEntity[0].length;
      rawChunk = this.pending.slice(0, cut - shift);
      rest = this.pending.slice(cut - shift);
    }

    let chunk = decodeHtmlEntities(rawChunk)
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!chunk) {
      this.pending = rest.trimStart();
      return null;
    }

    let next = rest.trimStart();
    const fenceCount = chunk.match(/```/g)?.length ?? 0;
    if (fenceCount % 2 === 1) {
      const language = lastOpenFenceLanguage(chunk);
      const closing = "\n```";
      if (chunk.length + closing.length > this.limit) {
        const overflow = chunk.length + closing.length - this.limit;
        next = chunk.slice(chunk.length - overflow) + (next ? `\n${next}` : "");
        chunk = chunk.slice(0, chunk.length - overflow).trimEnd();
      }
      chunk += closing;
      next = `\`\`\`${language}\n${next}`;
    }

    if (chunk.length > this.limit) {
      const overflow = chunk.slice(this.limit);
      chunk = chunk.slice(0, this.limit);
      next = overflow + next;
    }

    this.pending = next;
    this.emitted += 1;
    this.lastFlushAt = this.now();
    return chunk;
  }
}
