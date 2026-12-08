import { validGatewaySecret } from "./secret-policy.mjs";
import { Client, Events, GatewayIntentBits, Options, Partials } from "discord.js";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import {
  extractMentionPrompt,
  extractWakeWordPrompt,
  shouldIgnoreDiscordMessage,
  signGatewayRequest,
} from "./gateway-core.mjs";

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];
const MAX_PENDING_DELIVERIES = 50;
const MAX_IMAGES_PER_MESSAGE = 3;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_IMAGE_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const ALLOWED_AUDIO_MIMES = new Set([
  "audio/ogg", "audio/opus", "audio/mpeg", "audio/mp3", "audio/mp4",
  "audio/m4a", "audio/x-m4a", "audio/wav", "audio/x-wav", "audio/webm",
]);
const SNOWFLAKE_RE = /^\d{1,20}$/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (event, details = {}) => console.log(JSON.stringify({ component: "gateway", event, ...details }));

function isPrivateOrLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) return true;
  if (/^127\.|^10\.|^0\.|^169\.254\.|^192\.168\./.test(host)) return true;
  const m = host.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  if (host === "::1" || host === "::" || /^(?:fe80|fc|fd)/i.test(host)) return true;
  return false;
}

export function sanitizeSpeakerName(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\r\n\t\[\]<>@#`]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32);
}

/**
 * Strips the bot's own mention(s) and resolves other `<@id>` mentions in-place to `@SafeName`
 * so multi-user questions keep their grammar without leaking raw IDs or trigger pings.
 */
export function resolveInPlaceMentions(content, botUserId, mentionedUsers) {
  if (typeof content !== "string") return "";
  const escapedBot = String(botUserId ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const withoutBot = escapedBot
    ? content.replace(new RegExp(`<@!?${escapedBot}>`, "g"), " ")
    : content;

  const lookup = (id) => {
    if (!mentionedUsers) return null;
    if (typeof mentionedUsers.get === "function") return mentionedUsers.get(id) ?? null;
    if (Array.isArray(mentionedUsers)) return mentionedUsers.find(u => u && String(u.id) === id) ?? null;
    if (typeof mentionedUsers === "object" && id in mentionedUsers) return mentionedUsers[id];
    return null;
  };

  const resolved = withoutBot.replace(/<@!?(\d{1,20})>/g, (_m, id) => {
    const user = lookup(id);
    let safe = sanitizeSpeakerName(user?.displayName || user?.globalName || user?.username || "");
    if (!safe || /^(?:everyone|here)$/i.test(safe)) safe = `u:${id.slice(-4)}`;
    return `@${safe}`;
  });
  return resolved.replace(/[ \t]{2,}/g, " ").trim();
}

const MAX_FILES_PER_MESSAGE = 3;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const SUPPORTED_DOC_EXTENSIONS = new Set([
  "zip", "docx", "xlsx", "pptx", "odt", "epub", "pdf",
  "txt", "md", "markdown", "rst", "adoc", "tex",
  "json", "jsonc", "jsonl", "ndjson", "csv", "tsv",
  "xml", "svg", "html", "htm", "xhtml", "css", "scss", "sass", "less",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "properties", "env", "log",
  "sql", "graphql", "gql", "proto", "diff", "patch",
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx",
  "py", "pyi", "go", "rs", "c", "h", "cpp", "cc", "cxx", "hpp", "hh",
  "cs", "java", "kt", "kts", "scala", "swift", "m", "mm",
  "rb", "php", "lua", "dart", "r", "jl", "ex", "exs", "erl", "hrl",
  "hs", "ml", "mli", "clj", "cljs", "zig", "nim", "v", "sol",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "bat", "cmd",
  "vue", "svelte", "astro", "prisma", "tf", "tfvars", "hcl", "nix",
  "gradle", "cmake", "mk", "lock",
]);
const EXTENSIONLESS_DOC_NAMES = new Set([
  "dockerfile", "makefile", "rakefile", "gemfile", "procfile", "justfile",
  "readme", "license", "licence", "changelog", "contributing", "authors",
  "gitignore", "gitattributes", "dockerignore", "editorconfig", "npmrc", "nvmrc",
]);
const SUPPORTED_DOC_MIMES = new Set([
  "application/zip", "application/x-zip-compressed", "application/x-zip", "multipart/x-zip",
  "application/pdf", "application/x-pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/json", "application/ld+json", "application/xml", "application/xhtml+xml",
  "application/javascript", "application/x-javascript", "application/ecmascript",
  "application/typescript", "application/x-yaml", "application/yaml", "application/toml",
  "application/sql", "application/x-sql", "application/x-sh", "application/x-shellscript",
  "application/x-python-code", "application/csv", "application/x-httpd-php", "image/svg+xml",
]);

function inferImageMimeFromPath(value) {
  if (typeof value !== "string") return "";
  const clean = value.split("?")[0].split("#")[0].trim().toLowerCase();
  if (clean.endsWith(".png")) return "image/png";
  if (clean.endsWith(".jpg") || clean.endsWith(".jpeg")) return "image/jpeg";
  if (clean.endsWith(".webp")) return "image/webp";
  if (clean.endsWith(".gif")) return "image/gif";
  return "";
}

function inferAudioMimeFromPath(value) {
  if (typeof value !== "string") return "";
  const clean = value.split("?")[0].split("#")[0].trim().toLowerCase();
  if (clean.endsWith(".ogg") || clean.endsWith(".oga") || clean.endsWith(".opus")) return "audio/ogg";
  if (clean.endsWith(".mp3")) return "audio/mpeg";
  if (clean.endsWith(".m4a")) return "audio/mp4";
  if (clean.endsWith(".wav")) return "audio/wav";
  if (clean.endsWith(".webm")) return "audio/webm";
  return "";
}

function isAllowedDiscordCdnUrl(url) {
  if (typeof url !== "string" || !url || url.length > 2048) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) return false;
    return ALLOWED_IMAGE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function extractDiscordImageRefs(attachments, embeds) {
  const out = [];
  const seen = new Set();
  const pushImg = (url, mimeType) => {
    if (out.length >= MAX_IMAGES_PER_MESSAGE || !ALLOWED_IMAGE_MIMES.has(mimeType)) return;
    if (!isAllowedDiscordCdnUrl(url) || seen.has(url)) return;
    seen.add(url);
    out.push({ url, mimeType });
  };
  if (attachments) {
    const list = typeof attachments.values === "function" ? [...attachments.values()] : Array.isArray(attachments) ? attachments : [];
    for (const item of list) {
      if (out.length >= MAX_IMAGES_PER_MESSAGE) break;
      if (!item || typeof item !== "object") continue;
      if (typeof item.size === "number" && item.size > MAX_IMAGE_BYTES) continue;
      const url = typeof item.url === "string" ? item.url : "";
      const rawMime = typeof item.contentType === "string" ? item.contentType.split(";")[0].trim().toLowerCase() : "";
      const normalized = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
      const mimeType = normalized || inferImageMimeFromPath(item.name || url);
      pushImg(url, mimeType);
    }
  }
  if (Array.isArray(embeds) && out.length < MAX_IMAGES_PER_MESSAGE) {
    for (const embed of embeds) {
      if (out.length >= MAX_IMAGES_PER_MESSAGE || !embed || typeof embed !== "object") continue;
      for (const candidate of [embed.image?.url, embed.thumbnail?.url]) {
        if (typeof candidate !== "string") continue;
        const mimeType = inferImageMimeFromPath(candidate);
        if (mimeType) pushImg(candidate, mimeType);
      }
    }
  }
  return out;
}

export function extractDiscordFileRefs(attachments) {
  if (!attachments) return [];
  const list = typeof attachments.values === "function" ? [...attachments.values()] : Array.isArray(attachments) ? attachments : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (out.length >= MAX_FILES_PER_MESSAGE) break;
    if (!item || typeof item !== "object") continue;
    if (typeof item.size === "number" && item.size > MAX_FILE_BYTES) continue;
    const url = typeof item.url === "string" ? item.url : "";
    if (!isAllowedDiscordCdnUrl(url) || seen.has(url)) continue;
    const rawMime = typeof item.contentType === "string" ? item.contentType.split(";")[0].trim().toLowerCase() : "";
    if ((rawMime.startsWith("image/") && rawMime !== "image/svg+xml") || rawMime.startsWith("audio/") || rawMime.startsWith("video/")) {
      continue;
    }
    const rawName = typeof item.name === "string" && item.name.trim()
      ? item.name.trim()
      : (url.split("?")[0].split("/").pop() || "attachment.txt");
    const safeName = rawName.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_").slice(0, 128) || "attachment.txt";
    if (inferAudioMimeFromPath(safeName)) continue;
    const lowerName = safeName.toLowerCase();
    const dot = lowerName.lastIndexOf(".");
    const ext = dot > 0 && dot < lowerName.length - 1 ? lowerName.slice(dot + 1) : "";
    const supported = rawMime.startsWith("text/")
      || SUPPORTED_DOC_MIMES.has(rawMime)
      || (ext && SUPPORTED_DOC_EXTENSIONS.has(ext))
      || EXTENSIONLESS_DOC_NAMES.has(lowerName.replace(/^\./, ""));
    if (!supported) continue;
    seen.add(url);
    out.push({
      url,
      filename: safeName,
      ...(rawMime ? { mimeType: rawMime } : {}),
      ...(typeof item.size === "number" && Number.isFinite(item.size) ? { size: Math.trunc(item.size) } : {}),
    });
  }
  return out;
}

export function extractDiscordAudioRef(attachments) {
  if (!attachments) return undefined;
  const list = typeof attachments.values === "function" ? [...attachments.values()] : Array.isArray(attachments) ? attachments : [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const url = typeof item.url === "string" ? item.url : "";
    const rawMime = typeof item.contentType === "string" ? item.contentType.split(";")[0].trim().toLowerCase() : "";
    const mimeType = ALLOWED_AUDIO_MIMES.has(rawMime) ? rawMime : inferAudioMimeFromPath(item.name || url);
    if (!mimeType || !ALLOWED_AUDIO_MIMES.has(mimeType)) continue;
    if (typeof item.size === "number" && item.size > MAX_IMAGE_BYTES) continue;
    if (!isAllowedDiscordCdnUrl(url)) continue;
    const durationSeconds = typeof item.duration === "number" && Number.isFinite(item.duration) && item.duration > 0
      ? Math.trunc(item.duration)
      : undefined;
    if (durationSeconds !== undefined && durationSeconds > 180) continue;
    return { url, mimeType, ...(durationSeconds ? { durationSeconds } : {}) };
  }
  return undefined;
}

export function extractDiscordUnsupportedNotice(attachments, handledUrls) {
  if (!attachments) return "";
  const list = typeof attachments.values === "function" ? [...attachments.values()] : Array.isArray(attachments) ? attachments : [];
  const notes = [];
  for (const item of list) {
    if (notes.length >= 3 || !item || typeof item !== "object") continue;
    const url = typeof item.url === "string" ? item.url : "";
    if (url && handledUrls.has(url)) continue;
    const rawName = typeof item.name === "string" && item.name.trim()
      ? item.name.trim()
      : (url.split("?")[0].split("/").pop() || "file");
    const safeName = rawName.replace(/[\u0000-\u001f\u007f<>:"/\\|?*[\]]/g, "_").slice(0, 64) || "file";
    const rawMime = typeof item.contentType === "string" ? item.contentType.split(";")[0].trim().toLowerCase().slice(0, 48) : "";
    const oversize = typeof item.size === "number" && item.size > MAX_FILE_BYTES;
    notes.push(oversize ? `${safeName} (vượt giới hạn 5 MB)` : `${safeName}${rawMime ? ` (${rawMime})` : ""}`);
  }
  return notes.length
    ? `[Tệp đính kèm chưa hỗ trợ đọc trực tiếp: ${notes.join(", ")}. Hiện bot hỗ trợ ảnh, văn bản/code, PDF, Word/Excel/PowerPoint, ZIP và âm thanh/thoại <= 5 MB.]`
    : "";
}

export const loadDevVars = (env, devVarsPath = join(dirname(fileURLToPath(import.meta.url)), "..", ".dev.vars")) => {
  try {
    for (const line of readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
      if (match && env[match[1]] === undefined) env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
};

export const sendTyping = async (channelId, token, fetcher = fetch) => {
  if (!SNOWFLAKE_RE.test(String(channelId ?? ""))) return;
  try {
    const res = await fetcher(`https://discord.com/api/v10/channels/${channelId}/typing`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bot ${token}` },
    });
    await res?.body?.cancel?.().catch?.(() => undefined);
  } catch { /* best effort */ }
};

export const deliverToWorker = async ({ body, workerUrl, sharedSecret, fetcher = fetch, wait = sleep }) => {
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const timestamp = String(Math.floor(Date.now() / 1_000));
      const response = await fetcher(new URL("/gateway/messages", workerUrl), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gateway-Timestamp": timestamp,
          "X-Gateway-Signature": signGatewayRequest(sharedSecret, timestamp, body),
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      await response?.body?.cancel?.().catch?.(() => undefined);
      const category = response.status === 202 ? "success"
        : response.status === 409 ? "duplicate"
          : response.status === 401 || response.status === 403 ? "auth_failure"
            : response.status === 429 || response.status >= 500 ? "retryable_failure"
              : "request_failure";
      log("worker_delivery", { status: response.status, category, attempt: attempt + 1 });
      if (category === "success" || category === "duplicate") return category;
      if (category !== "retryable_failure" || attempt === RETRY_DELAYS_MS.length) throw new Error(category);
    } catch (error) {
      if (attempt === RETRY_DELAYS_MS.length || error?.message === "auth_failure" || error?.message === "request_failure") throw error;
      if (error?.message !== "retryable_failure") {
        log("worker_delivery", { category: "network_failure", attempt: attempt + 1 });
      }
    }
    await wait(RETRY_DELAYS_MS[attempt]);
  }
  throw new Error("retryable_failure");
};

export const fetchGatewayBootstrap = async ({ workerUrl, sharedSecret, fetcher = fetch }) => {
  const body = JSON.stringify({ kind: "gateway_bootstrap" });
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const response = await fetcher(new URL("/gateway/bootstrap", workerUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Gateway-Timestamp": timestamp,
      "X-Gateway-Signature": signGatewayRequest(sharedSecret, timestamp, body),
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) {
    await response?.body?.cancel?.().catch?.(() => undefined);
    throw new Error(`bootstrap_http_${response.status}`);
  }
  const data = await response.json();
  if (!data || typeof data.url !== "string" || !data.url.startsWith("wss://")) {
    throw new Error("bootstrap_invalid_payload");
  }
  return data;
};

export function extractDiscordTargets(message, botUserId) {
  const seenIds = new Set();
  const targets = [];
  const addTarget = (user, source) => {
    if (!user || !SNOWFLAKE_RE.test(String(user.id ?? ""))) return;
    const id = String(user.id);
    if (id === String(botUserId) || seenIds.has(id) || targets.length >= 10) return;
    seenIds.add(id);
    const username = sanitizeSpeakerName(user.username || "");
    const displayName = sanitizeSpeakerName(user.displayName || user.globalName || "");
    targets.push({
      id,
      ...(username ? { username } : {}),
      ...(displayName ? { displayName } : {}),
      source,
    });
  };
  const mentioned = message?.mentions?.users;
  const list = mentioned
    ? (typeof mentioned.values === "function" ? [...mentioned.values()] : Array.isArray(mentioned) ? mentioned : Object.values(mentioned))
    : [];
  for (const user of list) addTarget(user, "mention");
  if (message?.mentions?.repliedUser) addTarget(message.mentions.repliedUser, "reply");
  return targets;
}

export const deliverAntiSpamToWorker = async ({ body, workerUrl, sharedSecret, fetcher = fetch }) => {
  try {
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const response = await fetcher(new URL("/gateway/antispam", workerUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gateway-Timestamp": timestamp,
        "X-Gateway-Signature": signGatewayRequest(sharedSecret, timestamp, body),
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    await response?.body?.cancel?.().catch?.(() => undefined);
  } catch { /* best effort */ }
};

export const gatewayClientOptions = (env = {}) => {
  const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages];
  if (env?.ENABLE_MESSAGE_CONTENT_INTENT === "1") {
    intents.push(GatewayIntentBits.MessageContent);
  }
  return {
    intents,
    partials: [Partials.Channel],
    // The Gateway is transport only. Do not keep server history in Node memory.
    makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 }),
    allowedMentions: { parse: [] },
  };
};

// Disabled by default so Render Free shared-IP Cloudflare 429 Retry-After waits (often 3-10m)
// complete cleanly without killing the process into a 502 crash loop. Set GATEWAY_LOGIN_TIMEOUT_MS > 0 to enforce a hard cutoff.
export const DEFAULT_LOGIN_TIMEOUT_MS = 0;

export const startGateway = (env = process.env, {
  createClient = (options) => new Client(options),
  deliver = deliverToWorker,
  deliverAntiSpam = deliverAntiSpamToWorker,
  bootstrap = fetchGatewayBootstrap,
  typing = sendTyping,
  processSignals = process,
  loginTimeoutMs,
} = {}) => {
  loadDevVars(env);
  const token = env.DISCORD_BOT_TOKEN;
  const botUserId = env.DISCORD_BOT_USER_ID;
  const workerUrl = env.STAGING_WORKER_URL;
  const sharedSecret = env.GATEWAY_SHARED_SECRET;
  if (!token || !botUserId || !workerUrl || !sharedSecret) throw new Error("Missing gateway staging configuration");
  if (!validGatewaySecret(sharedSecret)) throw new Error("GATEWAY_SHARED_SECRET must have at least 32 characters, no whitespace and no placeholder value");
  const upstream = new URL(workerUrl);
  if (upstream.protocol !== "https:" || upstream.username || upstream.password || upstream.search || upstream.hash
    || isPrivateOrLoopbackHost(upstream.hostname)) {
    throw new Error("STAGING_WORKER_URL must be HTTPS without credentials, query or fragment");
  }
  const rawTimeout = loginTimeoutMs ?? (env.GATEWAY_LOGIN_TIMEOUT_MS !== undefined ? Number(env.GATEWAY_LOGIN_TIMEOUT_MS) : DEFAULT_LOGIN_TIMEOUT_MS);
  const effectiveLoginTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? Math.trunc(rawTimeout) : DEFAULT_LOGIN_TIMEOUT_MS;
  if (env.GATEWAY_VALIDATE_ONLY === "1") {
    log("runtime_validated", { node: process.versions.node });
    return { ready: Promise.resolve(), isReady: () => false, async shutdown() {} };
  }

  const client = createClient(gatewayClientOptions(env));
  const seen = new Set();
  const pending = new Set();
  const typingTimers = new Set();
  const loginStartedAt = Date.now();
  let stopped = false;
  let verified = false;
  let loginWatchdog = null;
  let loginProgressTimer = null;
  let shutdownPromise;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  // CLI failures are logged with a fixed category, not token-containing SDK errors.
  ready.catch(() => undefined);

  const clearLoginWatchdog = () => {
    if (loginWatchdog !== null) {
      clearTimeout(loginWatchdog);
      loginWatchdog = null;
    }
    if (loginProgressTimer !== null) {
      clearInterval(loginProgressTimer);
      loginProgressTimer = null;
    }
  };

  const onReady = () => {
    if (stopped) return;
    clearLoginWatchdog();
    if (client.user?.id !== botUserId) {
      log("startup_failure", { category: "bot_identity_mismatch" });
      rejectReady(new Error("DISCORD_BOT_USER_ID does not match the authenticated bot"));
      void shutdown();
      return;
    }
    verified = true;
    log("READY", { login_ms: Date.now() - loginStartedAt });
    resolveReady();
  };
  const onMessage = (message) => {
    if (stopped || !verified || !message?.id || !message.channelId || !message.author?.id) return;
    const normalized = {
      id: message.id, channel_id: message.channelId, guild_id: message.guildId || undefined,
      content: message.content, author: message.author, webhook_id: message.webhookId || undefined,
    };
    if (message.system || shouldIgnoreDiscordMessage(normalized, botUserId) || typeof message.content !== "string") return;
    const isDirectReplyToBot = Boolean(message.guildId && String(message.mentions?.repliedUser?.id ?? "") === botUserId);
    const mentionPrompt = message.guildId ? extractMentionPrompt(message.content, botUserId) : message.content.trim();
    const wakeWordPrompt = message.guildId && mentionPrompt === null && !isDirectReplyToBot
      ? extractWakeWordPrompt(message.content)
      : null;
    const isWakeWordTrigger = wakeWordPrompt !== null;
    const triggered = !message.guildId || mentionPrompt !== null || isDirectReplyToBot || isWakeWordTrigger;
    if (!triggered) {
      if (env.ENABLE_MESSAGE_CONTENT_INTENT === "1" && message.guildId && message.content.trim() && pending.size < MAX_PENDING_DELIVERIES && !seen.has(message.id)) {
        seen.add(message.id);
        if (seen.size > 1_000) seen.delete(seen.values().next().value);
        const spamTask = deliverAntiSpam({
          body: JSON.stringify({
            messageId: message.id,
            channelId: message.channelId,
            guildId: message.guildId,
            userId: message.author.id,
            text: message.content.slice(0, 2000),
          }),
          workerUrl,
          sharedSecret,
        });
        pending.add(spamTask);
        void Promise.resolve(spamTask).finally(() => pending.delete(spamTask));
      }
      return;
    }
    if (seen.has(message.id)) return;
    const resolvedGuildText = message.guildId
      ? resolveInPlaceMentions(message.content, botUserId, message.mentions?.users)
      : message.content.trim();
    const rawPrompt = isWakeWordTrigger
      ? (extractWakeWordPrompt(resolvedGuildText) ?? "")
      : resolvedGuildText;
    const ownImages = extractDiscordImageRefs(message.attachments, message.embeds);
    const ownFiles = extractDiscordFileRefs(message.attachments);
    const ownAudio = extractDiscordAudioRef(message.attachments);
    const ownHandledUrls = new Set([
      ...ownImages.map(i => i.url),
      ...ownFiles.map(f => f.url),
      ...(ownAudio?.url ? [ownAudio.url] : []),
    ]);
    const ownUnsupportedNotice = extractDiscordUnsupportedNotice(message.attachments, ownHandledUrls);
    const replyToMessageId = SNOWFLAKE_RE.test(String(message.reference?.messageId ?? ""))
      ? String(message.reference.messageId)
      : undefined;
    const canInspectReply = Boolean(replyToMessageId && typeof message.fetchReference === "function");
    const immediatePrompt = rawPrompt
      || (ownAudio ? "Nghe và trả lời tin nhắn thoại này giúp mình." : "")
      || (ownFiles.length ? "Đọc và phân tích nội dung tệp đính kèm này giúp mình." : "")
      || (ownImages.length ? "Mô tả hoặc phân tích hình ảnh này giúp mình." : "")
      || (ownUnsupportedNotice ? "Kiểm tra tệp đính kèm này giúp mình." : "")
      || (isWakeWordTrigger ? message.content.trim() : "");
    if ((!immediatePrompt && !canInspectReply) || immediatePrompt.length > 4000) return;
    if (pending.size >= MAX_PENDING_DELIVERIES) {
      log("request_dropped", { category: "gateway_overloaded" });
      return;
    }
    const isThread = Boolean(message.channel?.isThread?.() || [10, 11, 12].includes(message.channel?.type));
    const speakerName = sanitizeSpeakerName(
      message.member?.displayName || message.author?.globalName || message.author?.username || "",
    );
    const senderUsername = sanitizeSpeakerName(message.author?.username || "");
    const targets = message.guildId ? extractDiscordTargets(message, botUserId) : [];
    seen.add(message.id);
    // Keep only replay IDs, never prompt/output history. Worker is the durable dedupe authority.
    if (seen.size > 1_000) seen.delete(seen.values().next().value);
    const task = (async () => {
      const gatewayStartedAt = Date.now();
      const send = () => typing(message.channelId, token);
      // Typing is cosmetic and must not block forwarding/authorization in the Worker.
      void Promise.resolve().then(send).catch(() => undefined);
      const timer = setInterval(() => { void Promise.resolve().then(send).catch(() => undefined); }, 8_000);
      typingTimers.add(timer);
      try {
        let images = ownImages;
        let files = ownFiles;
        let audio = ownAudio;
        let replyContextText;
        let refUnsupportedNotice = "";
        if (canInspectReply) {
          const refMsg = await message.fetchReference().catch(() => null);
          if (refMsg) {
            if (images.length < MAX_IMAGES_PER_MESSAGE) {
              const seenImg = new Set(images.map(i => i.url));
              const refImgs = extractDiscordImageRefs(refMsg.attachments, refMsg.embeds);
              for (const img of refImgs) {
                if (images.length >= MAX_IMAGES_PER_MESSAGE) break;
                if (!seenImg.has(img.url)) {
                  seenImg.add(img.url);
                  images = [...images, img];
                }
              }
            }
            if (files.length < MAX_FILES_PER_MESSAGE) {
              const seenFiles = new Set(files.map(f => f.url));
              const refFiles = extractDiscordFileRefs(refMsg.attachments);
              for (const f of refFiles) {
                if (files.length >= MAX_FILES_PER_MESSAGE) break;
                if (!seenFiles.has(f.url)) {
                  seenFiles.add(f.url);
                  files = [...files, f];
                }
              }
            }
            if (!audio) {
              audio = extractDiscordAudioRef(refMsg.attachments);
            }
            const refHandledUrls = new Set([
              ...images.map(i => i.url),
              ...files.map(f => f.url),
              ...(audio?.url ? [audio.url] : []),
            ]);
            refUnsupportedNotice = extractDiscordUnsupportedNotice(refMsg.attachments, refHandledUrls);
            if (typeof refMsg.content === "string" && refMsg.content.trim() && String(refMsg.author?.id ?? "") !== botUserId) {
              const refAuthor = sanitizeSpeakerName(refMsg.member?.displayName || refMsg.author?.globalName || refMsg.author?.username || "");
              const cleanRef = refMsg.content.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim().slice(0, 1100);
              if (cleanRef) {
                replyContextText = refAuthor ? `${refAuthor}: ${cleanRef}` : cleanRef;
              }
            }
          }
        }
        const unsupportedNote = ownUnsupportedNotice || refUnsupportedNotice;
        if (unsupportedNote) {
          replyContextText = replyContextText
            ? `${replyContextText}\n${unsupportedNote}`.slice(0, 1200)
            : unsupportedNote;
        }
        const prompt = rawPrompt
          || (audio ? "Nghe và trả lời tin nhắn thoại này giúp mình." : "")
          || (files.length ? "Đọc và phân tích nội dung tệp đính kèm này giúp mình." : "")
          || (images.length ? "Mô tả hoặc phân tích hình ảnh này giúp mình." : "")
          || (unsupportedNote ? "Kiểm tra tệp đính kèm này giúp mình." : "")
          || (replyContextText ? "Phân tích và trả lời nội dung tin nhắn được reply giúp mình." : "")
          || (isWakeWordTrigger ? message.content.trim() : "");
        if (!prompt || prompt.length > 4000) return;
        const payload = {
          messageId: message.id,
          channelId: message.channelId,
          prompt,
          guildId: normalized.guild_id,
          userId: message.author.id,
          gatewayStartedAt,
          ...(images.length ? { images } : {}),
          ...(files.length ? { files } : {}),
          ...(audio ? { audio } : {}),
          ...(replyContextText ? { replyContextText } : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(isThread ? { isThread: true } : {}),
          ...(speakerName ? { speakerName } : {}),
          ...(senderUsername ? { senderUsername } : {}),
          ...(targets.length ? { targets } : {}),
        };
        const body = JSON.stringify(payload);
        await deliver({ body, workerUrl, sharedSecret });
        log("request_complete", { gateway_ms: Date.now() - gatewayStartedAt });
      } catch {
        seen.delete(message.id);
        log("request_failure", { category: "worker_delivery_failed" });
      } finally {
        clearInterval(timer);
        typingTimers.delete(timer);
      }
    })();
    pending.add(task);
    void task.finally(() => pending.delete(task));
  };
  const onError = () => log("client_error", { category: "discord_client_error" });
  const onShardError = () => log("client_error", { category: "discord_shard_error" });
  const onReconnecting = () => log("reconnect_scheduled", { category: "discord_sdk_reconnect" });
  const onResumed = () => log("RESUMED");
  const onDisconnect = () => log("websocket_close", { category: "discord_sdk_disconnect" });
  const onRateLimited = (info) => {
    const retryAfterMs = Number.isFinite(info?.timeToReset) ? Math.max(0, Math.trunc(info.timeToReset))
      : Number.isFinite(info?.retryAfter) ? Math.max(0, Math.trunc(info.retryAfter)) : undefined;
    const route = typeof info?.route === "string" ? info.route.replace(/[^A-Za-z0-9_/:.-]/g, "").slice(0, 64) : undefined;
    const method = typeof info?.method === "string" ? info.method.replace(/[^A-Z]/gi, "").toUpperCase().slice(0, 12) : undefined;
    log("discord_rate_limited", {
      retry_after_ms: retryAfterMs,
      global: Boolean(info?.global),
      ...(method ? { method } : {}),
      ...(route ? { route } : {}),
    });
  };
  const onInvalidRequestWarning = (info) => {
    log("discord_invalid_request_warning", {
      count: Number.isFinite(info?.count) ? Math.trunc(info.count) : undefined,
      remaining_ms: Number.isFinite(info?.remainingTime) ? Math.trunc(info.remainingTime) : undefined,
    });
  };
  const handlers = [
    [Events.ClientReady, onReady], [Events.MessageCreate, onMessage], [Events.Error, onError],
    [Events.ShardError, onShardError], [Events.ShardReconnecting, onReconnecting],
    [Events.ShardResume, onResumed], [Events.ShardDisconnect, onDisconnect],
  ];
  for (const [event, handler] of handlers) client.on(event, handler);
  const restHandlers = [
    ["rateLimited", onRateLimited],
    ["invalidRequestWarning", onInvalidRequestWarning],
  ];
  if (typeof client.rest?.on === "function") {
    for (const [event, handler] of restHandlers) client.rest.on(event, handler);
  }
  const originalRestGet = typeof client.rest?.get === "function" ? client.rest.get.bind(client.rest) : null;
  if (originalRestGet) {
    client.rest.get = async (route, options) => {
      if (route === "/gateway/bot") {
        try {
          const data = await bootstrap({ workerUrl, sharedSecret });
          log("gateway_bootstrap", { source: "worker" });
          return data;
        } catch {
          log("gateway_bootstrap_fallback", { source: "discord_direct" });
        }
      }
      return originalRestGet(route, options);
    };
  }
  const signalShutdown = () => { void shutdown(); };
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    stopped = true;
    verified = false;
    clearLoginWatchdog();
    rejectReady(new Error("Gateway stopped"));
    processSignals.off("SIGINT", signalShutdown);
    processSignals.off("SIGTERM", signalShutdown);
    for (const [event, handler] of handlers) client.off(event, handler);
    if (typeof client.rest?.off === "function") {
      for (const [event, handler] of restHandlers) client.rest.off(event, handler);
    }
    if (originalRestGet && client.rest) {
      client.rest.get = originalRestGet;
    }
    for (const timer of typingTimers) clearInterval(timer);
    typingTimers.clear();
    shutdownPromise = (async () => {
      try { await client.destroy(); } catch { log("shutdown_failure", { category: "client_destroy_failed" }); }
      // Let bounded in-flight Worker delivery finish; do not accept new Discord events.
      await Promise.allSettled([...pending]);
      log("stopped");
    })();
    return shutdownPromise;
  };
  processSignals.on("SIGINT", signalShutdown);
  processSignals.on("SIGTERM", signalShutdown);
  loginProgressTimer = setInterval(() => {
    if (stopped || verified) return;
    log("discord_login_waiting", { elapsed_ms: Date.now() - loginStartedAt });
  }, 60_000);
  loginProgressTimer.unref?.();
  if (effectiveLoginTimeoutMs > 0) {
    loginWatchdog = setTimeout(() => {
      if (stopped || verified) return;
      log("startup_failure", { category: "discord_login_timeout", timeout_ms: effectiveLoginTimeoutMs });
      rejectReady(new Error("Discord login timed out"));
      void shutdown();
    }, effectiveLoginTimeoutMs);
    loginWatchdog.unref?.();
  }
  log("connecting", { transport: "discord.js" });
  void Promise.resolve().then(() => client.login(token)).catch(() => {
    clearLoginWatchdog();
    log("startup_failure", { category: "discord_login_failed" });
    rejectReady(new Error("Discord login failed"));
    void shutdown();
  });
  return { ready, shutdown, isReady: () => !stopped && verified && client.isReady() };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const gateway = startGateway();
  gateway.ready.catch(() => { process.exitCode = 1; });
}
