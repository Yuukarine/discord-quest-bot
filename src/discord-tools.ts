import {
  AdminError,
  DiscordAdminREST,
  DiscordPermission,
  validDiscordId,
  type Guild,
  type GuildMember,
  type GuildRole,
} from "./discord-admin";
import type { ToolDefinition } from "./llm";
import type { NLAdminContext, NLEnv, NLTargetRef, NLToolExecutionResult } from "./nl-moderation";
import { hasCapability, isOwner, type UserTier } from "./permissions";

export const DiscordExtendedPermission = {
  ...DiscordPermission,
  MANAGE_CHANNELS: 16n,
  MANAGE_ROLES: 1n << 28n,
  MANAGE_NICKNAMES: 1n << 27n,
  SEND_MESSAGES: 1n << 11n,
  CREATE_INSTANT_INVITE: 1n,
} as const;

/** Permissions that escalate a Discord role assignment/removal to 1-tap confirmation. */
export const DISCORD_DANGEROUS_ROLE_MASK =
  DiscordExtendedPermission.ADMINISTRATOR |
  DiscordExtendedPermission.MANAGE_GUILD |
  DiscordExtendedPermission.MANAGE_ROLES |
  DiscordExtendedPermission.BAN_MEMBERS |
  DiscordExtendedPermission.KICK_MEMBERS |
  DiscordExtendedPermission.MANAGE_CHANNELS;

export interface DiscordChannelSummary {
  id: string;
  guild_id?: string;
  name: string;
  type: number;
  parent_id?: string | null;
  position?: number;
  topic?: string | null;
  permission_overwrites?: Array<{ id: string; type: number; allow: string; deny: string }>;
}

export interface DiscordGuildRoleFull extends GuildRole {
  name?: string;
  color?: number;
  managed?: boolean;
}

export interface DiscordGuildState {
  guildId: string;
  botId: string;
  actorId: string;
  rest: DiscordAdminREST;
  guild: Guild;
  actor: GuildMember;
  bot: GuildMember;
  roles: DiscordGuildRoleFull[];
}

export function memberPermBits(member: GuildMember, roles: GuildRole[], guildId: string): bigint {
  if (!member || !Array.isArray(member.roles)) return 0n;
  const ids = new Set([guildId, ...member.roles]);
  return roles.filter(r => ids.has(r.id)).reduce((bits, role) => bits | BigInt(role.permissions), 0n);
}

export function hasDiscordPerm(bits: bigint, required: bigint): boolean {
  return (bits & DiscordExtendedPermission.ADMINISTRATOR) !== 0n || (bits & required) === required;
}

export function highestRolePosition(member: GuildMember, roles: GuildRole[]): number {
  let max = 0;
  for (const role of roles) {
    if (member.roles.includes(role.id) && role.position > max) max = role.position;
  }
  return max;
}

export function roleHasDangerousPermissions(role: Pick<GuildRole, "permissions">): boolean {
  try {
    return (BigInt(role.permissions) & DISCORD_DANGEROUS_ROLE_MASK) !== 0n;
  } catch {
    return true;
  }
}

export function isDiscordPlatformModerator(bits: bigint): boolean {
  const modMask =
    DiscordExtendedPermission.ADMINISTRATOR |
    DiscordExtendedPermission.MANAGE_GUILD |
    DiscordExtendedPermission.MANAGE_CHANNELS |
    DiscordExtendedPermission.MANAGE_ROLES |
    DiscordExtendedPermission.KICK_MEMBERS |
    DiscordExtendedPermission.BAN_MEMBERS |
    DiscordExtendedPermission.MODERATE_MEMBERS |
    DiscordExtendedPermission.MANAGE_MESSAGES;
  return (bits & modMask) !== 0n;
}

function friendlyDiscordError(error: unknown, fallbackPermHint?: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (raw.includes("HTTP 403") || raw.includes("403")) {
    return fallbackPermHint
      ? `Bot thiếu quyền Discord cần thiết (${fallbackPermHint}) hoặc role của bot đang thấp hơn mục tiêu.`
      : "Bot thiếu quyền Discord (HTTP 403) hoặc role của bot đang nằm thấp hơn mục tiêu.";
  }
  if (raw.includes("HTTP 429") || raw.includes("429")) {
    return "Discord đang giới hạn tốc độ (HTTP 429). Vui lòng chờ vài giây rồi thử lại.";
  }
  if (raw.includes("HTTP 404") || raw.includes("404")) {
    return "Không tìm thấy thành viên, kênh, role hoặc tin nhắn được yêu cầu trên Discord.";
  }
  if (raw.includes("HTTP 400") || raw.includes("400")) {
    return "Dữ liệu yêu cầu không được Discord chấp nhận (HTTP 400). Kiểm tra lại ID hoặc giới hạn của Discord.";
  }
  if (error instanceof AdminError) return error.message;
  return "Không thể thực thi thao tác trên Discord lúc này. Vui lòng thử lại sau.";
}

/**
 * Resolve 2-layer Discord admin eligibility:
 * Layer 1: Bot Owner or Scoped Bot Manager (use_moderation / manage_guild_ai).
 * Layer 2: Verified Native Discord Server Owner or Admin/Moderator via live Discord REST API.
 * Native Discord admins NEVER gain bot manager tier or quota exemption.
 */
export async function resolveDiscordNLAdmin(
  env: NLEnv,
  db: D1Database,
  guildId: string,
  actorId: string,
  tier: UserTier,
  fetcher: typeof fetch = fetch,
): Promise<{
  isAdmin: boolean;
  roleSource: NLAdminContext["sender"]["roleSource"];
  guildState?: DiscordGuildState;
}> {
  if (!validDiscordId(guildId) || !validDiscordId(actorId)) {
    return { isAdmin: false, roleSource: "none" };
  }
  if (isOwner(env, actorId)) {
    return { isAdmin: true, roleSource: "bot_owner" };
  }
  if (tier === "manager") {
    const [canMod, canAi] = await Promise.all([
      hasCapability(env, db, actorId, "use_moderation", guildId),
      hasCapability(env, db, actorId, "manage_guild_ai", guildId),
    ]);
    if (canMod || canAi) {
      return { isAdmin: true, roleSource: "bot_manager" };
    }
  }
  if (!env.DISCORD_BOT_TOKEN) return { isAdmin: false, roleSource: "none" };
  try {
    const state = await loadDiscordGuildState(env, guildId, actorId, fetcher);
    if (state.guild.owner_id === actorId) {
      return { isAdmin: true, roleSource: "platform_owner", guildState: state };
    }
    const actorBits = memberPermBits(state.actor, state.roles, guildId);
    if (isDiscordPlatformModerator(actorBits)) {
      return { isAdmin: true, roleSource: "platform_admin", guildState: state };
    }
  } catch {
    return { isAdmin: false, roleSource: "none" };
  }
  return { isAdmin: false, roleSource: "none" };
}

export async function loadDiscordGuildState(
  env: NLEnv,
  guildId: string,
  actorId: string,
  fetcher: typeof fetch = fetch,
): Promise<DiscordGuildState> {
  if (!validDiscordId(guildId) || !validDiscordId(actorId)) {
    throw new AdminError("Server ID hoặc User ID Discord không hợp lệ.");
  }
  const rest = new DiscordAdminREST(env.DISCORD_BOT_TOKEN, fetcher);
  const me = await rest.request<{ id: string }>("GET", "/users/@me");
  if (!validDiscordId(me.id)) throw new AdminError("Không xác minh được danh tính bot Discord.");
  const [guild, actor, bot, roles] = await Promise.all([
    rest.request<Guild>("GET", `/guilds/${guildId}`),
    rest.request<GuildMember>("GET", `/guilds/${guildId}/members/${actorId}`),
    rest.request<GuildMember>("GET", `/guilds/${guildId}/members/${me.id}`),
    rest.request<DiscordGuildRoleFull[]>("GET", `/guilds/${guildId}/roles`),
  ]);
  if (guild.id !== guildId || !validDiscordId(guild.owner_id) || actor.user?.id !== actorId || bot.user?.id !== me.id || !Array.isArray(roles)) {
    throw new AdminError("Không xác minh được thông tin server hoặc thành viên Discord.");
  }
  return { guildId, botId: me.id, actorId, rest, guild, actor, bot, roles };
}

/** Compute effective Discord permissions in a channel honoring @everyone, role, and member overwrites. */
export function effectiveChannelPerms(
  member: GuildMember,
  roles: GuildRole[],
  guildId: string,
  ownerId: string,
  channel: Pick<DiscordChannelSummary, "permission_overwrites">,
): bigint {
  let bits = memberPermBits(member, roles, guildId);
  if ((bits & DiscordExtendedPermission.ADMINISTRATOR) !== 0n || member.user?.id === ownerId) {
    return -1n;
  }
  const overwrites = Array.isArray(channel.permission_overwrites) ? channel.permission_overwrites : [];
  const everyone = overwrites.find(x => x.type === 0 && x.id === guildId);
  if (everyone) bits = (bits & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let deny = 0n;
  let allow = 0n;
  for (const ow of overwrites) {
    if (ow.type === 0 && member.roles.includes(ow.id)) {
      deny |= BigInt(ow.deny);
      allow |= BigInt(ow.allow);
    }
  }
  bits = (bits & ~deny) | allow;
  const userOw = overwrites.find(x => x.type === 1 && x.id === member.user?.id);
  if (userOw) bits = (bits & ~BigInt(userOw.deny)) | BigInt(userOw.allow);
  return bits;
}

function canActorSeeChannel(state: DiscordGuildState | undefined, ch: DiscordChannelSummary): boolean {
  if (!state || !Array.isArray(ch.permission_overwrites) || ch.permission_overwrites.length === 0) return true;
  const eff = effectiveChannelPerms(state.actor, state.roles, state.guildId, state.guild.owner_id, ch);
  return hasDiscordPerm(eff, DiscordExtendedPermission.VIEW_CHANNEL);
}

/** Compact sanitized summary of channels and roles for LLM prompt context (untrusted metadata). */
export async function fetchDiscordContextSummary(
  env: NLEnv,
  guildId: string,
  existingState?: DiscordGuildState,
  fetcher: typeof fetch = fetch,
): Promise<{ channelsText: string; rolesText: string }> {
  if (!env.DISCORD_BOT_TOKEN || !validDiscordId(guildId)) {
    return { channelsText: "", rolesText: "" };
  }
  try {
    const rest = existingState?.rest ?? new DiscordAdminREST(env.DISCORD_BOT_TOKEN, fetcher);
    const [channels, roles] = await Promise.all([
      rest.request<DiscordChannelSummary[]>("GET", `/guilds/${guildId}/channels`).catch(() => [] as DiscordChannelSummary[]),
      existingState?.roles ? Promise.resolve(existingState.roles) : rest.request<DiscordGuildRoleFull[]>("GET", `/guilds/${guildId}/roles`).catch(() => [] as DiscordGuildRoleFull[]),
    ]);
    const clean = (s: string | undefined) => (s ?? "").replace(/[\r\n`<>]/g, " ").trim().slice(0, 48);
    const channelsText = channels
      .filter(c => canActorSeeChannel(existingState, c))
      .slice(0, 35)
      .map(c => `#${clean(c.name)} (id:${c.id}, type:${c.type})`)
      .join(", ");
    const rolesText = roles
      .filter(r => r.id !== guildId)
      .sort((a, b) => b.position - a.position)
      .slice(0, 35)
      .map(r => `@${clean(r.name)} (id:${r.id}${roleHasDangerousPermissions(r) ? ", dangerous" : ""})`)
      .join(", ");
    return { channelsText, rolesText };
  } catch {
    return { channelsText: "", rolesText: "" };
  }
}

export const DISCORD_TOOLS: ToolDefinition[] = [
  // --- 10 SHARED MODERATION TOOLS ---
  {
    name: "kick_member",
    description: "Đuổi (kick) một thành viên khỏi server Discord. Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Discord User ID dạng số (lấy từ targets hoặc mention)." },
        reason: { type: "string", description: "Lý do kick (ngắn gọn)." },
      },
      required: ["user_id"],
    },
  },
  {
    name: "ban_member",
    description: "Cấm vĩnh viễn (ban) một thành viên khỏi server Discord. Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Discord User ID dạng số." },
        reason: { type: "string", description: "Lý do ban." },
        delete_message_days: { type: "integer", description: "Số ngày tin nhắn cũ cần xóa (0 đến 7).", minimum: 0, maximum: 7 },
      },
      required: ["user_id"],
    },
  },
  {
    name: "unban_member",
    description: "Gỡ cấm (unban) một người dùng khỏi danh sách ban của server Discord. Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Discord User ID cần gỡ ban." },
        reason: { type: "string", description: "Lý do gỡ ban." },
      },
      required: ["user_id"],
    },
  },
  {
    name: "mute_member",
    description: "Tạm cấm chat / Timeout một thành viên Discord trong một khoảng thời gian (phút).",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Discord User ID cần timeout." },
        duration_minutes: { type: "integer", description: "Thời lượng timeout tính bằng phút (1 đến 40320, mặc định 10).", minimum: 1, maximum: 40320 },
        reason: { type: "string", description: "Lý do cấm chat." },
      },
      required: ["user_id", "duration_minutes"],
    },
  },
  {
    name: "unmute_member",
    description: "Gỡ cấm chat / gỡ Timeout cho một thành viên Discord.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Discord User ID cần gỡ timeout." },
        reason: { type: "string", description: "Lý do gỡ." },
      },
      required: ["user_id"],
    },
  },
  {
    name: "delete_messages",
    description: "Xóa hàng loạt tin nhắn gần đây trong kênh Discord (tối đa 100 tin, trong 14 ngày gần nhất). Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Channel ID cần xóa (bỏ trống để dùng kênh hiện tại)." },
        count: { type: "integer", description: "Số lượng tin nhắn cần xóa (1 đến 100).", minimum: 1, maximum: 100 },
        user_id: { type: "string", description: "Tuỳ chọn: chỉ xóa tin nhắn của User ID này." },
      },
      required: ["count"],
    },
  },
  {
    name: "set_slowmode",
    description: "Đặt chế độ chậm (slowmode) cho kênh Discord hiện tại hoặc kênh chỉ định (0 để tắt, tối đa 21600 giây).",
    parameters: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Channel ID (bỏ trống để dùng kênh hiện tại)." },
        seconds: { type: "integer", description: "Số giây chờ giữa mỗi tin nhắn (0 = tắt slowmode, tối đa 21600).", minimum: 0, maximum: 21600 },
      },
      required: ["seconds"],
    },
  },
  {
    name: "pin_message",
    description: "Ghim một tin nhắn trong kênh Discord.",
    parameters: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Channel ID (bỏ trống để dùng kênh hiện tại)." },
        message_id: { type: "string", description: "Message ID cần ghim." },
      },
      required: ["message_id"],
    },
  },
  {
    name: "unpin_message",
    description: "Bỏ ghim một tin nhắn trong kênh Discord.",
    parameters: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Channel ID (bỏ trống để dùng kênh hiện tại)." },
        message_id: { type: "string", description: "Message ID cần bỏ ghim." },
      },
      required: ["message_id"],
    },
  },
  {
    name: "toggle_antispam",
    description: "Bật hoặc tắt hệ thống tự động lọc link lừa đảo & chống spam tin nhắn (Anti-Spam) cho server Discord này.",
    parameters: {
      type: "object",
      properties: {
        enabled: { type: "boolean", description: "true để bật Anti-Spam, false để tắt." },
      },
      required: ["enabled"],
    },
  },

  // --- 12 DISCORD-SPECIFIC TOOLS ---
  {
    name: "create_channel",
    description: "Tạo kênh mới trên server Discord (text, voice, category, announcement, forum).",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Tên kênh cần tạo (ví dụ: thong-bao)." },
        type: { type: "string", enum: ["text", "voice", "category", "announcement", "forum"], description: "Loại kênh (mặc định text)." },
        topic: { type: "string", description: "Mô tả / chủ đề kênh (tuỳ chọn)." },
        parent_id: { type: "string", description: "Category ID cha (tuỳ chọn)." },
      },
      required: ["name"],
    },
  },
  {
    name: "delete_channel",
    description: "Xóa vĩnh viễn một kênh trên server Discord. Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Channel ID cần xóa." },
        reason: { type: "string", description: "Lý do xóa kênh." },
      },
      required: ["channel_id"],
    },
  },
  {
    name: "rename_channel",
    description: "Đổi tên hoặc chủ đề (topic) của một kênh Discord.",
    parameters: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Channel ID cần đổi tên (bỏ trống để dùng kênh hiện tại)." },
        name: { type: "string", description: "Tên mới của kênh." },
        topic: { type: "string", description: "Chủ đề mới của kênh (tuỳ chọn)." },
      },
      required: ["name"],
    },
  },
  {
    name: "lock_channel",
    description: "Khóa kênh Discord (chặn @everyone gửi tin nhắn trong kênh đó).",
    parameters: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Channel ID cần khóa (bỏ trống để dùng kênh hiện tại)." },
        reason: { type: "string", description: "Lý do khóa kênh." },
      },
    },
  },
  {
    name: "unlock_channel",
    description: "Mở khóa kênh Discord (cho phép @everyone gửi tin nhắn lại).",
    parameters: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Channel ID cần mở khóa (bỏ trống để dùng kênh hiện tại)." },
        reason: { type: "string", description: "Lý do mở khóa." },
      },
    },
  },
  {
    name: "assign_role",
    description: "Gán một role cho thành viên Discord. Nếu role có quyền nguy hiểm (Administrator, ManageGuild, ManageRoles, BanMembers, KickMembers, ManageChannels) sẽ yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Discord User ID của thành viên." },
        role_id: { type: "string", description: "Role ID (ưu tiên dùng ID chính xác từ danh sách role)." },
        role_name: { type: "string", description: "Tên role nếu không có role_id." },
      },
      required: ["user_id"],
    },
  },
  {
    name: "remove_role",
    description: "Gỡ một role khỏi thành viên Discord. Nếu role có quyền nguy hiểm sẽ yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Discord User ID của thành viên." },
        role_id: { type: "string", description: "Role ID cần gỡ." },
        role_name: { type: "string", description: "Tên role nếu không có role_id." },
      },
      required: ["user_id"],
    },
  },
  {
    name: "create_role",
    description: "Tạo một role mới (quyền cơ bản an toàn) trên server Discord.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Tên role cần tạo." },
        color_hex: { type: "string", description: "Mã màu hex tuỳ chọn, ví dụ #3b82f6." },
        hoist: { type: "boolean", description: "Hiển thị riêng biệt trong danh sách thành viên." },
        mentionable: { type: "boolean", description: "Cho phép tag role." },
      },
      required: ["name"],
    },
  },
  {
    name: "set_nickname",
    description: "Đổi biệt danh (nickname) của một thành viên trong server Discord (để rỗng để xóa biệt danh).",
    parameters: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Discord User ID của thành viên." },
        nickname: { type: "string", description: "Biệt danh mới (tối đa 32 ký tự, chuỗi rỗng để khôi phục mặc định)." },
      },
      required: ["user_id", "nickname"],
    },
  },
  {
    name: "list_channels",
    description: "Liệt kê danh sách các kênh hiện có trên server Discord.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "list_roles",
    description: "Liệt kê danh sách các role hiện có trên server Discord.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "configure_automod",
    description: "Tạo hoặc cập nhật quy tắc AutoMod chặn từ khóa trên server Discord. Yêu cầu xác nhận 1 chạm.",
    parameters: {
      type: "object",
      properties: {
        rule_name: { type: "string", description: "Tên quy tắc AutoMod (ví dụ: Chặn từ khóa cấm)." },
        keywords: {
          type: "array",
          items: { type: "string" },
          description: "Danh sách từ khóa cần chặn (1 đến 50 từ khóa).",
        },
        enabled: { type: "boolean", description: "Bật quy tắc ngay sau khi tạo (mặc định true)." },
      },
      required: ["keywords"],
    },
  },
];

function resolveTargetUserId(raw: unknown, targets: NLTargetRef[]): string {
  const s = typeof raw === "string" ? raw.trim().replace(/^<@!?(\d{1,20})>$/, "$1") : "";
  if (/^\d{1,20}$/.test(s)) return s;
  if (s) {
    const clean = s.replace(/^@/, "").toLowerCase();
    const matched = targets.find(
      t => t.username?.toLowerCase() === clean || t.displayName?.toLowerCase() === clean,
    );
    if (matched && validDiscordId(matched.id)) return matched.id;
  }
  if (!s && targets.length === 1 && validDiscordId(targets[0].id)) return targets[0].id;
  return "";
}

function resolveRole(roles: DiscordGuildRoleFull[], guildId: string, roleIdRaw: unknown, roleNameRaw: unknown): DiscordGuildRoleFull | undefined {
  const rawId = typeof roleIdRaw === "string" ? roleIdRaw.trim().replace(/^<@&(\d{1,20})>$/, "$1") : "";
  if (validDiscordId(rawId)) {
    const found = roles.find(r => r.id === rawId && r.id !== guildId);
    if (found) return found;
  }
  const rawName = typeof roleNameRaw === "string" ? roleNameRaw.trim().replace(/^@/, "").toLowerCase() : "";
  if (rawName) {
    return roles.find(r => r.id !== guildId && (r.name ?? "").trim().toLowerCase() === rawName);
  }
  return undefined;
}

function normalizeChannelName(raw: string, type: number): string {
  const trimmed = raw.trim().slice(0, 100);
  if (type === 2 || type === 4) return trimmed; // Voice & Category allow spaces/caps
  return trimmed
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 90) || "kenh-moi";
}

function channelTypeNumber(typeRaw: unknown): number {
  switch (String(typeRaw ?? "text").toLowerCase()) {
    case "voice": return 2;
    case "category": return 4;
    case "announcement": return 5;
    case "forum": return 15;
    default: return 0;
  }
}

function parseHexColor(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const m = raw.trim().match(/^#?([0-9a-fA-F]{6})$/);
  return m ? parseInt(m[1], 16) : undefined;
}

export async function isDiscordRoleActionDangerous(
  env: NLEnv,
  guildId: string,
  args: Record<string, unknown>,
  existingRoles?: DiscordGuildRoleFull[],
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  try {
    let roles = existingRoles;
    if (!roles) {
      const rest = new DiscordAdminREST(env.DISCORD_BOT_TOKEN, fetcher);
      roles = await rest.request<DiscordGuildRoleFull[]>("GET", `/guilds/${guildId}/roles`);
    }
    const role = resolveRole(roles, guildId, args.role_id, args.role_name);
    if (!role) return true; // Fail closed to confirmation if role cannot be inspected.
    return roleHasDangerousPermissions(role);
  } catch {
    return true;
  }
}

async function verifyMemberActionGuards(
  state: DiscordGuildState,
  targetId: string,
  requiredPerm: bigint,
  options: { allowSelf?: boolean; allowBot?: boolean; forbidAdminTarget?: boolean; requireTargetExists?: boolean } = {},
): Promise<{ target?: GuildMember; permHint: string }> {
  const permNames: string[] = [];
  if ((requiredPerm & DiscordExtendedPermission.KICK_MEMBERS) !== 0n) permNames.push("Kick Members");
  if ((requiredPerm & DiscordExtendedPermission.BAN_MEMBERS) !== 0n) permNames.push("Ban Members");
  if ((requiredPerm & DiscordExtendedPermission.MODERATE_MEMBERS) !== 0n) permNames.push("Moderate Members (Timeout)");
  if ((requiredPerm & DiscordExtendedPermission.MANAGE_ROLES) !== 0n) permNames.push("Manage Roles");
  if ((requiredPerm & DiscordExtendedPermission.MANAGE_NICKNAMES) !== 0n) permNames.push("Manage Nicknames");
  if ((requiredPerm & DiscordExtendedPermission.MANAGE_CHANNELS) !== 0n) permNames.push("Manage Channels");
  if ((requiredPerm & DiscordExtendedPermission.MANAGE_MESSAGES) !== 0n) permNames.push("Manage Messages");
  if ((requiredPerm & DiscordExtendedPermission.MANAGE_GUILD) !== 0n) permNames.push("Manage Server");
  const permHint = permNames.join(", ") || "Manage Server";

  const actorBits = memberPermBits(state.actor, state.roles, state.guildId);
  const botBits = memberPermBits(state.bot, state.roles, state.guildId);
  const actorIsGuildOwner = state.guild.owner_id === state.actorId;
  if (!actorIsGuildOwner && !hasDiscordPerm(actorBits, requiredPerm)) {
    throw new AdminError(`Bạn thiếu quyền Discord (${permHint}) trong server này.`);
  }
  if (!hasDiscordPerm(botBits, requiredPerm)) {
    throw new AdminError(`Bot thiếu quyền Discord (${permHint}) trong server này.`);
  }

  if (!targetId) return { permHint };
  if (targetId === state.guild.owner_id) {
    throw new AdminError("Không thể thực hiện thao tác quản trị lên Chủ server (Server Owner).");
  }
  if (!options.allowBot && targetId === state.botId) {
    throw new AdminError("Không thể thực hiện thao tác này lên chính Bot.");
  }
  if (!options.allowSelf && targetId === state.actorId) {
    throw new AdminError("Không thể thực hiện thao tác phạt lên chính bạn.");
  }
  if (options.requireTargetExists === false) return { permHint };

  const target = await state.rest.request<GuildMember>("GET", `/guilds/${state.guildId}/members/${targetId}`);
  if (target.user?.id !== targetId) throw new AdminError("Không tìm thấy thành viên mục tiêu trong server.");
  if (!options.allowBot && target.user?.bot) {
    throw new AdminError("Không thể thực hiện thao tác này lên tài khoản Bot khác.");
  }
  const actorRank = highestRolePosition(state.actor, state.roles);
  const botRank = highestRolePosition(state.bot, state.roles);
  const targetRank = highestRolePosition(target, state.roles);
  const selfAllowed = Boolean(options.allowSelf && targetId === state.actorId);
  if (!actorIsGuildOwner && !selfAllowed && actorRank <= targetRank) {
    throw new AdminError("Role của bạn không cao hơn thành viên mục tiêu nên không thể thao tác.");
  }
  if (botRank <= targetRank) {
    throw new AdminError("Role của Bot đang thấp hơn hoặc bằng thành viên mục tiêu. Hãy kéo role của Bot lên cao hơn trong Server Settings -> Roles.");
  }
  if (options.forbidAdminTarget && (memberPermBits(target, state.roles, state.guildId) & DiscordExtendedPermission.ADMINISTRATOR) !== 0n) {
    throw new AdminError("Discord không cho phép Timeout thành viên có quyền Administrator.");
  }
  return { target, permHint };
}

/** Verify channel belongs to current guild AND both actor and bot have effective channel-level permissions. */
async function verifyChannelAccess(
  state: DiscordGuildState,
  channelId: string,
  requiredPerm: bigint,
): Promise<DiscordChannelSummary> {
  const ch = await state.rest.request<DiscordChannelSummary>("GET", `/channels/${channelId}`);
  if (ch.id !== channelId || ch.guild_id !== state.guildId) {
    throw new AdminError("Kênh không thuộc server Discord hiện tại.");
  }
  if (Array.isArray(ch.permission_overwrites) && ch.permission_overwrites.length > 0) {
    const required = requiredPerm | DiscordExtendedPermission.VIEW_CHANNEL;
    const actorEff = effectiveChannelPerms(state.actor, state.roles, state.guildId, state.guild.owner_id, ch);
    const botEff = effectiveChannelPerms(state.bot, state.roles, state.guildId, state.guild.owner_id, ch);
    if (!hasDiscordPerm(actorEff, required)) {
      throw new AdminError("Bạn thiếu quyền hiệu lực (hoặc bị chặn xem kênh) tại kênh Discord này.");
    }
    if (!hasDiscordPerm(botEff, required)) {
      throw new AdminError("Bot thiếu quyền hiệu lực (hoặc bị chặn xem kênh) tại kênh Discord này.");
    }
  }
  return ch;
}

export async function executeDiscordTool(
  env: NLEnv,
  db: D1Database,
  ctx: NLAdminContext,
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  options: { dryRunForConfirmation?: boolean; guildState?: DiscordGuildState; fetcher?: typeof fetch } = {},
): Promise<NLToolExecutionResult> {
  const fetcher = options.fetcher ?? fetch;
  const guildId = ctx.scopeId;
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

  // Tool that only touches D1 setting
  if (toolName === "toggle_antispam") {
    const enabled = Boolean(args.enabled);
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(guildId),
      db.prepare("UPDATE bot_ai_settings SET antispam_enabled = ?, version = version + 1 WHERE scope_id = ?")
        .bind(enabled ? 1 : 0, guildId),
    ]);
    return {
      toolCallId,
      toolName,
      executionMode: "immediate",
      ok: true,
      status: "completed",
      code: "OK",
      summary: enabled ? "Đã BẬT Anti-Spam tự động (lọc link lừa đảo & chống spam tin nhắn) cho server." : "Đã TẮT Anti-Spam tự động cho server.",
    };
  }

  let state: DiscordGuildState;
  try {
    state = options.guildState ?? await loadDiscordGuildState(env, guildId, ctx.sender.id, fetcher);
  } catch (error) {
    return fail("failed", "DISCORD_STATE_ERROR", friendlyDiscordError(error));
  }

  let permHint = "";
  try {
    switch (toolName) {
      case "list_channels": {
        const channels = await state.rest.request<DiscordChannelSummary[]>("GET", `/guilds/${guildId}/channels`);
        const visible = channels.filter(c => canActorSeeChannel(state, c));
        const lines = visible.slice(0, 40).map(c => `#${c.name} (ID: ${c.id}, loại: ${c.type})`);
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: `Danh sách ${visible.length} kênh bạn có quyền xem (hiển thị tối đa 40): ${lines.join("; ")}`,
        };
      }

      case "list_roles": {
        const sorted = state.roles.filter(r => r.id !== guildId).sort((a, b) => b.position - a.position);
        const lines = sorted.slice(0, 40).map(r => `@${r.name ?? r.id} (ID: ${r.id}${roleHasDangerousPermissions(r) ? ", quyền cao" : ""})`);
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: `Danh sách ${sorted.length} role (hiển thị tối đa 40): ${lines.join("; ")}`,
        };
      }

      case "kick_member": {
        const userId = resolveTargetUserId(args.user_id, ctx.targets);
        if (!validDiscordId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được User ID Discord hợp lệ để kick.");
        ({ permHint } = await verifyMemberActionGuards(state, userId, DiscordExtendedPermission.KICK_MEMBERS));
        const reason = String(args.reason ?? "").trim().slice(0, 200);
        if (dryRun) return stage(userId, `Kick thành viên <@${userId}>${reason ? ` (${reason})` : ""}`, { user_id: userId, reason });
        await state.rest.request("DELETE", `/guilds/${guildId}/members/${userId}`);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã đuổi (kick) thành viên <@${userId}> khỏi server.` };
      }

      case "ban_member": {
        const userId = resolveTargetUserId(args.user_id, ctx.targets);
        if (!validDiscordId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được User ID Discord hợp lệ để ban.");
        ({ permHint } = await verifyMemberActionGuards(state, userId, DiscordExtendedPermission.BAN_MEMBERS));
        const days = Math.max(0, Math.min(7, Number.isFinite(Number(args.delete_message_days)) ? Math.floor(Number(args.delete_message_days)) : 0));
        const reason = String(args.reason ?? "").trim().slice(0, 200);
        if (dryRun) return stage(userId, `Ban vĩnh viễn <@${userId}>${days > 0 ? ` (xóa tin ${days} ngày)` : ""}${reason ? ` — ${reason}` : ""}`, { user_id: userId, delete_message_days: days, reason });
        await state.rest.request("PUT", `/guilds/${guildId}/bans/${userId}`, { delete_message_seconds: days * 86_400 });
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã ban thành viên <@${userId}> khỏi server.` };
      }

      case "unban_member": {
        const userId = resolveTargetUserId(args.user_id, ctx.targets);
        if (!validDiscordId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được User ID Discord hợp lệ để gỡ ban.");
        ({ permHint } = await verifyMemberActionGuards(state, userId, DiscordExtendedPermission.BAN_MEMBERS, { requireTargetExists: false }));
        const reason = String(args.reason ?? "").trim().slice(0, 200);
        if (dryRun) return stage(userId, `Gỡ ban (unban) người dùng ID ${userId}${reason ? ` — ${reason}` : ""}`, { user_id: userId, reason });
        await state.rest.request("DELETE", `/guilds/${guildId}/bans/${userId}`);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã gỡ ban cho người dùng ID ${userId}.` };
      }

      case "mute_member": {
        const userId = resolveTargetUserId(args.user_id, ctx.targets);
        if (!validDiscordId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được User ID Discord hợp lệ để cấm chat.");
        const minutes = Math.max(1, Math.min(40_320, Math.floor(Number(args.duration_minutes) || 10)));
        ({ permHint } = await verifyMemberActionGuards(state, userId, DiscordExtendedPermission.MODERATE_MEMBERS, { forbidAdminTarget: true }));
        const until = new Date(Date.now() + minutes * 60_000).toISOString();
        await state.rest.request("PATCH", `/guilds/${guildId}/members/${userId}`, { communication_disabled_until: until });
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã cấm chat (timeout) <@${userId}> trong ${minutes} phút.` };
      }

      case "unmute_member": {
        const userId = resolveTargetUserId(args.user_id, ctx.targets);
        if (!validDiscordId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được User ID Discord hợp lệ để gỡ cấm chat.");
        ({ permHint } = await verifyMemberActionGuards(state, userId, DiscordExtendedPermission.MODERATE_MEMBERS, { forbidAdminTarget: true }));
        await state.rest.request("PATCH", `/guilds/${guildId}/members/${userId}`, { communication_disabled_until: null });
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã gỡ cấm chat (timeout) cho <@${userId}>.` };
      }

      case "delete_messages": {
        const channelId = validDiscordId(args.channel_id) ? String(args.channel_id) : ctx.chatId;
        if (!validDiscordId(channelId)) return fail("failed", "INVALID_CHANNEL", "Channel ID không hợp lệ.");
        const count = Math.max(1, Math.min(100, Math.floor(Number(args.count) || 5)));
        const filterUserId = args.user_id ? resolveTargetUserId(args.user_id, ctx.targets) : "";
        ({ permHint } = await verifyMemberActionGuards(state, "", DiscordExtendedPermission.MANAGE_MESSAGES));
        await verifyChannelAccess(state, channelId, DiscordExtendedPermission.MANAGE_MESSAGES);
        if (dryRun) {
          return stage(channelId, `Xóa tối đa ${count} tin nhắn gần đây tại kênh <#${channelId}>${filterUserId ? ` của <@${filterUserId}>` : ""}`, { channel_id: channelId, count, ...(filterUserId ? { user_id: filterUserId } : {}) });
        }
        const recent = await state.rest.request<Array<{ id: string; author?: { id?: string }; timestamp?: string }>>("GET", `/channels/${channelId}/messages?limit=${Math.min(100, filterUserId ? 100 : count)}`);
        const cutoff = Date.now() - 13.9 * 86_400_000;
        const matching = recent
          .filter(m => validDiscordId(m.id) && (!filterUserId || m.author?.id === filterUserId))
          .filter(m => !m.timestamp || Date.parse(m.timestamp) > cutoff)
          .slice(0, count);
        if (matching.length === 0) {
          return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: "Không có tin nhắn phù hợp trong vòng 14 ngày gần đây để xóa." };
        }
        if (matching.length === 1) {
          await state.rest.request("DELETE", `/channels/${channelId}/messages/${matching[0].id}`);
        } else {
          await state.rest.request("POST", `/channels/${channelId}/messages/bulk-delete`, { messages: matching.map(m => m.id) });
        }
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã xóa ${matching.length} tin nhắn tại kênh <#${channelId}>.` };
      }

      case "set_slowmode": {
        const channelId = validDiscordId(args.channel_id) ? String(args.channel_id) : ctx.chatId;
        if (!validDiscordId(channelId)) return fail("failed", "INVALID_CHANNEL", "Channel ID không hợp lệ.");
        const seconds = Math.max(0, Math.min(21_600, Math.floor(Number(args.seconds) || 0)));
        ({ permHint } = await verifyMemberActionGuards(state, "", DiscordExtendedPermission.MANAGE_CHANNELS));
        await verifyChannelAccess(state, channelId, DiscordExtendedPermission.MANAGE_CHANNELS);
        await state.rest.request("PATCH", `/channels/${channelId}`, { rate_limit_per_user: seconds });
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: seconds === 0 ? `Đã tắt chế độ chậm (slowmode) tại kênh <#${channelId}>.` : `Đã đặt slowmode ${seconds} giây tại kênh <#${channelId}>.`,
        };
      }

      case "pin_message":
      case "unpin_message": {
        const channelId = validDiscordId(args.channel_id) ? String(args.channel_id) : ctx.chatId;
        const messageId = validDiscordId(args.message_id) ? String(args.message_id) : "";
        if (!validDiscordId(channelId) || !messageId) return fail("failed", "INVALID_MESSAGE", "Thiếu Channel ID hoặc Message ID hợp lệ.");
        ({ permHint } = await verifyMemberActionGuards(state, "", DiscordExtendedPermission.MANAGE_MESSAGES));
        await verifyChannelAccess(state, channelId, DiscordExtendedPermission.MANAGE_MESSAGES);
        await state.rest.request(toolName === "pin_message" ? "PUT" : "DELETE", `/channels/${channelId}/pins/${messageId}`);
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: toolName === "pin_message" ? `Đã ghim tin nhắn ${messageId} tại kênh <#${channelId}>.` : `Đã bỏ ghim tin nhắn ${messageId} tại kênh <#${channelId}>.`,
        };
      }

      case "create_channel": {
        const rawName = String(args.name ?? "").trim();
        if (!rawName) return fail("failed", "INVALID_ARGS", "Thiếu tên kênh cần tạo.");
        ({ permHint } = await verifyMemberActionGuards(state, "", DiscordExtendedPermission.MANAGE_CHANNELS));
        const typeNum = channelTypeNumber(args.type);
        const name = normalizeChannelName(rawName, typeNum);
        const payload: Record<string, unknown> = { name, type: typeNum };
        if (typeof args.topic === "string" && args.topic.trim() && (typeNum === 0 || typeNum === 5 || typeNum === 15)) {
          payload.topic = args.topic.trim().slice(0, 512);
        }
        if (validDiscordId(args.parent_id)) {
          await verifyChannelAccess(state, args.parent_id, DiscordExtendedPermission.MANAGE_CHANNELS);
          payload.parent_id = args.parent_id;
        }
        const created = await state.rest.request<{ id: string; name: string }>("POST", `/guilds/${guildId}/channels`, payload);
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: `Đã tạo kênh mới <#${created.id}> (#${created.name}).`,
        };
      }

      case "delete_channel": {
        const channelId = validDiscordId(args.channel_id) ? String(args.channel_id) : "";
        if (!channelId) return fail("failed", "INVALID_CHANNEL", "Thiếu Channel ID hợp lệ cần xóa.");
        ({ permHint } = await verifyMemberActionGuards(state, "", DiscordExtendedPermission.MANAGE_CHANNELS));
        const ch = await verifyChannelAccess(state, channelId, DiscordExtendedPermission.MANAGE_CHANNELS);
        const reason = String(args.reason ?? "").trim().slice(0, 200);
        if (dryRun) return stage(channelId, `Xóa vĩnh viễn kênh #${ch.name} (${channelId})${reason ? ` — ${reason}` : ""}`, { channel_id: channelId, reason });
        await state.rest.request("DELETE", `/channels/${channelId}`);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã xóa vĩnh viễn kênh #${ch.name}.` };
      }

      case "rename_channel": {
        const channelId = validDiscordId(args.channel_id) ? String(args.channel_id) : ctx.chatId;
        const rawName = String(args.name ?? "").trim();
        if (!validDiscordId(channelId) || !rawName) return fail("failed", "INVALID_ARGS", "Thiếu Channel ID hoặc tên kênh mới.");
        ({ permHint } = await verifyMemberActionGuards(state, "", DiscordExtendedPermission.MANAGE_CHANNELS));
        const ch = await verifyChannelAccess(state, channelId, DiscordExtendedPermission.MANAGE_CHANNELS);
        const name = normalizeChannelName(rawName, ch.type ?? 0);
        const body: Record<string, unknown> = { name };
        if (typeof args.topic === "string") body.topic = args.topic.trim().slice(0, 512);
        await state.rest.request("PATCH", `/channels/${channelId}`, body);
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã đổi tên kênh <#${channelId}> thành #${name}.` };
      }

      case "lock_channel":
      case "unlock_channel": {
        const channelId = validDiscordId(args.channel_id) ? String(args.channel_id) : ctx.chatId;
        if (!validDiscordId(channelId)) return fail("failed", "INVALID_CHANNEL", "Channel ID không hợp lệ.");
        ({ permHint } = await verifyMemberActionGuards(state, "", DiscordExtendedPermission.MANAGE_CHANNELS));
        const ch = await verifyChannelAccess(state, channelId, DiscordExtendedPermission.MANAGE_CHANNELS);
        const existing = (ch.permission_overwrites ?? []).find(o => o.type === 0 && o.id === guildId);
        let allowBits = existing ? BigInt(existing.allow) : 0n;
        let denyBits = existing ? BigInt(existing.deny) : 0n;
        if (toolName === "lock_channel") {
          allowBits &= ~DiscordExtendedPermission.SEND_MESSAGES;
          denyBits |= DiscordExtendedPermission.SEND_MESSAGES;
        } else {
          denyBits &= ~DiscordExtendedPermission.SEND_MESSAGES;
        }
        await state.rest.request("PUT", `/channels/${channelId}/permissions/${guildId}`, {
          type: 0,
          allow: allowBits.toString(),
          deny: denyBits.toString(),
        });
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: toolName === "lock_channel" ? `Đã khóa kênh <#${channelId}> (chặn @everyone gửi tin).` : `Đã mở khóa kênh <#${channelId}>.`,
        };
      }

      case "assign_role":
      case "remove_role": {
        const userId = resolveTargetUserId(args.user_id, ctx.targets);
        if (!validDiscordId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được User ID Discord hợp lệ.");
        const role = resolveRole(state.roles, guildId, args.role_id, args.role_name);
        if (!role) return fail("failed", "ROLE_NOT_FOUND", "Không tìm thấy role phù hợp trong server Discord.");
        if (role.managed) return fail("denied", "MANAGED_ROLE", `Role @${role.name ?? role.id} do hệ thống/tích hợp quản lý, không thể gán/gỡ thủ công.`);
        ({ permHint } = await verifyMemberActionGuards(state, userId, DiscordExtendedPermission.MANAGE_ROLES, { allowSelf: true, allowBot: false }));
        const actorRank = highestRolePosition(state.actor, state.roles);
        const botRank = highestRolePosition(state.bot, state.roles);
        if (state.guild.owner_id !== state.actorId && actorRank <= role.position) {
          return fail("denied", "ROLE_HIERARCHY", `Bạn không thể gán/gỡ role @${role.name ?? role.id} vì role này cao hơn hoặc bằng role cao nhất của bạn.`);
        }
        if (botRank <= role.position) {
          return fail("denied", "BOT_ROLE_HIERARCHY", `Bot không thể gán/gỡ role @${role.name ?? role.id} vì role của Bot đang thấp hơn hoặc bằng role này.`);
        }
        if (dryRun) {
          return stage(
            userId,
            `${toolName === "assign_role" ? "Gán" : "Gỡ"} role quyền cao @${role.name ?? role.id} cho <@${userId}>`,
            { user_id: userId, role_id: role.id, role_name: role.name ?? "" },
          );
        }
        await state.rest.request(toolName === "assign_role" ? "PUT" : "DELETE", `/guilds/${guildId}/members/${userId}/roles/${role.id}`);
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: toolName === "assign_role"
            ? `Đã gán role @${role.name ?? role.id} cho <@${userId}>.`
            : `Đã gỡ role @${role.name ?? role.id} khỏi <@${userId}>.`,
        };
      }

      case "create_role": {
        const name = String(args.name ?? "").trim().slice(0, 100);
        if (!name) return fail("failed", "INVALID_ARGS", "Thiếu tên role cần tạo.");
        ({ permHint } = await verifyMemberActionGuards(state, "", DiscordExtendedPermission.MANAGE_ROLES));
        const color = parseHexColor(args.color_hex);
        const created = await state.rest.request<{ id: string; name: string }>("POST", `/guilds/${guildId}/roles`, {
          name,
          permissions: "0",
          ...(color !== undefined ? { color } : {}),
          hoist: Boolean(args.hoist),
          mentionable: Boolean(args.mentionable),
        });
        return { toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK", summary: `Đã tạo role mới @${created.name} (ID: ${created.id}).` };
      }

      case "set_nickname": {
        const userId = resolveTargetUserId(args.user_id, ctx.targets);
        if (!validDiscordId(userId)) return fail("failed", "INVALID_TARGET", "Không xác định được User ID Discord hợp lệ.");
        const nick = String(args.nickname ?? "").trim().slice(0, 32);
        ({ permHint } = await verifyMemberActionGuards(state, userId, DiscordExtendedPermission.MANAGE_NICKNAMES, { allowSelf: true, allowBot: false }));
        await state.rest.request("PATCH", `/guilds/${guildId}/members/${userId}`, { nick: nick || null });
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: nick ? `Đã đổi biệt danh của <@${userId}> thành "${nick}".` : `Đã xóa biệt danh của <@${userId}>.`,
        };
      }

      case "configure_automod": {
        const keywords = Array.isArray(args.keywords)
          ? [...new Set(args.keywords.map(k => String(k ?? "").trim()).filter(k => k.length > 0 && k.length <= 60))].slice(0, 50)
          : [];
        if (keywords.length === 0) return fail("failed", "INVALID_ARGS", "Cần ít nhất 1 từ khóa để cấu hình AutoMod.");
        ({ permHint } = await verifyMemberActionGuards(state, "", DiscordExtendedPermission.MANAGE_GUILD));
        const ruleName = String(args.rule_name ?? "Yuuka AutoMod").trim().slice(0, 80) || "Yuuka AutoMod";
        const enabled = args.enabled !== false;
        if (dryRun) {
          return stage(guildId, `Cấu hình AutoMod "${ruleName}" chặn ${keywords.length} từ khóa (${keywords.slice(0, 5).join(", ")}${keywords.length > 5 ? "..." : ""})`, { rule_name: ruleName, keywords, enabled });
        }
        const created = await state.rest.request<{ id: string; name: string }>("POST", `/guilds/${guildId}/auto-moderation/rules`, {
          name: ruleName,
          event_type: 1,
          trigger_type: 1,
          trigger_metadata: { keyword_filter: keywords },
          actions: [{ type: 1 }],
          enabled,
        });
        return {
          toolCallId, toolName, executionMode: "immediate", ok: true, status: "completed", code: "OK",
          summary: `Đã tạo quy tắc AutoMod "${created.name}" chặn ${keywords.length} từ khóa.`,
        };
      }

      default:
        return fail("denied", "UNKNOWN_DISCORD_TOOL", `Công cụ "${toolName}" không tồn tại trên Discord.`);
    }
  } catch (error) {
    const isPermDenied = error instanceof AdminError && /thiếu quyền|không cao hơn|thấp hơn|Chủ server|không cho phép|chính Bot|chính bạn|không thuộc server/i.test(error.message);
    return fail(isPermDenied ? "denied" : "failed", isPermDenied ? "GUARDRAIL_DENIED" : "DISCORD_API_ERROR", friendlyDiscordError(error, permHint));
  }
}
