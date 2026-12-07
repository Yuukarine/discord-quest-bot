import { redactSecrets, type SecretEnv } from "./safety";

export type BotPlatform = "discord" | "telegram";

/** Platform upload ceilings per single attachment (bytes). */
export const PLATFORM_MAX_FILE_BYTES: Record<BotPlatform, number> = {
  discord: 10 * 1024 * 1024,   // 10 MiB standard Discord bot upload limit
  telegram: 50 * 1024 * 1024,  // 50 MiB Telegram Bot API sendDocument limit
};

export const DEFAULT_CODE_FILE_MIN_LINES = 25;
export const DEFAULT_CODE_FILE_MIN_CHARS = 1_200;
export const MAX_CODE_ATTACHMENTS_PER_JOB = 5;

const LANG_EXT: Record<string, string> = {
  ts: "ts", typescript: "ts", tsx: "tsx",
  js: "js", javascript: "js", mjs: "mjs", cjs: "cjs", jsx: "jsx",
  py: "py", python: "py",
  sql: "sql",
  json: "json", jsonc: "json",
  sh: "sh", bash: "sh", zsh: "sh", shell: "sh",
  ps1: "ps1", powershell: "ps1",
  html: "html", htm: "html", css: "css", scss: "scss",
  xml: "xml", svg: "svg",
  yaml: "yml", yml: "yml", toml: "toml", ini: "ini",
  md: "md", markdown: "md",
  go: "go", rs: "rs", rust: "rs",
  c: "c", h: "h", cpp: "cpp", cxx: "cpp", cc: "cpp", "c++": "cpp", hpp: "hpp",
  cs: "cs", csharp: "cs",
  java: "java", kt: "kt", kotlin: "kt", swift: "swift",
  rb: "rb", ruby: "rb", php: "php", lua: "lua", dart: "dart",
  dockerfile: "Dockerfile", docker: "Dockerfile",
};

const encoder = new TextEncoder();

export interface CodeAttachment {
  filename: string;
  content: string;
  language: string;
  lineCount: number;
  byteLength: number;
  mimeType: string;
}

export interface CodeExtractionOptions {
  platform?: BotPlatform;
  maxFileBytes?: number;
  minLines?: number;
  minChars?: number;
  maxAttachments?: number;
  startIndex?: number;
  env?: SecretEnv;
}

export function extensionForLanguage(language: string): string {
  const key = language.trim().toLowerCase().replace(/[^a-z0-9+#-]/g, "");
  return LANG_EXT[key] ?? "txt";
}

export function makeSafeCodeFilename(index: number, language: string): string {
  const safeIndex = Math.max(1, Math.min(999, Math.trunc(index)));
  const ext = extensionForLanguage(language);
  if (ext === "Dockerfile") return `code-${safeIndex}.Dockerfile`;
  return `code-${safeIndex}.${ext}`;
}

export function platformFileByteLimit(platform: BotPlatform = "discord", override?: number): number {
  const platformMax = PLATFORM_MAX_FILE_BYTES[platform];
  if (override === undefined) return platformMax;
  return Math.max(256, Math.min(platformMax, Math.trunc(override)));
}

export function shouldExtractCodeBlock(
  code: string,
  minLines = DEFAULT_CODE_FILE_MIN_LINES,
  minChars = DEFAULT_CODE_FILE_MIN_CHARS,
): boolean {
  const trimmed = code.trim();
  if (!trimmed) return false;
  if (trimmed.length >= minChars) return true;
  const lineCount = trimmed.split("\n").length;
  return lineCount >= minLines;
}

export function buildCodeAttachment(
  code: string,
  language: string,
  index: number,
  options: Pick<CodeExtractionOptions, "platform" | "maxFileBytes" | "env"> = {},
): CodeAttachment | null {
  const platform = options.platform ?? "discord";
  const maxBytes = platformFileByteLimit(platform, options.maxFileBytes);
  const cleanCode = (options.env ? redactSecrets(code, options.env) : code).replace(/\r\n?/g, "\n").trimEnd() + "\n";
  const byteLength = encoder.encode(cleanCode).byteLength;
  if (byteLength <= 1 || byteLength > maxBytes) return null;
  const lineCount = cleanCode.trimEnd().split("\n").length;
  return {
    filename: makeSafeCodeFilename(index, language),
    content: cleanCode,
    language: language.trim().slice(0, 32),
    lineCount,
    byteLength,
    mimeType: "text/plain; charset=utf-8",
  };
}

/**
 * Extracts long fenced code blocks into platform-bounded attachments while leaving
 * short inline snippets untouched. Redacts secrets before creating attachments.
 */
export function extractCodeAttachments(
  text: string,
  options: CodeExtractionOptions = {},
): { text: string; attachments: CodeAttachment[]; skippedOversize: number } {
  const platform = options.platform ?? "discord";
  const maxBytes = platformFileByteLimit(platform, options.maxFileBytes);
  const minLines = options.minLines ?? DEFAULT_CODE_FILE_MIN_LINES;
  const minChars = options.minChars ?? DEFAULT_CODE_FILE_MIN_CHARS;
  const maxAttachments = Math.max(0, Math.min(MAX_CODE_ATTACHMENTS_PER_JOB, options.maxAttachments ?? MAX_CODE_ATTACHMENTS_PER_JOB));
  const attachments: CodeAttachment[] = [];
  let nextIndex = options.startIndex ?? 1;
  let totalBytes = 0;
  let skippedOversize = 0;

  const fenceRegex = /```([^\n`]*)\n([\s\S]*?)```/g;
  const replaced = text.replace(fenceRegex, (fullMatch, rawLang: string, rawCode: string) => {
    if (attachments.length >= maxAttachments) return fullMatch;
    if (!shouldExtractCodeBlock(rawCode, minLines, minChars)) return fullMatch;
    const attachment = buildCodeAttachment(rawCode, rawLang, nextIndex, {
      platform,
      maxFileBytes: maxBytes,
      env: options.env,
    });
    if (!attachment || totalBytes + attachment.byteLength > maxBytes) {
      skippedOversize += 1;
      return fullMatch;
    }
    attachments.push(attachment);
    totalBytes += attachment.byteLength;
    nextIndex += 1;
    return `📎 Mã nguồn đã đính kèm trong tệp \`${attachment.filename}\` (${attachment.lineCount} dòng).`;
  });

  return { text: replaced.trim(), attachments, skippedOversize };
}

export interface StreamingCodeSegment {
  text: string;
  attachments: CodeAttachment[];
  /** Text appearing after the last emitted attachment in this delta; must NOT be flushed with the attachment. */
  trailingText?: string;
}

/**
 * Incremental streaming extractor: flushes prose immediately while buffering an active
 * fenced code block until its closing ``` arrives. Long code blocks (>= minLines or >= minChars)
 * are emitted as secret-redacted file attachments; short snippets pass through inline.
 */
export class StreamingCodeFenceExtractor {
  private readonly platform: BotPlatform;
  private readonly maxBytes: number;
  private readonly minLines: number;
  private readonly minChars: number;
  private readonly maxAttachments: number;
  private readonly env?: SecretEnv;

  private outsideTail = "";
  private inFence = false;
  private fenceHeader = "";
  private fenceHeaderDone = false;
  private fenceBody = "";
  private emittedAttachments = 0;
  private totalAttachmentBytes = 0;

  constructor(options: CodeExtractionOptions = {}) {
    this.platform = options.platform ?? "discord";
    this.maxBytes = platformFileByteLimit(this.platform, options.maxFileBytes);
    this.minLines = options.minLines ?? DEFAULT_CODE_FILE_MIN_LINES;
    this.minChars = options.minChars ?? DEFAULT_CODE_FILE_MIN_CHARS;
    this.maxAttachments = Math.max(0, Math.min(MAX_CODE_ATTACHMENTS_PER_JOB, options.maxAttachments ?? MAX_CODE_ATTACHMENTS_PER_JOB));
    this.env = options.env;
  }

  push(delta: string): StreamingCodeSegment {
    if (!delta) return { text: "", attachments: [] };
    let input = delta.replace(/\r\n?/g, "\n");
    let outText = "";
    let trailingText = "";
    const outAttachments: CodeAttachment[] = [];

    const appendOut = (chunk: string) => {
      if (!chunk) return;
      if (outAttachments.length > 0) trailingText += chunk;
      else outText += chunk;
    };

    while (input.length > 0) {
      if (!this.inFence) {
        const combined = this.outsideTail + input;
        this.outsideTail = "";
        const openIdx = combined.indexOf("```");
        if (openIdx === -1) {
          // Hold back up to 2 trailing backticks in case ``` splits across SSE deltas.
          const trailing = combined.match(/`{1,2}$/)?.[0].length ?? 0;
          if (trailing > 0) {
            appendOut(combined.slice(0, combined.length - trailing));
            this.outsideTail = combined.slice(combined.length - trailing);
          } else {
            appendOut(combined);
          }
          break;
        }
        appendOut(combined.slice(0, openIdx));
        this.inFence = true;
        this.fenceHeader = "";
        this.fenceHeaderDone = false;
        this.fenceBody = "";
        input = combined.slice(openIdx + 3);
      } else if (!this.fenceHeaderDone) {
        const nl = input.indexOf("\n");
        if (nl === -1) {
          this.fenceHeader += input;
          if (this.fenceHeader.length > 64) {
            // Malformed header without newline; pass through inline.
            appendOut("```" + this.fenceHeader);
            this.inFence = false;
            this.fenceHeader = "";
          }
          break;
        }
        this.fenceHeader += input.slice(0, nl);
        this.fenceHeaderDone = true;
        input = input.slice(nl + 1);
      } else {
        const combined = this.fenceBody + input;
        const closeIdx = combined.indexOf("```");
        if (closeIdx === -1) {
          this.fenceBody = combined;
          // Guard RAM: if a single open fence exceeds platform limit, flush inline immediately.
          if (encoder.encode(this.fenceBody).byteLength > this.maxBytes) {
            appendOut(`\`\`\`${this.fenceHeader}\n${this.fenceBody}`);
            this.inFence = false;
            this.fenceHeader = "";
            this.fenceHeaderDone = false;
            this.fenceBody = "";
          }
          break;
        }
        const code = combined.slice(0, closeIdx);
        const rest = combined.slice(closeIdx + 3);
        const resolved = this.finalizeFence(code, true);
        if (resolved.attachment) {
          if (trailingText) {
            outText += trailingText;
            trailingText = "";
          }
          outText += resolved.text;
          outAttachments.push(resolved.attachment);
        } else {
          appendOut(resolved.text);
        }
        this.inFence = false;
        this.fenceHeader = "";
        this.fenceHeaderDone = false;
        this.fenceBody = "";
        input = rest;
      }
    }

    return trailingText
      ? { text: outText, attachments: outAttachments, trailingText }
      : { text: outText, attachments: outAttachments };
  }

  flush(): StreamingCodeSegment {
    let outText = this.outsideTail;
    this.outsideTail = "";
    const outAttachments: CodeAttachment[] = [];
    if (this.inFence) {
      if (!this.fenceHeaderDone) {
        outText += "```" + this.fenceHeader;
      } else {
        const resolved = this.finalizeFence(this.fenceBody, false);
        outText += resolved.text;
        if (resolved.attachment) outAttachments.push(resolved.attachment);
      }
      this.inFence = false;
      this.fenceHeader = "";
      this.fenceHeaderDone = false;
      this.fenceBody = "";
    }
    return { text: outText, attachments: outAttachments };
  }

  private finalizeFence(code: string, hadClosingFence: boolean): { text: string; attachment?: CodeAttachment } {
    if (this.emittedAttachments < this.maxAttachments && shouldExtractCodeBlock(code, this.minLines, this.minChars)) {
      const attachment = buildCodeAttachment(code, this.fenceHeader, this.emittedAttachments + 1, {
        platform: this.platform,
        maxFileBytes: this.maxBytes,
        env: this.env,
      });
      if (attachment && this.totalAttachmentBytes + attachment.byteLength <= this.maxBytes) {
        this.emittedAttachments += 1;
        this.totalAttachmentBytes += attachment.byteLength;
        return {
          text: `\n📎 Mã nguồn đã đính kèm trong tệp \`${attachment.filename}\` (${attachment.lineCount} dòng).\n`,
          attachment,
        };
      }
    }
    return {
      text: `\`\`\`${this.fenceHeader}\n${code}${hadClosingFence ? "```" : "\n```"}`,
    };
  }
}

