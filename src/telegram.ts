import { getExtendedAIPolicy } from "./bot-settings";
import { PLATFORM_MAX_FILE_BYTES, type CodeAttachment } from "./code-attachments";
import { Conversations, conversationKey } from "./conversations";
import { hashGatewayMessageId } from "./gateway-auth";
import type { Env, LLMQueueMessage } from "./llm-queue";
import type { UserTier } from "./permissions";
import { RequestBudget } from "./request-budget";
import { upsertDirectoryLabel } from "./panel-labels";
import {
  handleTgExtendedCallback,
  handleTgExtendedCommand,
  renderOrEditTelegram,
} from "./telegram-panel";
import {
  inferImageMimeFromFilename,
  MAX_IMAGES_PER_REQUEST,
  normalizeImageMime,
  type ImageAttachmentRef,
} from "./vision";
import {
  isSupportedDocumentRef,
  MAX_FILE_BYTES,
  MAX_FILES_PER_REQUEST,
  sanitizeFilename,
  type FileAttachmentRef,
} from "./file-attachments";
import type { BinaryAttachment } from "./image-gen";
import { checkAndEnforceAntiSpam } from "./antispam";
import { handleNLConfirmationInteraction, type NLTargetRef } from "./nl-moderation";

const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RATE_LIMIT_WAIT_MS = 5_000;
const TELEGRAM_API_BASE = "https://api.telegram.org";
const CONFIRMATION_TTL_MS = 120_000;
const encoder = new TextEncoder();
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export interface TelegramConfig {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_OWNER_IDS?: string;
  TELEGRAM_BOT_USERNAME?: string;
}

const tgId = (value: unknown): value is string => typeof value === "string" && /^-?\d{1,20}$/.test(value);
const tgUserId = (value: unknown): value is string => typeof value === "string" && /^\d{1,20}$/.test(value);
const tgManagerKey = (userId: string): string => `tg:${userId}`;
const pendingNonce = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");

export function telegramOwnerIds(env: TelegramConfig): Set<string> {
  return new Set((env.TELEGRAM_OWNER_IDS ?? "").split(",").map(x => x.trim()).filter(x => /^\d{1,20}$/.test(x)));
}

/** Never infer bot manager from Telegram group admin/creator. */
export async function telegramUserTier(env: TelegramConfig, db: D1Database, userId: string): Promise<UserTier> {
  if (!tgUserId(userId)) return "user";
  if (telegramOwnerIds(env).has(userId)) return "owner";
  const row = await db.prepare("SELECT user_id FROM bot_managers WHERE user_id = ?").bind(tgManagerKey(userId)).first();
  return row ? "manager" : "user";
}

export function verifyTelegramSecret(expected: string | undefined, provided: string | null): boolean {
  if (!expected || expected.length < 16 || !provided || expected.length !== provided.length) return false;
  const a = encoder.encode(expected);
  const b = encoder.encode(provided);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function telegramCall(
  token: string,
  method: string,
  body: string | FormData,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void> = sleep,
  deadline = Date.now() + 60_000,
): Promise<{ ok: boolean; messageId?: string }> {
  const url = `${TELEGRAM_API_BASE}/bot${token}/${method}`;
  const headers: Record<string, string> = typeof body === "string" ? { "Content-Type": "application/json" } : {};
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Telegram delivery deadline exceeded");
    const res = await fetcher(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(Math.min(15_000, remaining)),
      headers,
      body,
    });
    if (res.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      let retrySec = 1;
      try {
        const parsed = await res.json() as { parameters?: { retry_after?: number } };
        if (typeof parsed?.parameters?.retry_after === "number" && Number.isFinite(parsed.parameters.retry_after)) {
          retrySec = parsed.parameters.retry_after;
        }
      } catch { /* use default */ }
      const delay = Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(200, retrySec * 1_000));
      if (Date.now() + delay < deadline) {
        await wait(delay);
        continue;
      }
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw Object.assign(new Error(`Telegram HTTP ${res.status}`), { upstream: "telegram", httpStatus: res.status });
    }
    try {
      const data = await res.json() as { ok?: boolean; result?: { message_id?: number } };
      return {
        ok: Boolean(data?.ok),
        messageId: typeof data?.result?.message_id === "number" ? String(data.result.message_id) : undefined,
      };
    } catch {
      return { ok: true };
    }
  }
}

export async function sendTelegramChunk(
  chatId: string,
  text: string,
  token: string | undefined,
  fetcher: typeof fetch,
  options: {
    seq: number;
    replyToMessageId?: string;
    threadId?: string;
    attachments?: CodeAttachment[];
    mediaAttachments?: BinaryAttachment[];
    replyMarkup?: Record<string, unknown>;
    deadline?: number;
    wait?: (ms: number) => Promise<void>;
  },
): Promise<{ messageId?: string }> {
  if (!token || !tgId(chatId)) throw new Error("Invalid Telegram chat or missing bot token");
  const deadline = options.deadline ?? (Date.now() + 60_000);
  const wait = options.wait ?? sleep;
  const replyParams = options.seq === 0 && options.replyToMessageId && /^\d{1,20}$/.test(options.replyToMessageId)
    ? { reply_parameters: { message_id: Number(options.replyToMessageId), allow_sending_without_reply: true } }
    : {};
  const threadParams = options.threadId && /^\d{1,20}$/.test(options.threadId)
    ? { message_thread_id: Number(options.threadId) }
    : {};

  const mediaFiles = options.mediaAttachments ?? [];
  const codeFiles = options.attachments ?? [];
  const trimmedText = text.trim();
  const inlinePhotoWithCaption = mediaFiles.length === 1
    && mediaFiles[0].mimeType.startsWith("image/")
    && mediaFiles[0].byteLength <= 10 * 1024 * 1024
    && codeFiles.length === 0
    && trimmedText.length <= 1024;

  let lastMessageId: string | undefined;
  if (trimmedText && !inlinePhotoWithCaption) {
    const res = await telegramCall(
      token,
      "sendMessage",
      JSON.stringify({
        chat_id: chatId,
        text: trimmedText.slice(0, 4096),
        disable_web_page_preview: true,
        ...replyParams,
        ...threadParams,
        ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
      }),
      fetcher,
      wait,
      deadline,
    );
    lastMessageId = res.messageId;
  }

  for (const media of mediaFiles) {
    if (media.byteLength > PLATFORM_MAX_FILE_BYTES.telegram) {
      throw new Error("Media attachment exceeds Telegram file limit");
    }
    const isPhoto = media.mimeType.startsWith("image/") && media.byteLength <= 10 * 1024 * 1024;
    const form = new FormData();
    form.append("chat_id", chatId);
    const caption = inlinePhotoWithCaption ? trimmedText : (media.caption ?? "").trim();
    if (caption) {
      form.append("caption", caption.slice(0, 1024));
    }
    if (options.threadId && /^\d{1,20}$/.test(options.threadId)) {
      form.append("message_thread_id", options.threadId);
    }
    if (!lastMessageId && options.seq === 0 && options.replyToMessageId && /^\d{1,20}$/.test(options.replyToMessageId)) {
      form.append("reply_parameters", JSON.stringify({ message_id: Number(options.replyToMessageId), allow_sending_without_reply: true }));
    }
    if (inlinePhotoWithCaption && options.replyMarkup) {
      form.append("reply_markup", JSON.stringify(options.replyMarkup));
    }
    const copy = new Uint8Array(media.bytes);
    form.append(isPhoto ? "photo" : "document", new Blob([copy], { type: media.mimeType }), media.filename);
    const res = await telegramCall(token, isPhoto ? "sendPhoto" : "sendDocument", form, fetcher, wait, deadline);
    lastMessageId = res.messageId ?? lastMessageId;
  }

  for (const file of codeFiles) {
    if (file.byteLength > PLATFORM_MAX_FILE_BYTES.telegram) {
      throw new Error("Attachment exceeds Telegram 50 MiB file limit");
    }
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("caption", `📎 ${file.filename} (${file.lineCount} dòng)`);
    if (options.threadId && /^\d{1,20}$/.test(options.threadId)) {
      form.append("message_thread_id", options.threadId);
    }
    if (!lastMessageId && options.seq === 0 && options.replyToMessageId && /^\d{1,20}$/.test(options.replyToMessageId)) {
      form.append("reply_parameters", JSON.stringify({ message_id: Number(options.replyToMessageId), allow_sending_without_reply: true }));
    }
    form.append("document", new Blob([file.content], { type: file.mimeType }), file.filename);
    const res = await telegramCall(token, "sendDocument", form, fetcher, wait, deadline);
    lastMessageId = res.messageId ?? lastMessageId;
  }

  return { messageId: lastMessageId };
}

import type { AudioAttachmentRef } from "./voice";
import { MAX_AUDIO_BYTES, MAX_AUDIO_DURATION_SECONDS, normalizeAudioMime } from "./voice";
import { deleteKnowledgeEntry, listKnowledgeEntries, upsertKnowledgeEntry } from "./knowledge-base";
import { hasCapability } from "./permissions";

/** Official Telegram Bot API standard emoji for "processing" (⏳ is rejected by Telegram REACTION_INVALID). */
export const TELEGRAM_PROGRESS_REACTION = "👀";

export async function setTelegramReaction(
  chatId: string,
  messageId: string,
  emoji: string | null,
  token: string | undefined,
  fetcher: typeof fetch,
): Promise<void> {
  if (!token || !tgId(chatId) || !/^\d{1,20}$/.test(messageId)) return;
  try {
    const res = await fetcher(`${TELEGRAM_API_BASE}/bot${token}/setMessageReaction`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: Number(messageId),
        reaction: emoji ? [{ type: "emoji", emoji }] : [],
      }),
    });
    await res.body?.cancel().catch(() => undefined);
  } catch {
    // Best-effort visual progress indicator; never block or fail AI responses.
  }
}

/**
 * Bot API 9.5+ live streaming preview via `sendMessageDraft`.
 * Best-effort & silent on error so older clients or rate limits never interrupt final delivery.
 */
export async function sendTelegramDraft(
  chatId: string,
  draftId: number,
  text: string,
  token: string | undefined,
  fetcher: typeof fetch,
  options: { threadId?: string } = {},
): Promise<boolean> {
  if (!token || !tgId(chatId) || !Number.isInteger(draftId) || draftId <= 0 || !text.trim()) return false;
  try {
    const res = await fetcher(`${TELEGRAM_API_BASE}/bot${token}/sendMessageDraft`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(4_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        draft_id: draftId,
        text: text.slice(0, 4096),
        ...(options.threadId && /^\d{1,20}$/.test(options.threadId)
          ? { message_thread_id: Number(options.threadId) }
          : {}),
      }),
    });
    await res.body?.cancel().catch(() => undefined);
    return res.ok;
  } catch {
    return false;
  }
}

/** Best-effort Telegram chat action refresh (typing / upload_photo) during heavy file/image/draw phases. */
export async function sendTelegramChatAction(
  chatId: string,
  action: "typing" | "upload_photo",
  token: string | undefined,
  fetcher: typeof fetch,
  options: { threadId?: string } = {},
): Promise<void> {
  if (!token || !tgId(chatId)) return;
  try {
    const res = await fetcher(`${TELEGRAM_API_BASE}/bot${token}/sendChatAction`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(4_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        action,
        ...(options.threadId && /^\d{1,20}$/.test(options.threadId)
          ? { message_thread_id: Number(options.threadId) }
          : {}),
      }),
    });
    await res.body?.cancel().catch(() => undefined);
  } catch {
    // Best-effort status indicator only.
  }
}

/** Attaches the persistent Mini App "Quản lý" menu button next to the Telegram chat input bar. */
export async function setTelegramMenuButton(
  chatId: string,
  appOrigin: string,
  token: string | undefined,
  fetcher: typeof fetch,
): Promise<boolean> {
  if (!token || !/^\d{1,20}$/.test(chatId) || !appOrigin.startsWith("https://")) return false;
  try {
    const res = await fetcher(`${TELEGRAM_API_BASE}/bot${token}/setChatMenuButton`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: Number(chatId),
        menu_button: {
          type: "web_app",
          text: "Quản lý",
          web_app: { url: `${appOrigin}/telegram/app` },
        },
      }),
    });
    await res.body?.cancel().catch(() => undefined);
    return res.ok;
  } catch {
    return false;
  }
}

interface TelegramEntity {
  type?: string;
  offset?: number;
  length?: number;
  user?: { id?: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
}

interface TelegramDocument {
  file_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface TelegramMediaFields {
  text?: string;
  caption?: string;
  photo?: Array<{ file_id?: string; file_size?: number }>;
  document?: TelegramDocument;
  voice?: { file_id?: string; duration?: number; mime_type?: string; file_size?: number };
  audio?: { file_id?: string; duration?: number; mime_type?: string; file_size?: number };
}

interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMediaFields & {
    message_id?: number;
    message_thread_id?: number;
    from?: { id?: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
    chat?: { id?: number; type?: string; title?: string };
    entities?: TelegramEntity[];
    caption_entities?: TelegramEntity[];
    reply_to_message?: TelegramMediaFields & {
      message_id?: number;
      from?: { id?: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
    };
  };
  callback_query?: {
    id?: string;
    from?: { id?: number; is_bot?: boolean };
    message?: { message_id?: number; message_thread_id?: number; chat?: { id?: number; type?: string } };
    data?: string;
  };
  inline_query?: {
    id?: string;
    from?: { id?: number; is_bot?: boolean; first_name?: string; username?: string };
    query?: string;
    chat_type?: string;
  };
}

function extractTelegramTargets(message: NonNullable<TelegramUpdate["message"]>): NLTargetRef[] {
  const out: NLTargetRef[] = [];
  const seen = new Set<string>();
  const clean = (s: string | undefined) => (s ?? "").replace(/[\r\n\t\[\]<>@#`]/g, " ").replace(/\s+/g, " ").trim().slice(0, 32);
  const pushUser = (
    u: { id?: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string } | undefined,
    source: NLTargetRef["source"],
  ) => {
    if (!u?.id || u.is_bot) return;
    const id = String(u.id);
    if (!tgUserId(id) || seen.has(id) || out.length >= 10) return;
    seen.add(id);
    const username = clean(u.username);
    const displayName = clean([u.first_name, u.last_name].filter(Boolean).join(" "));
    out.push({
      id,
      ...(username ? { username } : {}),
      ...(displayName ? { displayName } : {}),
      source,
    });
  };
  const entities = [...(message.entities ?? []), ...(message.caption_entities ?? [])];
  for (const ent of entities) {
    if (ent?.type === "text_mention" && ent.user) {
      pushUser(ent.user, "text_mention");
    }
  }
  if (message.reply_to_message?.from) {
    pushUser(message.reply_to_message.from, "reply");
  }
  return out;
}

function extractSingleTelegramAudio(src: TelegramMediaFields | undefined): AudioAttachmentRef | undefined {
  if (!src) return undefined;
  const media = src.voice ?? src.audio;
  if (!media || typeof media.file_id !== "string" || !/^[A-Za-z0-9_-]{8,200}$/.test(media.file_id)) return undefined;
  if (typeof media.file_size === "number" && media.file_size > MAX_AUDIO_BYTES) return undefined;
  if (typeof media.duration === "number" && media.duration > MAX_AUDIO_DURATION_SECONDS) return undefined;
  const mimeType = normalizeAudioMime(media.mime_type) ?? "audio/ogg";
  return {
    telegramFileId: media.file_id,
    mimeType,
    ...(typeof media.duration === "number" && media.duration > 0 ? { durationSeconds: Math.trunc(media.duration) } : {}),
  };
}

function extractTelegramAudioRef(message: NonNullable<TelegramUpdate["message"]>): AudioAttachmentRef | undefined {
  return extractSingleTelegramAudio(message) ?? extractSingleTelegramAudio(message.reply_to_message);
}

function extractTelegramPhotoRefs(message: NonNullable<TelegramUpdate["message"]>): ImageAttachmentRef[] {
  const out: ImageAttachmentRef[] = [];
  const seen = new Set<string>();
  const addRef = (fileId: string, mimeType: string) => {
    if (out.length >= MAX_IMAGES_PER_REQUEST || seen.has(fileId)) return;
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(fileId)) return;
    seen.add(fileId);
    out.push({ telegramFileId: fileId, mimeType });
  };
  const inspectSource = (src: TelegramMediaFields | undefined) => {
    if (!src || out.length >= MAX_IMAGES_PER_REQUEST) return;
    if (Array.isArray(src.photo) && src.photo.length) {
      const candidates = src.photo.filter(p => typeof p?.file_id === "string" && (p.file_size === undefined || p.file_size <= 4 * 1024 * 1024));
      const best = candidates.at(-1);
      if (best?.file_id) addRef(best.file_id, "image/jpeg");
    }
    const doc = src.document;
    if (doc?.file_id && (doc.file_size === undefined || doc.file_size <= 4 * 1024 * 1024)) {
      const imgMime = normalizeImageMime(doc.mime_type) ?? inferImageMimeFromFilename(doc.file_name);
      if (imgMime) addRef(doc.file_id, imgMime);
    }
  };
  inspectSource(message);
  inspectSource(message.reply_to_message);
  return out;
}

function extractTelegramFileRefs(message: NonNullable<TelegramUpdate["message"]>): FileAttachmentRef[] {
  const out: FileAttachmentRef[] = [];
  const seen = new Set<string>();
  const inspectDoc = (doc: TelegramDocument | undefined) => {
    if (!doc || out.length >= MAX_FILES_PER_REQUEST) return;
    if (typeof doc.file_id !== "string" || !/^[A-Za-z0-9_-]{8,200}$/.test(doc.file_id) || seen.has(doc.file_id)) return;
    if (typeof doc.file_size === "number" && doc.file_size > MAX_FILE_BYTES) return;
    // Skip uncompressed image documents (handled by extractTelegramPhotoRefs)
    if (normalizeImageMime(doc.mime_type) || inferImageMimeFromFilename(doc.file_name)) return;
    const filename = sanitizeFilename(doc.file_name ?? "document.txt");
    const mimeType = typeof doc.mime_type === "string" ? doc.mime_type.split(";")[0].trim().toLowerCase().slice(0, 128) : undefined;
    if (!isSupportedDocumentRef(filename, mimeType)) return;
    seen.add(doc.file_id);
    out.push({
      telegramFileId: doc.file_id,
      filename,
      ...(mimeType ? { mimeType } : {}),
      ...(typeof doc.file_size === "number" && Number.isFinite(doc.file_size) ? { size: Math.trunc(doc.file_size) } : {}),
    });
  };
  inspectDoc(message.document);
  inspectDoc(message.reply_to_message?.document);
  return out;
}

function extractTelegramReplyContextText(message: NonNullable<TelegramUpdate["message"]>, botUsername?: string): string | undefined {
  const reply = message.reply_to_message;
  if (!reply) return undefined;
  const botNorm = botUsername?.replace(/^@/, "").toLowerCase();
  if (reply.from?.is_bot && (!botNorm || reply.from.username?.toLowerCase() === botNorm)) {
    return undefined;
  }
  const raw = (reply.text ?? reply.caption ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim().slice(0, 1100);
  if (!raw) return undefined;
  const who = telegramSpeakerName(reply.from);
  return who ? `${who}: ${raw}` : raw;
}

function extractTelegramPrompt(message: NonNullable<TelegramUpdate["message"]>, botUsername?: string): string | null {
  const raw = (message.text ?? message.caption ?? "").trim();
  const isDM = message.chat?.type === "private";
  const hasPhoto = extractTelegramPhotoRefs(message).length > 0;
  const hasFiles = extractTelegramFileRefs(message).length > 0;
  const hasAudio = Boolean(extractTelegramAudioRef(message));
  const hasReplyText = Boolean(extractTelegramReplyContextText(message, botUsername));
  const mediaFallback = hasAudio
    ? "Nghe và trả lời tin nhắn thoại này giúp mình."
    : hasFiles
      ? "Đọc và phân tích nội dung tệp đính kèm này giúp mình."
      : hasPhoto
        ? "Mô tả hoặc phân tích hình ảnh này giúp mình."
        : hasReplyText
          ? "Phân tích và trả lời nội dung tin nhắn được reply giúp mình."
          : null;
  if (isDM) {
    if (!raw) return mediaFallback;
    return raw;
  }
  // Group chat: accept /ask <prompt>, @BotUsername <prompt>, or reply to bot message.
  const askMatch = raw.match(/^\/ask(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (askMatch) {
    const body = (askMatch[1] ?? "").trim();
    return body || mediaFallback;
  }
  if (botUsername) {
    const escaped = botUsername.replace(/^@/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mention = new RegExp(`@${escaped}\\b`, "i");
    if (mention.test(raw)) {
      const cleaned = raw.replace(mention, "").trim();
      return cleaned || mediaFallback;
    }
  }
  if (message.reply_to_message?.from?.is_bot && (!botUsername || message.reply_to_message.from.username?.toLowerCase() === botUsername.replace(/^@/, "").toLowerCase())) {
    return raw || mediaFallback;
  }
  return null;
}

function telegramSpeakerName(from?: NonNullable<TelegramUpdate["message"]>["from"]): string | undefined {
  if (!from) return undefined;
  const full = [from.first_name, from.last_name].filter(Boolean).join(" ").trim() || from.username || "";
  const safe = full.replace(/[\r\n\t\[\]<>@#`]/g, " ").replace(/\s+/g, " ").trim().slice(0, 32);
  return safe || undefined;
}

export const TELEGRAM_COMMANDS = [
  { command: "start", description: "Bắt đầu & hướng dẫn dùng Yuuka AI" },
  { command: "help", description: "Xem danh sách lệnh & cách dùng" },
  { command: "ask", description: "Hỏi Yuuka AI trong nhóm (hỗ trợ ảnh, file thường & ZIP)" },
  { command: "draw", description: "Tạo và trả lời bằng hình ảnh AI (Workers AI Flux)" },
  { command: "summary", description: "Tóm tắt cuộc trò chuyện hiện tại trong trí nhớ" },
  { command: "kb", description: "Xem hoặc quản lý kho kiến thức/FAQ riêng của nhóm" },
  { command: "settings", description: "Cài đặt AI, trí nhớ, đọc ảnh & tệp code cho nhóm" },
  { command: "dashboard", description: "Xem báo cáo hoạt động 48 giờ" },
  { command: "memory", description: "Bật/tắt trí nhớ 24 giờ cho bạn (on/off/status)" },
  { command: "forget", description: "Xóa trí nhớ & bắt đầu cuộc trò chuyện mới" },
  { command: "quota", description: "Xem số lượt hỏi AI còn lại hôm nay của nhóm" },
  { command: "profile", description: "Xem quyền hiện tại của bạn" },
  { command: "status", description: "Kiểm tra tình trạng bot (Chủ bot / Quản trị viên)" },
  { command: "panel", description: "Mở ứng dụng & bảng quản lý Telegram (Chủ bot)" },
  { command: "admin_panel", description: "Mở ứng dụng quản lý dành cho Quản trị viên" },
  { command: "ai_control", description: "Tạm dừng hoặc bật lại AI trên Telegram" },
  { command: "clean", description: "Dọn tin nhắn gần đây của bot trong nhóm" },
  { command: "moderate", description: "Quản lý thành viên nhóm (tắt tiếng, mời ra, chặn, xóa tin)" },
  { command: "ping", description: "Kiểm tra bot có đang hoạt động" },
] as const;

export async function handleTelegramSetup(
  requestUrl: string,
  env: Env,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    return new Response(JSON.stringify({ ok: false, error: "Telegram secrets not configured" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }
  const token = env.TELEGRAM_BOT_TOKEN;
  const origin = new URL(requestUrl).origin;
  const webhookUrl = `${origin}/telegram/webhook`;
  const tgJson = async (method: string, payload: Record<string, unknown>) => {
    const res = await fetcher(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const parsed = await res.json() as { ok?: boolean; result?: Record<string, unknown>; description?: string };
    if (!res.ok || !parsed.ok) throw new Error(`${method}:${parsed.description ?? res.status}`);
    return parsed.result ?? {};
  };
  try {
    await tgJson("setMyDescription", {
      description: "Yuuka AI · Trợ lý hỏi đáp thông minh, nghe tin nhắn thoại, đọc ảnh, tự gửi code thành tệp, kho kiến thức FAQ nhóm, streaming trực tiếp & Ứng dụng Quản lý ngay trong Telegram.",
    });
    await tgJson("setMyShortDescription", {
      short_description: "Trợ lý Yuuka AI · Hỏi đáp, voice, đọc ảnh, FAQ nhóm & Ứng dụng Quản lý trong Telegram.",
    });
    const dmOnly = new Set(["panel", "admin_panel", "ai_control"]);
    const groupOnly = new Set(["settings", "clean", "moderate", "ask", "kb"]);
    const groupCommands = TELEGRAM_COMMANDS.filter(c => !dmOnly.has(c.command));
    const privateCommands = TELEGRAM_COMMANDS.filter(c => !groupOnly.has(c.command));
    await tgJson("setMyCommands", { commands: TELEGRAM_COMMANDS });
    await tgJson("setMyCommands", { commands: groupCommands, scope: { type: "all_group_chats" } });
    await tgJson("setMyCommands", { commands: privateCommands, scope: { type: "all_private_chats" } });
    await tgJson("setWebhook", {
      url: webhookUrl,
      secret_token: env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query", "inline_query"],
      drop_pending_updates: true,
    });
    // Best-effort attach persistent Mini App "Quản lý" menu button for configured Telegram owners.
    const ownerIds = [...telegramOwnerIds(env)];
    const menuResults = await Promise.all(ownerIds.map(id => setTelegramMenuButton(id, origin, token, fetcher)));
    const menuButtonsConfigured = menuResults.filter(Boolean).length;

    const [me, info] = await Promise.all([
      tgJson("getMe", {}),
      tgJson("getWebhookInfo", {}),
    ]);
    return new Response(JSON.stringify({
      ok: true,
      bot: {
        id: me.id,
        username: me.username,
        first_name: me.first_name,
        can_join_groups: me.can_join_groups,
        can_read_all_group_messages: me.can_read_all_group_messages,
      },
      webhook: {
        url: info.url,
        pending_update_count: info.pending_update_count,
        allowed_updates: info.allowed_updates,
        last_error_message: info.last_error_message ?? null,
      },
      commands_registered: TELEGRAM_COMMANDS.length,
      menu_buttons_configured: menuButtonsConfigured,
    }), { headers: { "Content-Type": "application/json" } });
  } catch (error) {
    return new Response(JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message.slice(0, 120) : "Telegram setup failed",
    }), { status: 502, headers: { "Content-Type": "application/json" } });
  }
}

export async function handleTelegramWebhook(
  request: Request,
  env: Env,
  fetcher: typeof fetch = fetch,
  configReady = true,
): Promise<Response> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    return new Response("Telegram not configured", { status: 503 });
  }
  if (!verifyTelegramSecret(env.TELEGRAM_WEBHOOK_SECRET, request.headers.get("x-telegram-bot-api-secret-token"))) {
    return new Response("Unauthorized", { status: 401 });
  }
  let update: TelegramUpdate;
  try {
    update = await request.json() as TelegramUpdate;
    if (!update || typeof update !== "object") throw new Error("invalid");
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  const appOrigin = new URL(request.url).origin;

  const replyText = async (chatId: string, text: string, replyTo?: string, replyMarkup?: Record<string, unknown>, threadId?: string) => {
    await sendTelegramChunk(chatId, text, env.TELEGRAM_BOT_TOKEN, fetcher, {
      seq: 0,
      replyToMessageId: replyTo,
      threadId,
      replyMarkup,
    });
  };

  // Telegram Inline Mode (@BotUsername <query> from any chat — instant privacy-safe quick cards).
  if (update.inline_query?.id && update.inline_query.from?.id) {
    const iq = update.inline_query;
    const rawQ = typeof iq.query === "string" ? iq.query.trim().slice(0, 500) : "";
    const botTag = env.TELEGRAM_BOT_USERNAME ? `@${env.TELEGRAM_BOT_USERNAME.replace(/^@/, "")}` : "Yuuka AI";
    const results: Array<Record<string, unknown>> = [];
    if (rawQ) {
      results.push({
        type: "article",
        id: "ask_prompt",
        title: `Hỏi Yuuka: ${rawQ.slice(0, 60)}`,
        description: "Gửi nhanh câu hỏi kèm thẻ gọi Yuuka AI vào khung chat hiện tại",
        input_message_content: {
          message_text: `/ask ${rawQ}`,
        },
      });
    }
    results.push({
      type: "article",
      id: "yuuka_help",
      title: `🤖 Giới thiệu ${botTag}`,
      description: "Hỏi đáp AI, nghe tin nhắn thoại, đọc ảnh, tự gửi code thành tệp & kho kiến thức FAQ",
      input_message_content: {
        message_text: `🤖 ${botTag} · Trợ lý Yuuka AI\n• Dùng /ask <câu hỏi> hoặc trả lời trực tiếp tin nhắn của bot trong nhóm\n• Gửi ảnh hoặc tin nhắn thoại để Yuuka đọc & trả lời\n• Dùng /summary để tóm tắt mạch chat và /kb để xem FAQ nhóm`,
      },
    });
    await telegramCall(
      env.TELEGRAM_BOT_TOKEN,
      "answerInlineQuery",
      JSON.stringify({
        inline_query_id: iq.id,
        results,
        cache_time: 10,
        is_personal: true,
      }),
      fetcher,
    ).catch(() => undefined);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  // Inline keyboard callbacks (both legacy tgpanel:* and Telegram-only interactive panels).
  if (update.callback_query?.from?.id && update.callback_query.message?.chat?.id) {
    const cb = update.callback_query;
    const actorId = String(cb.from!.id);
    const chatId = String(cb.message!.chat!.id);
    const isDM = cb.message!.chat!.type === "private";
    const cbData = typeof cb.data === "string" ? cb.data : "";
    const answerCb = async (text: string) => {
      await telegramCall(env.TELEGRAM_BOT_TOKEN!, "answerCallbackQuery", JSON.stringify({ callback_query_id: cb.id, text }), fetcher).catch(() => undefined);
    };

    const nlModMatch = cbData.match(/^nlmod:(confirm|cancel):([0-9a-f]{32})$/);
    if (nlModMatch) {
      if (isDM) {
        await answerCb("Xác nhận quản trị AI chỉ dùng trong nhóm Telegram.");
        return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
      }
      const [, decision, nonce] = nlModMatch;
      try {
        const actorTier = await telegramUserTier(env, env.LLM_USAGE_DB, actorId);
        const res = await handleNLConfirmationInteraction(env, env.LLM_USAGE_DB, {
          platform: "telegram",
          scopeId: `tg:${chatId}`,
          channelId: chatId,
          threadId: typeof cb.message?.message_thread_id === "number" ? String(cb.message.message_thread_id) : undefined,
          actorId,
          actorTier,
          action: decision as "confirm" | "cancel",
          nonce,
        }, fetcher);
        await answerCb(res.ok ? (decision === "confirm" ? "Đã thực thi thao tác." : "Đã hủy thao tác.") : res.text.slice(0, 180));
        if (res.ok || res.status === "expired" || res.status === "already_used" || res.status === "failed") {
          await renderOrEditTelegram(env.TELEGRAM_BOT_TOKEN!, chatId, { text: res.text }, fetcher, {
            editMessageId: cb.message?.message_id,
          }).catch(() => undefined);
        }
      } catch {
        await answerCb("Không thể xử lý xác nhận lúc này. Vui lòng thử lại.");
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }

    if (!cbData.startsWith("tgpanel:")) {
      try {
        const view = await handleTgExtendedCallback(cbData, {
          env,
          actorId,
          chatId,
          messageId: cb.message?.message_id,
          isDM,
          appOrigin,
          fetcher,
          answerCb,
        });
        if (view) {
          await renderOrEditTelegram(env.TELEGRAM_BOT_TOKEN!, chatId, view, fetcher, {
            editMessageId: cb.message?.message_id,
          });
        } else {
          await answerCb("Thao tác không hợp lệ hoặc đã hết hạn.");
        }
      } catch {
        await answerCb("Lỗi xử lý bảng quản lý. Thử mở lại lệnh.");
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }

    if (!isDM || !telegramOwnerIds(env).has(actorId)) {
      await answerCb("Chỉ chủ bot mới được xác nhận trong tin nhắn riêng.");
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    const match = cbData.match(/^tgpanel:(confirm|cancel):([0-9a-f]{32})$/);
    if (!match) {
      await answerCb("Thao tác không hợp lệ.");
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    const [, decision, nonce] = match;
    const now = Date.now();
    const record = await env.LLM_USAGE_DB.prepare(
      "SELECT action, target_id FROM bot_panel_confirmations WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?",
    ).bind(nonce, tgManagerKey(actorId), now).first<{ action: "grant" | "revoke"; target_id: string }>();
    if (!record) {
      await answerCb("Xác nhận đã hết hạn hoặc đã dùng.");
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    if (decision === "cancel") {
      await env.LLM_USAGE_DB.prepare("UPDATE bot_panel_confirmations SET consumed_at = ? WHERE nonce = ?").bind(now, nonce).run();
      await answerCb("Đã hủy.");
      await replyText(chatId, "Đã hủy thay đổi quyền quản trị viên Telegram.");
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    const mutation = record.action === "grant"
      ? env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_managers(user_id, granted_by, created_at) VALUES (?, ?, ?)").bind(record.target_id, tgManagerKey(actorId), now)
      : env.LLM_USAGE_DB.prepare("DELETE FROM bot_managers WHERE user_id = ?").bind(record.target_id);
    const res = await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("UPDATE bot_panel_confirmations SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?")
        .bind(now, nonce, tgManagerKey(actorId), now),
      mutation,
      env.LLM_USAGE_DB.prepare("INSERT INTO bot_admin_audit(actor_id, action, target_id, created_at) VALUES (?, ?, ?, ?)")
        .bind(tgManagerKey(actorId), `${record.action}_manager`, record.target_id, now),
    ]);
    await answerCb(res[0].meta.changes === 1 ? "Đã cập nhật quyền." : "Xác nhận không còn hiệu lực.");
    if (res[0].meta.changes === 1) {
      await replyText(chatId, `${record.action === "grant" ? "Đã cấp" : "Đã thu hồi"} quyền quản lí Telegram cho ${record.target_id.slice(3)}.`);
    }
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  const msg = update.message;
  if (!msg?.from?.id || msg.from.is_bot || !msg.chat?.id || !msg.message_id) {
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }
  const userId = String(msg.from.id);
  const chatId = String(msg.chat.id);
  const messageId = String(msg.message_id);
  const threadId = typeof msg.message_thread_id === "number" && Number.isFinite(msg.message_thread_id)
    ? String(msg.message_thread_id)
    : undefined;
  const replyToMessageId = typeof msg.reply_to_message?.message_id === "number" && Number.isFinite(msg.reply_to_message.message_id)
    ? String(msg.reply_to_message.message_id)
    : undefined;
  const speakerName = telegramSpeakerName(msg.from);
  const isDM = msg.chat.type === "private";
  const rawText = (msg.text ?? msg.caption ?? "").trim();

  let tier: UserTier;
  try {
    tier = await telegramUserTier(env, env.LLM_USAGE_DB, userId);
  } catch {
    return new Response("Role verification unavailable", { status: 503 });
  }
  if (isDM && tier === "user") {
    await replyText(chatId, "DM chỉ dành cho chủ bot và người quản lí do chủ bot cấp quyền.", messageId);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  const scope = isDM ? `tg:dm:${userId}` : `tg:${chatId}`;
  if (!isDM && rawText) {
    try {
      const antiSpam = await checkAndEnforceAntiSpam(env, env.LLM_USAGE_DB, {
        platform: "telegram",
        scopeId: scope,
        chatId,
        threadId,
        messageId,
        userId,
        userTier: tier,
        text: rawText,
      }, fetcher);
      if (antiSpam.triggered) {
        return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
      }
    } catch {
      // Never block normal webhook flow if anti-spam check fails transiently.
    }
  }

  const cmdMatch = rawText.match(/^\/([a-z0-9_-]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  const command = cmdMatch?.[1]?.toLowerCase();
  const commandArg = (cmdMatch?.[2] ?? "").trim();

  // Best-effort capture of friendly Telegram group titles & manager display names for the Mini App directory.
  const chatTitle = typeof msg.chat.title === "string" ? msg.chat.title.trim() : "";
  const captureDirectoryLabels = async () => {
    const writes: Array<Promise<void>> = [];
    if (!isDM && chatTitle) {
      writes.push(upsertDirectoryLabel(env.LLM_USAGE_DB, {
        entityId: scope,
        platform: "telegram",
        kind: "scope",
        displayName: chatTitle,
        preserveNote: true,
      }));
    }
    if (tier === "manager" && speakerName) {
      writes.push(upsertDirectoryLabel(env.LLM_USAGE_DB, {
        entityId: tgManagerKey(userId),
        platform: "telegram",
        kind: "manager",
        displayName: speakerName,
        preserveNote: true,
      }));
    }
    if (writes.length) await Promise.allSettled(writes);
  };
  if (command) await captureDirectoryLabels();

  if (command === "ping") {
    await replyText(chatId, "Pong!", messageId, undefined, threadId);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  if (command === "start" || command === "help") {
    const botTag = env.TELEGRAM_BOT_USERNAME ? `@${env.TELEGRAM_BOT_USERNAME.replace(/^@/, "")}` : "@bot";
    const lines = [
      "Xin chào, mình là Yuuka AI (trợ lý hỏi đáp · đọc ảnh/file thường/ZIP/Office · nghe tin nhắn thoại · vẽ ảnh AI · tự gửi code dài thành tệp · kho kiến thức FAQ nhóm · hiểu nhiều người cùng trò chuyện).",
      "",
      isDM
        ? "• Trong tin nhắn riêng này, bạn nhắn trực tiếp câu hỏi, gửi/reply ảnh, file văn bản, file ZIP hoặc tin nhắn thoại."
        : `• Trong nhóm: dùng /ask <câu hỏi>, gọi ${botTag}, hoặc reply vào tin nhắn (có ảnh, file thường, ZIP, thoại) để hỏi mình.`,
      "• /draw <mô tả> — Tạo và trả lời kèm hình ảnh AI (Workers AI Flux).",
      "• /summary — Tóm tắt nhanh cuộc trò chuyện hiện tại trong trí nhớ.",
      "• /kb — Xem hoặc quản lý kho kiến thức/FAQ riêng của nhóm.",
      "• /memory on | off | status — Bật hoặc tắt trí nhớ 24 giờ cho riêng bạn.",
      "• /forget — Xóa trí nhớ và bắt đầu cuộc trò chuyện mới.",
      "• /quota — Xem số lượt hỏi AI hôm nay của nhóm (làm mới lúc 00:00 giờ Việt Nam).",
      "• /profile — Xem quyền hiện tại của bạn.",
      "• /ping — Kiểm tra bot có đang hoạt động.",
    ];
    if (tier !== "user") {
      lines.push("", "Công cụ quản lý (dành cho Chủ bot / Quản trị viên được phân công):");
      if (isDM) {
        lines.push("• /panel — Mở Ứng dụng & Bảng quản lý Telegram (Chủ bot)");
        lines.push("• /admin_panel — Mở Ứng dụng quản lý cho Quản trị viên");
        lines.push("• /ai_control — Tạm dừng hoặc bật lại AI riêng trên Telegram");
        lines.push("• /dashboard — Xem báo cáo hoạt động 48 giờ trên Telegram");
        lines.push("• /grant <ID> · /revoke <ID> · /setscope · /setquota · /broadcast");
      } else {
        lines.push("• /settings — Cài đặt AI, trí nhớ, hiểu nhiều người chat, đọc ảnh & tệp code");
        lines.push("• /dashboard — Xem báo cáo 48 giờ của nhóm");
        lines.push("• /clean [1..50] — Dọn tin nhắn gần đây của bot");
        lines.push("• /moderate <mute|unmute|kick|ban|delete> — Quản lý thành viên nhóm");
      }
      lines.push("• /status — Kiểm tra tình trạng bot");
    }
    await replyText(chatId, lines.join("\n"), messageId, undefined, threadId);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  if (command) {
    const extendedView = await handleTgExtendedCommand(command, commandArg, {
      env,
      userId,
      chatId,
      scope,
      isDM,
      appOrigin,
      replyMsg: msg.reply_to_message,
      fetcher,
    });
    if (extendedView) {
      const renderTasks: Array<Promise<unknown>> = [
        renderOrEditTelegram(env.TELEGRAM_BOT_TOKEN!, chatId, extendedView, fetcher, {
          replyToMessageId: messageId,
          threadId,
        }),
      ];
      if (isDM && tier !== "user" && (command === "panel" || command === "admin_panel")) {
        renderTasks.push(setTelegramMenuButton(chatId, appOrigin, env.TELEGRAM_BOT_TOKEN, fetcher));
      }
      await Promise.allSettled(renderTasks);
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
  }

  if ((command === "grant" || command === "revoke") && isDM) {
    if (tier !== "owner") {
      await replyText(chatId, "Chỉ chủ bot mới được cấp hoặc thu hồi quyền quản lí.", messageId);
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    if (!tgUserId(commandArg) || telegramOwnerIds(env).has(commandArg)) {
      await replyText(chatId, `Nhập Telegram user ID hợp lệ (không phải chủ bot). Ví dụ: /${command} 123456789`, messageId);
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    const nonce = pendingNonce();
    await env.LLM_USAGE_DB.prepare(
      "INSERT INTO bot_panel_confirmations(nonce, actor_id, action, target_id, expires_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(nonce, tgManagerKey(userId), command, tgManagerKey(commandArg), Date.now() + CONFIRMATION_TTL_MS).run();
    await replyText(
      chatId,
      `Xác nhận ${command === "grant" ? "CẤP" : "THU HỒI"} quyền quản lí Telegram cho ID ${commandArg}? (Hết hạn sau 120 giây)`,
      messageId,
      {
        inline_keyboard: [[
          { text: "Xác nhận", callback_data: `tgpanel:confirm:${nonce}` },
          { text: "Hủy", callback_data: `tgpanel:cancel:${nonce}` },
        ]],
      },
    );
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  const personalKey = await conversationKey({
    platform: "telegram",
    guildId: isDM ? undefined : scope,
    channelId: chatId,
    isDM,
    userId,
  }) ?? await hashGatewayMessageId(`conversation:${scope}:${userId}`);

  if (command === "quota" || command === "profile" || command === "status") {
    if (command === "status" && tier === "user") {
      await replyText(chatId, "/status chỉ dành cho chủ bot và người quản lí bot.", messageId, undefined, threadId);
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    const label = { owner: "Chủ bot", manager: "Quản trị viên", user: "Thành viên" }[tier];
    const [policy, used] = await Promise.all([
      getExtendedAIPolicy(env.LLM_USAGE_DB, {
        isDM,
        guildId: isDM ? undefined : scope,
        channelId: chatId,
        platform: "telegram",
      }),
      isDM ? Promise.resolve(0) : new RequestBudget(env.LLM_USAGE_DB).usage(scope),
    ]);
    const quotaText = isDM
      ? "Tin nhắn riêng: không tính vào giới hạn lượt hỏi nhóm."
      : `Nhóm: ${used}/${policy.dailyQuotaLimit.toLocaleString("vi-VN")} lượt hỏi AI hôm nay (làm mới 00:00 giờ Việt Nam).`;
    await replyText(
      chatId,
      `${label}. ${quotaText} ${tier === "user" ? "Câu hỏi của bạn tính vào giới hạn của nhóm." : "Bạn được miễn giới hạn lượt hỏi."}${command === "status" ? ` AI: ${configReady ? "đủ cấu hình" : "chưa đủ cấu hình"}; Delta Force: tạm ẩn chờ API.` : ""}`,
      messageId,
      undefined,
      threadId,
    );
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  if (command === "forget") {
    await new Conversations(env.LLM_USAGE_DB).forget(personalKey);
    await replyText(chatId, "Đã xóa memory của bạn trong cuộc trò chuyện này.", messageId, undefined, threadId);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  if (command === "memory") {
    const store = new Conversations(env.LLM_USAGE_DB);
    const action = (commandArg || "status").toLowerCase();
    if (action === "off") {
      await store.setEnabled(personalKey, false);
      await store.forget(personalKey);
      await replyText(chatId, "Đã tắt và xóa memory của bạn trong cuộc trò chuyện này.", messageId, undefined, threadId);
    } else if (action === "on") {
      if ((await store.state(personalKey))?.enabled !== 1) await store.setEnabled(personalKey, true);
      await replyText(chatId, "Đã bật memory opt-in (24 giờ, không tự gia hạn) cho bạn trong cuộc trò chuyện này.", messageId, undefined, threadId);
    } else {
      const state = await store.state(personalKey);
      await replyText(chatId, `Memory của bạn tại đây: ${state?.enabled === 1 ? "bật" : "tắt"} (opt-in tối đa 24 giờ, dùng /forget để xóa).`, messageId, undefined, threadId);
    }
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  if (command === "kb") {
    if (isDM) {
      await replyText(chatId, "Kho kiến thức/FAQ hoạt động theo từng nhóm Telegram. Hãy dùng /kb trong nhóm hoặc mở Ứng dụng Quản lý (/panel) để chỉnh từng nhóm.", messageId);
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    const subMatch = commandArg.match(/^(list|add|del|delete)(?:\s+([\s\S]*))?$/i);
    const sub = (subMatch?.[1] ?? "list").toLowerCase();
    const rest = (subMatch?.[2] ?? "").trim();

    if (sub === "list" || !commandArg) {
      const entries = await listKnowledgeEntries(env.LLM_USAGE_DB, scope);
      if (!entries.length) {
        await replyText(
          chatId,
          "📚 Nhóm chưa có mục kiến thức/FAQ nào.\nQuản trị viên có thể thêm bằng:\n/kb add Tiêu đề | Nội dung chi tiết",
          messageId,
          undefined,
          threadId,
        );
      } else {
        const listText = entries.map(e => `#${e.id} · ${e.title}\n   ${e.content.slice(0, 120)}${e.content.length > 120 ? "..." : ""}`).join("\n");
        await replyText(
          chatId,
          `📚 Kho kiến thức của nhóm (${entries.length}/30 mục):\n${listText}\n\nThêm: /kb add Tiêu đề | Nội dung · Xóa: /kb del <ID>`,
          messageId,
          undefined,
          threadId,
        );
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }

    const canEditKb = tier === "owner" || await hasCapability(env, env.LLM_USAGE_DB, tgManagerKey(userId), "manage_ai_features", scope);
    if (!canEditKb) {
      await replyText(chatId, "Chỉ Chủ bot hoặc Quản trị viên được cấp quyền tính năng AI tại nhóm này mới được chỉnh kho kiến thức.", messageId, undefined, threadId);
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    if (sub === "add") {
      const sep = rest.indexOf("|");
      if (sep < 1) {
        await replyText(chatId, "Cú pháp: /kb add Tiêu đề ngắn | Nội dung chi tiết", messageId, undefined, threadId);
        return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
      }
      const res = await upsertKnowledgeEntry(env.LLM_USAGE_DB, {
        scopeId: scope,
        platform: "telegram",
        title: rest.slice(0, sep),
        content: rest.slice(sep + 1),
        createdBy: tgManagerKey(userId),
      });
      await replyText(
        chatId,
        res.ok ? `✅ Đã lưu kiến thức #${res.entryId}: "${res.title}". Yuuka sẽ tự tra cứu khi thành viên hỏi liên quan.` : `⚠️ ${res.error}`,
        messageId,
        undefined,
        threadId,
      );
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    if (sub === "del" || sub === "delete") {
      const entryId = /^\d{1,10}$/.test(rest) ? Number(rest) : NaN;
      const deleted = Number.isInteger(entryId) && await deleteKnowledgeEntry(env.LLM_USAGE_DB, scope, entryId);
      await replyText(
        chatId,
        deleted ? `🗑️ Đã xóa mục kiến thức #${entryId}.` : "Không tìm thấy mục kiến thức cần xóa trong nhóm này.",
        messageId,
        undefined,
        threadId,
      );
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    await replyText(chatId, "Dùng: /kb list · /kb add Tiêu đề | Nội dung · /kb del <ID>", messageId, undefined, threadId);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  const isSummaryCmd = command === "summary";
  const isDrawCmd = command === "draw";
  if (isDrawCmd && (!commandArg || commandArg.trim().length < 3)) {
    await replyText(chatId, "Dùng: `/draw <mô tả hình ảnh muốn tạo>` (tối thiểu 3 ký tự, ví dụ: `/draw chú mèo phi hành gia trên sao Hỏa`).", messageId, undefined, threadId);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }
  const prompt = isSummaryCmd
    ? `Hãy tóm tắt ngắn gọn cuộc trò chuyện hiện tại trong trí nhớ theo gạch đầu dòng: (1) Chủ đề chính, (2) Các điểm đã thống nhất/kết luận, (3) Việc cần làm hoặc câu hỏi còn mở.${commandArg ? ` Trọng tâm thêm: ${commandArg.slice(0, 300)}` : ""}`
    : isDrawCmd
      ? commandArg.trim().slice(0, 500)
      : extractTelegramPrompt(msg, env.TELEGRAM_BOT_USERNAME);
  if (!prompt || prompt.length > 4000) {
    if (prompt && prompt.length > 4000) {
      await replyText(chatId, "Câu hỏi vượt giới hạn 4.000 ký tự.", messageId, undefined, threadId);
    }
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }
  if (/^\s*(?:dft|delta force)\b/i.test(prompt)) {
    await replyText(chatId, "Delta Force đang tạm ngừng triển khai, chờ được cấp API.", messageId, undefined, threadId);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }
  if (!configReady || !env.LLM_QUEUE) {
    await replyText(chatId, "Bot chưa cấu hình đủ AI/queue.", messageId, undefined, threadId);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  const policy = await getExtendedAIPolicy(env.LLM_USAGE_DB, {
    isDM,
    guildId: isDM ? undefined : scope,
    channelId: chatId,
    platform: "telegram",
  });
  if (!policy.allowed) {
    await replyText(
      chatId,
      policy.blocked ? "Nhóm này đang bị chủ bot chặn sử dụng AI." : "AI đang tạm dừng hoặc đã tắt cho nhóm này.",
      messageId,
      undefined,
      threadId,
    );
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  const store = new Conversations(env.LLM_USAGE_DB);
  const conversation = await store.binding(
    {
      platform: "telegram",
      guildId: isDM ? undefined : scope,
      channelId: chatId,
      threadId,
      isThread: Boolean(threadId),
      isDM,
      userId,
      messageId,
      replyToMessageId,
      speakerName,
    },
    policy.memoryEnabled,
    policy.sharedContextMode,
  );
  if (isSummaryCmd) {
    const existingTurns = conversation && policy.memoryEnabled ? await store.history(conversation) : [];
    if (!existingTurns.length) {
      await replyText(
        chatId,
        "Chưa có lịch sử hội thoại nào trong trí nhớ để tóm tắt. Hãy bật /memory on (hoặc bật chế độ nhiều người cùng trò chuyện trong /settings) rồi trao đổi vài lượt nhé.",
        messageId,
        undefined,
        threadId,
      );
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
  }
  const requestKey = await hashGatewayMessageId(`${scope}:telegram:${messageId}`);
  const budget = new RequestBudget(env.LLM_USAGE_DB);
  const admission = await budget.admit(
    requestKey,
    scope,
    tier !== "user",
    new Date(),
    conversation,
    policy.dailyQuotaLimit,
  );

  if (admission === "busy") {
    await replyText(chatId, "Phiên này đang có 3 câu hỏi chờ/xử lý. Đợi Yuuka trả lời rồi gửi tiếp nhé.", messageId, undefined, threadId);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }
  if (admission === "limited") {
    await replyText(
      chatId,
      `Nhóm đã đạt giới hạn ${policy.dailyQuotaLimit.toLocaleString("vi-VN")} request AI hôm nay (reset 00:00 giờ Việt Nam; chủ bot và người quản lí được miễn quota).`,
      messageId,
      undefined,
      threadId,
    );
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }
  if (admission === "accepted") {
    const images = !isDrawCmd && policy.visionEnabled ? extractTelegramPhotoRefs(msg) : [];
    const files = !isDrawCmd ? extractTelegramFileRefs(msg) : [];
    const audio = !isDrawCmd ? extractTelegramAudioRef(msg) : undefined;
    const replyContextText = !isDrawCmd ? extractTelegramReplyContextText(msg, env.TELEGRAM_BOT_USERNAME) : undefined;
    const targets = isDM ? [] : extractTelegramTargets(msg);
    const senderUsername = typeof msg.from.username === "string"
      ? msg.from.username.replace(/[\r\n\t\[\]<>@#`]/g, " ").trim().slice(0, 32) || undefined
      : undefined;
    const job: LLMQueueMessage = {
      platform: "telegram",
      requestKey,
      prompt,
      userId,
      isDM,
      guildId: isDM ? undefined : scope,
      channelId: chatId,
      messageId,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(speakerName ? { speakerName } : {}),
      ...(senderUsername ? { senderUsername } : {}),
      ...(targets.length ? { targets } : {}),
      ...(conversation?.shared ? { sharedTopic: true } : {}),
      ...(conversation?.rootMessageId ? { rootMessageId: conversation.rootMessageId } : {}),
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {}),
      ...(audio ? { audio } : {}),
      ...(replyContextText ? { replyContextText } : {}),
      ...(isDrawCmd ? { drawMode: true } : {}),
    };
    try {
      await env.LLM_QUEUE.send(job);
      await Promise.allSettled([
        telegramCall(
          env.TELEGRAM_BOT_TOKEN,
          "sendChatAction",
          JSON.stringify({
            chat_id: chatId,
            action: isDrawCmd ? "upload_photo" : "typing",
            ...(threadId && /^\d{1,20}$/.test(threadId) ? { message_thread_id: Number(threadId) } : {}),
          }),
          fetcher,
        ),
        setTelegramReaction(chatId, messageId, TELEGRAM_PROGRESS_REACTION, env.TELEGRAM_BOT_TOKEN, fetcher),
        ...(!command ? [captureDirectoryLabels()] : []),
      ]);
    } catch {
      await budget.abandon(requestKey);
      return new Response("Queue unavailable", { status: 503 });
    }
  }
  return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
}
