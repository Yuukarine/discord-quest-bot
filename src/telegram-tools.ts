import type { ToolDefinition } from "./llm";
import type { NLAdminContext, NLEnv, NLTargetRef, NLToolExecutionResult } from "./nl-moderation";
import { hasCapability, type UserTier } from "./permissions";

const TELEGRAM_API_BASE = "https://api.telegram.org";

const validTgChatId = (v: unknown): v is string => typeof v === "string" && /^-?\d{1,20}$/.test(v);
const validTgUserId = (v: unknown): v is string => typeof v === "string" && /^\d{1,20}$/.test(v);

export interface TgChatMember {
  status: "creator" | "administrator" | "member" | "restricted" | "left" | "kicked";
  user: { id: number; is_bot?: boolean; username?: string; first_name?: string; last_name?: string };
  can_be_edited?: boolean;
  can_manage_chat?: boolean;
  can_delete_messages?: boolean;
  can_manage_video_chats?: boolean;
  can_restrict_members?: boolean;
  can_promote_members?: boolean;
  can_change_info?: boolean;
  can_invite_users?: boolean;
  can_pin_messages?: boolean;
  custom_title?: string;
}

class TelegramApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly description?: string) {
    super(message);
  }
}

export async function tgBotApi<T = unknown>(
  token: string | undefined,
  method: string,
  payload: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
): Promise<T> {
  if (!token || /[\r\n]/.test(token)) {
    throw new TelegramApiError("Thiếu Telegram bot token hợp lệ.", 401);
  }
  if (!/^[a-zA-Z0-9_]{2,64}$/.test(method)) {
    throw new TelegramApiError("Telegram API method không hợp lệ.", 400);
  }
  let res: Response;
  try {
    res = await fetcher(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new TelegramApiError("Telegram không phản hồi trong thời gian cho phép.", 504);
  }
  const MAX_TG_RESPONSE_BYTES = 256 * 1024;
  let parsed: { ok?: boolean; result?: T; description?: string; error_code?: number } | undefined;
  const reader = res.body?.getReader();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_TG_RESPONSE_BYTES) {
          await reader.cancel();
          throw new TelegramApiError("Telegram trả phản hồi vượt giới hạn bộ nhớ cho phép.", 502);
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof TelegramApiError) throw error;
      throw new TelegramApiError("Không đọc được phản hồi từ Telegram.", 502);
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes)) as { ok?: boolean; result?: T; description?: string; error_code?: number };
    } catch {
      parsed = undefined;
    }
  }
  if (!res.ok || !parsed?.ok) {
    const code = parsed?.error_code ?? res.status;
    const desc = typeof parsed?.description === "string" ? parsed.description : "";
    throw new TelegramApiError(`Telegram HTTP ${code}`, code, desc);
  }
  return parsed.result as T;
}

function friendlyTelegramError(error: unknown, rightHint?: string): string {
  if (error instanceof TelegramApiError) {
    const d = (error.description ?? "").toLowerCase();
    if (error.status === 429 || d.includes("too many requests")) {
      return "Telegram đang giới hạn tốc độ (HTTP 429). Vui lòng chờ vài giây rồi thử lại.";
    }
    if (error.status === 403 || d.includes("not enough rights") || d.includes("chat_admin_required") || d.includes("have no rights")) {
      return rightHint
        ? `Bot chưa được cấp đủ quyền quản trị trong nhóm Telegram này (${rightHint}). Hãy vào Group Info -> Administrators để bật quyền cho bot.`
        : "Bot thiếu quyền quản trị cần thiết trong nhóm Telegram này.";
    }
    if (d.includes("user is an administrator") || d.includes("chat_owner") || d.includes("can't remove chat owner")) {
      return "Không thể thực hiện thao tác này lên Chủ nhóm hoặc Quản trị viên khác của nhóm Telegram.";
    }
    if (d.includes("user_not_participant") || d.includes("user not found")) {
      return "Không tìm thấy thành viên được yêu cầu trong nhóm Telegram.";
    }
    if (d.includes("message to delete not found") || d.includes("message can't be deleted")) {
      return "Không thể xóa tin nhắn (đã bị xóa trước đó, quá 48 giờ, hoặc bot thiếu quyền Delete Messages).";
    }
    if (d.includes("message to pin not found")) {
      return "Không tìm thấy tin nhắn cần ghim.";
    }
    return error.message;
  }
  return error instanceof Error ? error.message : "Không thể thực thi thao tác Telegram lúc này.";
}

function tgOwners(env: NLEnv): Set<string> {
  return new Set((env.TELEGRAM_OWNER_IDS ?? "").split(",").map(x => x.trim()).filter(x => /^\d{1,20}$/.test(x)));
}

/**
 * 2-layer Telegram admin verification:
 * Layer 1: Bot Owner (TELEGRAM_OWNER_IDS) or Scoped Bot Manager (`tg:<id>` with use_moderation / manage_guild_ai).
 * Layer 2: Verified Native Telegram Group Creator or Administrator via live `getChatMember`.
 * Native group admins NEVER inherit bot manager tier, DM access, or quota exemption.
 */
export async function resolveTelegramNLAdmin(
  env: NLEnv,
  db: D1Database,
  chatId: string,
  actorId: string,
  tier: UserTier,
  fetcher: typeof fetch = fetch,
): Promise<{
  isAdmin: boolean;
  roleSource: NLAdminContext["sender"]["roleSource"];
  actorMember?: TgChatMember;
}> {
  if (!validTgChatId(chatId) || !validTgUserId(actorId)) {
    return { isAdmin: false, roleSource: "none" };
  }
  const scopeId = `tg:${chatId}`;
  if (tgOwners(env).has(actorId)) {
    return { isAdmin: true, roleSource: "bot_owner" };
  }
  if (tier === "manager") {
    const actorKey = `tg:${actorId}`;
    const [canMod, canAi] = await Promise.all([
      hasCapability(env, db, actorKey, "use_moderation", scopeId),
      hasCapability(env, db, actorKey, "manage_guild_ai", scopeId),
    ]);
    if (canMod || canAi) {
      return { isAdmin: true, roleSource: "bot_manager" };
    }
  }
  if (!env.TELEGRAM_BOT_TOKEN) return { isAdmin: false, roleSource: "none" };
  try {
    const member = await tgBotApi<TgChatMember>(env.TELEGRAM_BOT_TOKEN, "getChatMember", {
      chat_id: chatId,
      user_id: Number(actorId),
    }, fetcher);
    if (member.status === "creator") {
      return { isAdmin: true, roleSource: "platform_owner", actorMember: member };
    }
    if (member.status === "administrator") {
      return { isAdmin: true, roleSource: "platform_admin", actorMember: member };
    }
  } catch {
    return { isAdmin: false, roleSource: "none" };
  }
  return { isAdmin: false, roleSource: "none" };
}

export const TELEGRAM_TOOLS: ToolDefinition[] = [
  // --- 10 SHARED MODERATION TOOLS ---
  {
    name: "kick_member",
    description: "Đuổi (kick) một thành viên khỏi nhóm Telegram (vẫn có thể tự vào lại nếu có link mời). Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Telegram User ID dạng số (lấy từ targets hoặc reply)." },
        reason: { type: "string", description: "Lý do kick." },
      },
      required: ["user_id"],
    },
  },
  {
    name: "ban_member",
    description: "Cấm (ban) một thành viên khỏi nhóm Telegram. Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Telegram User ID cần ban." },
        duration_minutes: { type: "integer", description: "Tuỳ chọn: số phút cấm tạm thời (0 hoặc bỏ trống = ban vĩnh viễn).", minimum: 0, maximum: 525600 },
        revoke_messages: { type: "boolean", description: "Xóa toàn bộ tin nhắn gần đây của người này." },
        reason: { type: "string", description: "Lý do ban." },
      },
      required: ["user_id"],
    },
  },
  {
    name: "unban_member",
    description: "Gỡ cấm (unban) một người dùng khỏi nhóm Telegram. Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Telegram User ID cần gỡ ban." },
      },
      required: ["user_id"],
    },
  },
  {
    name: "mute_member",
    description: "Cấm chat (mute / restrict) một thành viên trong nhóm Telegram trong một khoảng thời gian (phút).",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Telegram User ID cần mute." },
        duration_minutes: { type: "integer", description: "Thời lượng mute tính bằng phút (1 đến 525600, mặc định 10).", minimum: 1, maximum: 525600 },
        reason: { type: "string", description: "Lý do mute." },
      },
      required: ["user_id", "duration_minutes"],
    },
  },
  {
    name: "unmute_member",
    description: "Gỡ cấm chat (unmute) cho một thành viên trong nhóm Telegram.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Telegram User ID cần gỡ mute." },
      },
      required: ["user_id"],
    },
  },
  {
    name: "delete_messages",
    description: "Xóa một hoặc nhiều tin nhắn trong nhóm Telegram theo message_ids. Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        message_ids: {
          type: "array",
          items: { type: "integer" },
          description: "Danh sách Message ID cần xóa (1 đến 50 tin nhắn).",
        },
      },
      required: ["message_ids"],
    },
  },
  {
    name: "set_slowmode",
    description: "Đặt chế độ chậm (slowmode) cho nhóm Telegram (lưu ý: Telegram Bot API hiện giới hạn chỉ đặt Slow Mode trực tiếp trong cài đặt Permissions của nhóm).",
    parameters: {
      type: "object",
      properties: {
        seconds: { type: "integer", description: "Số giây slowmode mong muốn.", minimum: 0, maximum: 3600 },
      },
      required: ["seconds"],
    },
  },
  {
    name: "pin_message",
    description: "Ghim một tin nhắn trong nhóm Telegram (có thể dùng ID tin nhắn được reply).",
    parameters: {
      type: "object",
      properties: {
        message_id: { type: "integer", description: "Message ID cần ghim." },
        disable_notification: { type: "boolean", description: "Ghim im lặng không gửi thông báo (mặc định false)." },
      },
      required: ["message_id"],
    },
  },
  {
    name: "unpin_message",
    description: "Bỏ ghim một tin nhắn cụ thể hoặc bỏ ghim tất cả tin nhắn trong nhóm Telegram.",
    parameters: {
      type: "object",
      properties: {
        message_id: { type: "integer", description: "Message ID cần bỏ ghim (bỏ trống nếu dùng unpin_all)." },
        unpin_all: { type: "boolean", description: "true để bỏ ghim tất cả tin nhắn trong nhóm." },
      },
    },
  },
  {
    name: "toggle_antispam",
    description: "Bật hoặc tắt hệ thống Anti-Spam tự động (lọc link lừa đảo & chống spam tin nhắn) cho nhóm Telegram này.",
    parameters: {
      type: "object",
      properties: {
        enabled: { type: "boolean", description: "true để bật Anti-Spam, false để tắt." },
      },
      required: ["enabled"],
    },
  },

  // --- 8 TELEGRAM-SPECIFIC TOOLS ---
  {
    name: "set_chat_title",
    description: "Đổi tên (tiêu đề) của nhóm Telegram hiện tại.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Tên mới của nhóm Telegram (1 đến 128 ký tự)." },
      },
      required: ["title"],
    },
  },
  {
    name: "set_chat_description",
    description: "Đổi phần mô tả (description) của nhóm Telegram hiện tại.",
    parameters: {
      type: "object",
      properties: {
        description: { type: "string", description: "Mô tả mới của nhóm (tối đa 255 ký tự)." },
      },
      required: ["description"],
    },
  },
  {
    name: "create_invite_link",
    description: "Tạo link mời (invite link) mới vào nhóm Telegram hiện tại.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Tên gợi nhớ cho link mời (tối đa 32 ký tự)." },
        expire_minutes: { type: "integer", description: "Thời hạn hiệu lực tính bằng phút (tuỳ chọn).", minimum: 1, maximum: 525600 },
        member_limit: { type: "integer", description: "Giới hạn số người tham gia qua link (1 đến 99999, tuỳ chọn).", minimum: 1, maximum: 99999 },
      },
    },
  },
  {
    name: "lock_chat",
    description: "Khóa chat nhóm Telegram (tạm thời tắt quyền gửi tin nhắn & media của thành viên thường, chỉ admin nhắn được).",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Lý do khóa nhóm." },
      },
    },
  },
  {
    name: "unlock_chat",
    description: "Mở khóa chat nhóm Telegram (khôi phục quyền gửi tin nhắn & media cho thành viên).",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Lý do mở khóa." },
      },
    },
  },
  {
    name: "promote_admin",
    description: "Bổ nhiệm một thành viên làm Quản trị viên (Admin) trong nhóm Telegram. Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Telegram User ID cần bổ nhiệm làm admin." },
        custom_title: { type: "string", description: "Danh hiệu quản trị tuỳ chọn (tối đa 16 ký tự)." },
        can_delete_messages: { type: "boolean", description: "Quyền xóa tin nhắn (mặc định true)." },
        can_restrict_members: { type: "boolean", description: "Quyền mute/kick/ban thành viên (mặc định true)." },
        can_pin_messages: { type: "boolean", description: "Quyền ghim tin nhắn (mặc định true)." },
        can_invite_users: { type: "boolean", description: "Quyền mời thành viên (mặc định true)." },
        can_change_info: { type: "boolean", description: "Quyền sửa thông tin nhóm (mặc định false)." },
      },
      required: ["user_id"],
    },
  },
  {
    name: "demote_admin",
    description: "Gỡ quyền Quản trị viên (demote) của một admin trong nhóm Telegram. Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Telegram User ID cần gỡ quyền admin." },
      },
      required: ["user_id"],
    },
  },
  {
    name: "get_chat_admins",
    description: "Liệt kê danh sách Chủ nhóm và các Quản trị viên hiện tại của nhóm Telegram.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
];

function resolveTgTargetUserId(raw: unknown, targets: NLTargetRef[]): string {
  const s = typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
  if (/^\d{1,20}$/.test(s)) return s;
  if (s) {
    const clean = s.replace(/^@/, "").toLowerCase();
    const matched = targets.find(
      t => t.username?.toLowerCase() === clean || t.displayName?.toLowerCase() === clean,
    );
    if (matched && validTgUserId(matched.id)) return matched.id;
  }
  if (!s && targets.length === 1 && validTgUserId(targets[0].id)) return targets[0].id;
  return "";
}

type TelegramAdminRight =
  | "can_restrict_members"
  | "can_delete_messages"
  | "can_pin_messages"
  | "can_change_info"
  | "can_invite_users"
  | "can_promote_members"
  | "any_mod";

const TELEGRAM_RIGHT_LABELS: Record<TelegramAdminRight, string> = {
  can_restrict_members: "Ban Users / Restrict Members",
  can_delete_messages: "Delete Messages",
  can_pin_messages: "Pin Messages",
  can_change_info: "Change Group Info",
  can_invite_users: "Invite Users via Link",
  can_promote_members: "Add New Admins",
  any_mod: "quản trị nội dung nhóm",
};

/** Prevent a limited Telegram sub-admin from escalating privileges through the bot's broader rights. */
async function verifyTelegramActorRight(
  token: string | undefined,
  chatId: string,
  actorId: string,
  actorRoleSource: NLAdminContext["sender"]["roleSource"],
  requiredRight: TelegramAdminRight,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (actorRoleSource === "bot_owner" || actorRoleSource === "bot_manager" || actorRoleSource === "platform_owner") {
    return;
  }
  const actor = await tgBotApi<TgChatMember>(token, "getChatMember", { chat_id: chatId, user_id: Number(actorId) }, fetcher);
  if (actor.status === "creator") return;
  if (actor.status !== "administrator") {
    throw new TelegramApiError("Bạn không còn là Quản trị viên trong nhóm Telegram này.", 403);
  }
  const ok = requiredRight === "any_mod"
    ? Boolean(actor.can_delete_messages || actor.can_restrict_members || actor.can_change_info || actor.can_manage_chat)
    : Boolean(actor[requiredRight]);
  if (!ok) {
    throw new TelegramApiError(`Tài khoản Quản trị viên của bạn chưa có quyền ${TELEGRAM_RIGHT_LABELS[requiredRight]} trong nhóm này.`, 403);
  }
}

async function verifyTelegramTargetGuard(
  token: string | undefined,
  chatId: string,
  actorId: string,
  targetId: string,
  actorRoleSource: NLAdminContext["sender"]["roleSource"],
  options: { allowAdminTarget?: boolean; requireTargetCheck?: boolean } = {},
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (targetId === actorId) {
    throw new TelegramApiError("Không thể thực hiện thao tác quản trị lên chính bạn.", 400);
  }
  const me = await tgBotApi<{ id: number }>(token, "getMe", {}, fetcher);
  if (String(me.id) === targetId) {
    throw new TelegramApiError("Không thể thực hiện thao tác này lên chính Bot.", 400);
  }
  if (options.requireTargetCheck === false) return;
  const target = await tgBotApi<TgChatMember>(token, "getChatMember", { chat_id: chatId, user_id: Number(targetId) }, fetcher);
  if (target.status === "creator") {
    throw new TelegramApiError("Không thể thực hiện thao tác quản trị lên Chủ nhóm (Creator).", 403);
  }
  if (target.status === "administrator") {
    if (!options.allowAdminTarget) {
      throw new TelegramApiError("Không thể thực hiện thao tác phạt lên Quản trị viên khác của nhóm.", 403);
    }
    if (actorRoleSource !== "platform_owner" && actorRoleSource !== "bot_owner") {
      const actorMember = await tgBotApi<TgChatMember>(token, "getChatMember", { chat_id: chatId, user_id: Number(actorId) }, fetcher);
      if (actorMember.status !== "creator") {
        throw new TelegramApiError("Chỉ Chủ nhóm mới có quyền gỡ quyền Quản trị viên khác.", 403);
      }
    }
  }
}

export async function executeTelegramTool(
  env: NLEnv,
  db: D1Database,
  ctx: NLAdminContext,
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  options: { dryRunForConfirmation?: boolean; fetcher?: typeof fetch } = {},
): Promise<NLToolExecutionResult> {
  const fetcher = options.fetcher ?? fetch;
  const chatId = ctx.chatId;
  const token = env.TELEGRAM_BOT_TOKEN;
  const dryRun = Boolean(options.dryRunForConfirmation);

  const fail = (status: "denied" | "failed", code: string, summary: string): NLToolExecutionResult => ({
    toolCallId,
    toolName,
    executionMode: dryRun ? "pending_confirmation" : "immediate",
    ok: false,
    status,
    code,
    summary,
  });

  const stage = (targetId: string, label: string, normalizedArgs: Record<string, unknown>): NLToolExecutionResult => ({
    toolCallId,
    toolName,
    executionMode: "pending_confirmation",
    ok: true,
    status: "pending_confirmation",
    code: "PENDING_CONFIRMATION",
    summary: `Đã kiểm tra hợp lệ và đưa vào hàng chờ xác nhận 1 chạm: ${label}`,
    pendingAction: { toolName, args: normalizedArgs, label, targetId },
  });

  if (toolName === "toggle_antispam") {
    try {
      await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "any_mod", fetcher);
    } catch (error) {
      return fail("denied", "GUARDRAIL_DENIED", friendlyTelegramError(error));
    }
    const enabled = Boolean(args.enabled);
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(ctx.scopeId),
      db.prepare("UPDATE bot_ai_settings SET antispam_enabled = ?, version = version + 1 WHERE scope_id = ?")
        .bind(enabled ? 1 : 0, ctx.scopeId),
    ]);
    return {
      toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
      summary: enabled ? "Đã BẬT Anti-Spam tự động (lọc link lừa đảo & chống spam tin nhắn) cho nhóm Telegram." : "Đã TẮT Anti-Spam tự động cho nhóm Telegram.",
    };
  }

  if (toolName === "set_slowmode") {
    const seconds = Math.max(0, Math.min(3600, Math.floor(Number(args.seconds) || 0)));
    return {
      toolCallId, toolName, executionMode: "immediate", ok: false, status: "failed", code: "TELEGRAM_API_UNSUPPORTED",
      summary: `Telegram Bot API hiện không hỗ trợ bot tự đặt Slow Mode (${seconds}s) từ xa. Quản trị viên vui lòng vào Group Info -> Edit -> Permissions -> Slow Mode trong ứng dụng Telegram để chỉnh trực tiếp.`,
    };
  }

  let rightHint = "";
  try {
    switch (toolName) {
      case "get_chat_admins": {
        const admins = await tgBotApi<TgChatMember[]>(token, "getChatAdministrators", { chat_id: chatId }, fetcher);
        const lines = admins.slice(0, 30).map(a => {
          const name = [a.user.first_name, a.user.last_name].filter(Boolean).join(" ") || a.user.username || String(a.user.id);
          const role = a.status === "creator" ? "Chủ nhóm" : (a.custom_title ? `Admin (${a.custom_title})` : "Admin");
          return `${name}${a.user.username ? ` (@${a.user.username})` : ""} [ID:${a.user.id}] — ${role}`;
        });
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: `Danh sách ${admins.length} quản trị viên nhóm: ${lines.join("; ")}`,
        };
      }

      case "kick_member": {
        rightHint = "Ban Users (can_restrict_members)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_restrict_members", fetcher);
        const userId = resolveTgTargetUserId(args.user_id, ctx.targets);
        if (!validTgUserId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được Telegram User ID hợp lệ (hãy reply tin nhắn hoặc mention người có ID rõ ràng).");
        await verifyTelegramTargetGuard(token, chatId, ctx.sender.id, userId, ctx.sender.roleSource, {}, fetcher);
        const reason = String(args.reason ?? "").trim().slice(0, 200);
        if (dryRun) return stage(userId, `Đuổi (kick) thành viên ID ${userId}${reason ? ` — ${reason}` : ""}`, { user_id: userId, reason });
        await tgBotApi(token, "banChatMember", { chat_id: chatId, user_id: Number(userId) }, fetcher);
        await tgBotApi(token, "unbanChatMember", { chat_id: chatId, user_id: Number(userId), only_if_banned: true }, fetcher);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã đuổi (kick) thành viên ID ${userId} khỏi nhóm Telegram.` };
      }

      case "ban_member": {
        rightHint = "Ban Users (can_restrict_members)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_restrict_members", fetcher);
        const userId = resolveTgTargetUserId(args.user_id, ctx.targets);
        if (!validTgUserId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được Telegram User ID hợp lệ để ban.");
        await verifyTelegramTargetGuard(token, chatId, ctx.sender.id, userId, ctx.sender.roleSource, {}, fetcher);
        const mins = Math.max(0, Math.min(525_600, Math.floor(Number(args.duration_minutes) || 0)));
        const revoke = Boolean(args.revoke_messages);
        const reason = String(args.reason ?? "").trim().slice(0, 200);
        if (dryRun) {
          return stage(userId, `Ban thành viên ID ${userId}${mins > 0 ? ` trong ${mins} phút` : " vĩnh viễn"}${reason ? ` — ${reason}` : ""}`, { user_id: userId, duration_minutes: mins, revoke_messages: revoke, reason });
        }
        const untilDate = mins > 0 ? Math.floor(Date.now() / 1000) + Math.max(60, mins * 60) : undefined;
        await tgBotApi(token, "banChatMember", {
          chat_id: chatId,
          user_id: Number(userId),
          ...(untilDate ? { until_date: untilDate } : {}),
          ...(revoke ? { revoke_messages: true } : {}),
        }, fetcher);
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: `Đã ban thành viên ID ${userId}${mins > 0 ? ` trong ${mins} phút` : " vĩnh viễn"}.`,
        };
      }

      case "unban_member": {
        rightHint = "Ban Users (can_restrict_members)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_restrict_members", fetcher);
        const userId = resolveTgTargetUserId(args.user_id, ctx.targets);
        if (!validTgUserId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được Telegram User ID hợp lệ để gỡ ban.");
        await verifyTelegramTargetGuard(token, chatId, ctx.sender.id, userId, ctx.sender.roleSource, { requireTargetCheck: false }, fetcher);
        if (dryRun) return stage(userId, `Gỡ ban (unban) người dùng ID ${userId}`, { user_id: userId });
        await tgBotApi(token, "unbanChatMember", { chat_id: chatId, user_id: Number(userId), only_if_banned: true }, fetcher);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã gỡ ban cho người dùng ID ${userId}.` };
      }

      case "mute_member": {
        rightHint = "Ban Users (can_restrict_members)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_restrict_members", fetcher);
        const userId = resolveTgTargetUserId(args.user_id, ctx.targets);
        if (!validTgUserId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được Telegram User ID hợp lệ để mute.");
        await verifyTelegramTargetGuard(token, chatId, ctx.sender.id, userId, ctx.sender.roleSource, {}, fetcher);
        const mins = Math.max(1, Math.min(525_600, Math.floor(Number(args.duration_minutes) || 10)));
        const untilDate = Math.floor(Date.now() / 1000) + Math.max(60, mins * 60);
        await tgBotApi(token, "restrictChatMember", {
          chat_id: chatId,
          user_id: Number(userId),
          until_date: untilDate,
          permissions: {
            can_send_messages: false,
            can_send_audios: false,
            can_send_documents: false,
            can_send_photos: false,
            can_send_videos: false,
            can_send_video_notes: false,
            can_send_voice_notes: false,
            can_send_polls: false,
            can_send_other_messages: false,
            can_add_web_page_previews: false,
          },
        }, fetcher);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã cấm chat (mute) thành viên ID ${userId} trong ${mins} phút.` };
      }

      case "unmute_member": {
        rightHint = "Ban Users (can_restrict_members)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_restrict_members", fetcher);
        const userId = resolveTgTargetUserId(args.user_id, ctx.targets);
        if (!validTgUserId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được Telegram User ID hợp lệ để gỡ mute.");
        await verifyTelegramTargetGuard(token, chatId, ctx.sender.id, userId, ctx.sender.roleSource, {}, fetcher);
        await tgBotApi(token, "restrictChatMember", {
          chat_id: chatId,
          user_id: Number(userId),
          permissions: {
            can_send_messages: true,
            can_send_audios: true,
            can_send_documents: true,
            can_send_photos: true,
            can_send_videos: true,
            can_send_video_notes: true,
            can_send_voice_notes: true,
            can_send_polls: true,
            can_send_other_messages: true,
            can_add_web_page_previews: true,
          },
        }, fetcher);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã gỡ cấm chat (unmute) cho thành viên ID ${userId}.` };
      }

      case "delete_messages": {
        rightHint = "Delete Messages (can_delete_messages)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_delete_messages", fetcher);
        const ids = Array.isArray(args.message_ids)
          ? [...new Set(args.message_ids.map(x => Number(x)).filter(n => Number.isInteger(n) && n > 0))].slice(0, 50)
          : [];
        if (ids.length === 0) return fail("failed", "INVALID_ARGS", "Thiếu danh sách message_ids hợp lệ cần xóa.");
        if (dryRun) return stage(String(ids[0]), `Xóa ${ids.length} tin nhắn trong nhóm Telegram (ID: ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? "..." : ""})`, { message_ids: ids });
        if (ids.length === 1) {
          await tgBotApi(token, "deleteMessage", { chat_id: chatId, message_id: ids[0] }, fetcher);
        } else {
          await tgBotApi(token, "deleteMessages", { chat_id: chatId, message_ids: ids }, fetcher);
        }
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã xóa ${ids.length} tin nhắn trong nhóm Telegram.` };
      }

      case "pin_message": {
        rightHint = "Pin Messages (can_pin_messages)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_pin_messages", fetcher);
        const msgId = Number(args.message_id);
        if (!Number.isInteger(msgId) || msgId <= 0) return fail("failed", "INVALID_ARGS", "Thiếu message_id hợp lệ để ghim.");
        await tgBotApi(token, "pinChatMessage", {
          chat_id: chatId,
          message_id: msgId,
          disable_notification: Boolean(args.disable_notification),
        }, fetcher);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã ghim tin nhắn #${msgId}.` };
      }

      case "unpin_message": {
        rightHint = "Pin Messages (can_pin_messages)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_pin_messages", fetcher);
        if (args.unpin_all === true) {
          await tgBotApi(token, "unpinAllChatMessages", { chat_id: chatId }, fetcher);
          return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: "Đã bỏ ghim toàn bộ tin nhắn trong nhóm Telegram." };
        }
        const msgId = Number(args.message_id);
        await tgBotApi(token, "unpinChatMessage", {
          chat_id: chatId,
          ...(Number.isInteger(msgId) && msgId > 0 ? { message_id: msgId } : {}),
        }, fetcher);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: msgId > 0 ? `Đã bỏ ghim tin nhắn #${msgId}.` : "Đã bỏ ghim tin nhắn ghim gần nhất." };
      }

      case "set_chat_title": {
        rightHint = "Change Group Info (can_change_info)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_change_info", fetcher);
        const title = String(args.title ?? "").trim().slice(0, 128);
        if (!title) return fail("failed", "INVALID_ARGS", "Thiếu tiêu đề mới cho nhóm Telegram.");
        await tgBotApi(token, "setChatTitle", { chat_id: chatId, title }, fetcher);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã đổi tên nhóm thành "${title}".` };
      }

      case "set_chat_description": {
        rightHint = "Change Group Info (can_change_info)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_change_info", fetcher);
        const description = String(args.description ?? "").trim().slice(0, 255);
        await tgBotApi(token, "setChatDescription", { chat_id: chatId, description }, fetcher);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: description ? "Đã cập nhật mô tả nhóm Telegram." : "Đã xóa mô tả nhóm Telegram." };
      }

      case "create_invite_link": {
        rightHint = "Invite Users via Link (can_invite_users)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_invite_users", fetcher);
        const payload: Record<string, unknown> = { chat_id: chatId };
        if (typeof args.name === "string" && args.name.trim()) payload.name = args.name.trim().slice(0, 32);
        const expireMins = Number(args.expire_minutes);
        if (Number.isFinite(expireMins) && expireMins >= 1) {
          payload.expire_date = Math.floor(Date.now() / 1000) + Math.min(525_600, Math.floor(expireMins)) * 60;
        }
        const memberLimit = Number(args.member_limit);
        if (Number.isInteger(memberLimit) && memberLimit >= 1 && memberLimit <= 99_999) {
          payload.member_limit = memberLimit;
        }
        const link = await tgBotApi<{ invite_link: string }>(token, "createChatInviteLink", payload, fetcher);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã tạo link mời nhóm: ${link.invite_link}` };
      }

      case "lock_chat":
      case "unlock_chat": {
        rightHint = "Ban Users / Restrict Members (can_restrict_members)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_restrict_members", fetcher);
        const unlocked = toolName === "unlock_chat";
        await tgBotApi(token, "setChatPermissions", {
          chat_id: chatId,
          permissions: {
            can_send_messages: unlocked,
            can_send_audios: unlocked,
            can_send_documents: unlocked,
            can_send_photos: unlocked,
            can_send_videos: unlocked,
            can_send_video_notes: unlocked,
            can_send_voice_notes: unlocked,
            can_send_polls: unlocked,
            can_send_other_messages: unlocked,
            can_add_web_page_previews: unlocked,
          },
        }, fetcher);
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: unlocked ? "Đã mở khóa chat cho thành viên trong nhóm Telegram." : "Đã khóa chat nhóm Telegram (chỉ quản trị viên được gửi tin nhắn).",
        };
      }

      case "promote_admin": {
        rightHint = "Add New Admins (can_promote_members)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_promote_members", fetcher);
        const userId = resolveTgTargetUserId(args.user_id, ctx.targets);
        if (!validTgUserId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được Telegram User ID hợp lệ để bổ nhiệm admin.");
        await verifyTelegramTargetGuard(token, chatId, ctx.sender.id, userId, ctx.sender.roleSource, { allowAdminTarget: true }, fetcher);
        const rights = {
          can_manage_chat: true,
          can_delete_messages: args.can_delete_messages !== false,
          can_restrict_members: args.can_restrict_members !== false,
          can_pin_messages: args.can_pin_messages !== false,
          can_invite_users: args.can_invite_users !== false,
          can_change_info: Boolean(args.can_change_info),
          can_promote_members: false, // Never delegate promote_members via NL tool
        };
        const customTitle = typeof args.custom_title === "string" ? args.custom_title.trim().slice(0, 16) : "";
        if (dryRun) {
          return stage(userId, `Bổ nhiệm thành viên ID ${userId} làm Quản trị viên nhóm${customTitle ? ` (${customTitle})` : ""}`, { user_id: userId, ...rights, custom_title: customTitle });
        }
        await tgBotApi(token, "promoteChatMember", { chat_id: chatId, user_id: Number(userId), ...rights }, fetcher);
        if (customTitle) {
          await tgBotApi(token, "setChatAdministratorCustomTitle", { chat_id: chatId, user_id: Number(userId), custom_title: customTitle }, fetcher).catch(() => undefined);
        }
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã bổ nhiệm thành viên ID ${userId} làm Quản trị viên nhóm Telegram.` };
      }

      case "demote_admin": {
        rightHint = "Add New Admins (can_promote_members)";
        await verifyTelegramActorRight(token, chatId, ctx.sender.id, ctx.sender.roleSource, "can_promote_members", fetcher);
        const userId = resolveTgTargetUserId(args.user_id, ctx.targets);
        if (!validTgUserId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được Telegram User ID hợp lệ để gỡ quyền admin.");
        await verifyTelegramTargetGuard(token, chatId, ctx.sender.id, userId, ctx.sender.roleSource, { allowAdminTarget: true }, fetcher);
        if (dryRun) return stage(userId, `Gỡ quyền Quản trị viên (demote) của thành viên ID ${userId}`, { user_id: userId });
        await tgBotApi(token, "promoteChatMember", {
          chat_id: chatId,
          user_id: Number(userId),
          is_anonymous: false,
          can_manage_chat: false,
          can_delete_messages: false,
          can_manage_video_chats: false,
          can_restrict_members: false,
          can_promote_members: false,
          can_change_info: false,
          can_invite_users: false,
          can_pin_messages: false,
          can_manage_topics: false,
        }, fetcher);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã gỡ quyền Quản trị viên của thành viên ID ${userId}.` };
      }

      default:
        return fail("denied", "UNKNOWN_TELEGRAM_TOOL", `Công cụ "${toolName}" không tồn tại trên Telegram.`);
    }
  } catch (error) {
    const denied = error instanceof TelegramApiError && (error.status === 403 || /Chủ nhóm|Quản trị viên|chính bạn|chính Bot/i.test(error.message));
    return fail(denied ? "denied" : "failed", denied ? "GUARDRAIL_DENIED" : "TELEGRAM_API_ERROR", friendlyTelegramError(error, rightHint));
  }
}
