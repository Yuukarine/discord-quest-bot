import { hasCapability, type ManagerCapability } from "./permissions";

export class AdminError extends Error {}
export { AdminError as DiscordAdminError };

export interface AdminEnv { BOT_OWNER_IDS?: string; DISCORD_BOT_TOKEN?: string; LLM_USAGE_DB: D1Database }
export interface AdminOption { name: string; value?: string | number; options?: AdminOption[] }
export interface AdminInteraction {
  type: number; guild_id?: string; user?: { id?: string }; member?: { user?: { id?: string } };
  data?: { name?: string; custom_id?: string; options?: AdminOption[] };
}
export interface GuildMember { user: { id: string; bot?: boolean }; roles: string[] }
export interface GuildRole { id: string; permissions: string; position: number }
export interface Guild { id: string; owner_id: string }
export interface GuildAuthorization {
  actorId: string; guildId: string; botId: string; rest: DiscordAdminREST;
  guild: Guild; actor: GuildMember; bot: GuildMember; roles: GuildRole[];
}
export const DiscordPermission = {
  ADMINISTRATOR: 8n, KICK_MEMBERS: 2n, BAN_MEMBERS: 4n, MANAGE_MESSAGES: 8192n,
  MODERATE_MEMBERS: 1n << 40n, MANAGE_GUILD: 32n, VIEW_CHANNEL: 1024n,
};
export const validDiscordId = (value: unknown): value is string => typeof value === "string" && /^\d{1,20}$/.test(value);
export const adminNotice = (content: string, components?: unknown[]) => new Response(JSON.stringify({ type: 4,
  data: { content, flags: 64, allowed_mentions: { parse: [] }, ...(components ? { components } : {}) } }),
  { headers: { "Content-Type": "application/json" } });

/** Fixed origin, bounded responses, no response bodies in errors, no automatic mutation retries. */
export class DiscordAdminREST {
  constructor(private token: string | undefined, private fetcher: typeof fetch = fetch) {}
  async request<T = unknown>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
    if (!this.token || /[\r\n]/.test(this.token)) throw new AdminError("Thiếu bot token hợp lệ.");
    if (!/^\/[a-zA-Z0-9_/@.-]+$/.test(path) || path.includes("//") || path.split("/").some(x => x === "." || x === "..")) throw new AdminError("Discord API path không hợp lệ.");
    let response: Response;
    try {
      response = await this.fetcher(`https://discord.com/api/v10${path}`, {
        method, redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bot ${this.token}`, "Content-Type": "application/json", "X-Audit-Log-Reason": "Bot%20confirmed%20native%20administration" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch { throw new AdminError("Discord không phản hồi; trạng thái thao tác chưa xác định. Không tự thử lại."); }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* Discard untrusted error bodies. */ }
      if (response.status === 429) throw new AdminError("Discord giới hạn tốc độ (HTTP 429). Không tự thử lại thao tác; kiểm tra trạng thái trước khi tạo yêu cầu mới.");
      throw new AdminError(`Discord HTTP ${response.status}; kiểm tra trạng thái trước khi tạo yêu cầu mới.`);
    }
    if (response.status === 204) { try { await response.body?.cancel(); } catch { /* No response payload is needed. */ } return undefined as T; }
    const reader = response.body?.getReader();
    if (!reader) throw new AdminError("Discord trả phản hồi rỗng.");
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength;
        if (size > 256 * 1024) { await reader.cancel(); throw new AdminError("Discord trả phản hồi vượt giới hạn."); }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof AdminError) throw error;
      throw new AdminError("Không đọc được phản hồi Discord; kiểm tra trạng thái trước khi thử lại.");
    } finally { reader.releaseLock(); }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    try { return JSON.parse(new TextDecoder().decode(bytes)) as T; }
    catch { throw new AdminError("Discord trả JSON không hợp lệ."); }
  }
}
function memberPermissions(member: GuildMember, roles: GuildRole[], guildId: string): bigint {
  if (!member || !Array.isArray(member.roles) || !member.roles.every(validDiscordId)) throw new AdminError("Discord member không hợp lệ.");
  if (member.roles.some(id => !roles.some(role => role.id === id))) throw new AdminError("Không xác minh được toàn bộ role thành viên.");
  const ids = new Set([guildId, ...member.roles]);
  return roles.filter(role => ids.has(role.id)).reduce((bits, role) => bits | BigInt(role.permissions), 0n);
}
function hasPermission(bits: bigint, required: bigint) { return (bits & DiscordPermission.ADMINISTRATOR) !== 0n || (bits & required) === required; }
export async function authorizeGuildAdministration(
  interaction: AdminInteraction,
  env: AdminEnv,
  requiredPermission: bigint,
  fetcher: typeof fetch = fetch,
  requiredCapability: ManagerCapability = "use_moderation",
): Promise<GuildAuthorization> {
  const actorId = interaction.member?.user?.id ?? ""; const guildId = interaction.guild_id ?? "";
  if (interaction.user && interaction.user.id !== actorId) throw new AdminError("Ngữ cảnh danh tính không hợp lệ.");
  if (!validDiscordId(actorId) || !validDiscordId(guildId)) throw new AdminError("Thao tác quản trị chỉ dùng trong server.");
  if (!await hasCapability(env, env.LLM_USAGE_DB, actorId, requiredCapability, guildId)) throw new AdminError("Chỉ chủ bot hoặc người quản lí do chủ bot cấp quyền tính năng này tại server mới được thao tác.");
  const rest = new DiscordAdminREST(env.DISCORD_BOT_TOKEN, fetcher);
  const me = await rest.request<{ id: string }>("GET", "/users/@me");
  if (!validDiscordId(me.id)) throw new AdminError("Không xác minh được danh tính bot.");
  const [guild, actor, bot, roles] = await Promise.all([
    rest.request<Guild>("GET", `/guilds/${guildId}`),
    rest.request<GuildMember>("GET", `/guilds/${guildId}/members/${actorId}`),
    rest.request<GuildMember>("GET", `/guilds/${guildId}/members/${me.id}`),
    rest.request<GuildRole[]>("GET", `/guilds/${guildId}/roles`),
  ]);
  if (guild.id !== guildId || !validDiscordId(guild.owner_id) || actor.user?.id !== actorId || bot.user?.id !== me.id || !Array.isArray(roles)) throw new AdminError("Không xác minh được server hoặc thành viên.");
  if (!roles.some(role => role.id === guildId) || roles.some(role => !validDiscordId(role.id) || !/^\d{1,32}$/.test(role.permissions) || !Number.isInteger(role.position) || role.position < 0)) throw new AdminError("Discord trả dữ liệu role không hợp lệ.");
  if (guild.owner_id !== actorId && !hasPermission(memberPermissions(actor, roles, guildId), requiredPermission)) throw new AdminError("Bạn thiếu quyền Discord cần thiết trong server này.");
  if (!hasPermission(memberPermissions(bot, roles, guildId), requiredPermission)) throw new AdminError("Bot thiếu quyền Discord cần thiết trong server này.");
  return { actorId, guildId, botId: me.id, rest, guild, actor, bot, roles };
}
interface Channel { id: string; guild_id: string; permission_overwrites?: Array<{ id: string; type: number; allow: string; deny: string }> }
/** Channel overwrites apply even when a member has the guild-level permission. */
export async function authorizeChannelAdministration(auth: GuildAuthorization, channelId: string, permission: bigint): Promise<void> {
  if (!validDiscordId(channelId)) throw new AdminError("Channel ID không hợp lệ.");
  const channel = await auth.rest.request<Channel>("GET", `/channels/${channelId}`);
  if (channel.id !== channelId || channel.guild_id !== auth.guildId || !Array.isArray(channel.permission_overwrites)) throw new AdminError("Channel không thuộc server hoặc thiếu dữ liệu quyền.");
  function effective(member: GuildMember): bigint {
    let bits = memberPermissions(member, auth.roles, auth.guildId);
    if ((bits & DiscordPermission.ADMINISTRATOR) !== 0n || member.user.id === auth.guild.owner_id) return -1n;
    const everyone = channel.permission_overwrites!.find(x => x.type === 0 && x.id === auth.guildId);
    if (everyone) bits = (bits & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
    let deny = 0n; let allow = 0n;
    for (const overwrite of channel.permission_overwrites!) if (overwrite.type === 0 && member.roles.includes(overwrite.id)) { deny |= BigInt(overwrite.deny); allow |= BigInt(overwrite.allow); }
    bits = (bits & ~deny) | allow;
    const user = channel.permission_overwrites!.find(x => x.type === 1 && x.id === member.user.id);
    if (user) bits = (bits & ~BigInt(user.deny)) | BigInt(user.allow);
    return bits;
  }
  const required = permission | DiscordPermission.VIEW_CHANNEL;
  if (!hasPermission(effective(auth.actor), required) || !hasPermission(effective(auth.bot), required)) throw new AdminError("Bạn hoặc bot thiếu quyền hiệu lực tại channel này.");
}
export interface PendingAction { id: string; actor_id: string; guild_id: string; kind: string; payload: string; status: string; expires_at: number; created_at: number }
export async function createPendingAction(env: AdminEnv, auth: GuildAuthorization, kind: string, payload: unknown): Promise<string> {
  const id = crypto.randomUUID(); const now = Date.now(); const json = JSON.stringify(payload);
  if (!/^[a-z_]{1,32}$/.test(kind) || json.length > 4096) throw new AdminError("Thao tác không hợp lệ.");
  await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare("INSERT INTO bot_admin_actions(id,actor_id,guild_id,kind,payload,status,expires_at,created_at) VALUES (?,?,?,?,?,'pending',?,?)").bind(id, auth.actorId, auth.guildId, kind, json, now + 120_000, now),
    env.LLM_USAGE_DB.prepare("INSERT INTO bot_guild_audit(id,actor_id,guild_id,action,target_id,status,created_at) VALUES (?,?,?,?,NULL,'pending',?)").bind(id, auth.actorId, auth.guildId, kind, now),
  ]);
  return id;
}
export async function readPendingAction(env: AdminEnv, interaction: AdminInteraction, id: string, kind: string): Promise<PendingAction> {
  const actor = interaction.member?.user?.id ?? ""; const guild = interaction.guild_id ?? "";
  const cap = kind.startsWith("automod") ? "use_automod" : "use_moderation";
  if ((interaction.user && interaction.user.id !== actor) || !/^[a-f0-9-]{36}$/.test(id) || !validDiscordId(actor) || !validDiscordId(guild) || !await hasCapability(env, env.LLM_USAGE_DB, actor, cap, guild)) throw new AdminError("Không được xác nhận thao tác này.");
  const action = await env.LLM_USAGE_DB.prepare("SELECT * FROM bot_admin_actions WHERE id=? AND actor_id=? AND guild_id=? AND kind=? AND status='pending' AND expires_at>?").bind(id, actor, guild, kind, Date.now()).first<PendingAction>();
  if (!action) throw new AdminError("Xác nhận đã hết hạn, đã dùng hoặc không thuộc bạn/server này. Tạo lại lệnh để xem trước.");
  return action;
}
export async function claimPendingAction(env: AdminEnv, interaction: AdminInteraction, id: string, kind: string): Promise<PendingAction> {
  const action = await readPendingAction(env, interaction, id, kind);
  const results = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare("UPDATE bot_admin_actions SET status='executing' WHERE id=? AND actor_id=? AND guild_id=? AND status='pending' AND expires_at>? AND EXISTS (SELECT 1 FROM bot_guild_audit WHERE id=? AND status='pending')").bind(id, action.actor_id, action.guild_id, Date.now(), id),
    env.LLM_USAGE_DB.prepare("UPDATE bot_guild_audit SET status='executing' WHERE id=? AND status='pending' AND EXISTS (SELECT 1 FROM bot_admin_actions WHERE id=? AND status='executing')").bind(id, id),
  ]);
  if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1) throw new AdminError("Thao tác đã được xác nhận, hết hạn hoặc thiếu audit. Không tự chạy lại.");
  return action;
}
export async function finishPendingAction(env: AdminEnv, action: PendingAction, status: "completed" | "failed", targetId: string | null): Promise<void> {
  const results = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare("UPDATE bot_admin_actions SET status=? WHERE id=? AND status='executing' AND EXISTS (SELECT 1 FROM bot_guild_audit WHERE id=? AND status='executing')").bind(status, action.id, action.id),
    env.LLM_USAGE_DB.prepare("UPDATE bot_guild_audit SET status=?,target_id=? WHERE id=? AND status='executing' AND EXISTS (SELECT 1 FROM bot_admin_actions WHERE id=? AND status=?)").bind(status, targetId, action.id, action.id, status),
  ]);
  if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1) throw new AdminError("Không xác nhận được audit; kiểm tra trạng thái Discord. Không tự thử lại.");
}

type ModerationPayload = { action: "timeout" | "untimeout" | "kick" | "ban"; target: string; minutes?: number } | { action: "delete"; channel: string; message: string };
function parsePayload(value: unknown): ModerationPayload {
  if (!value || typeof value !== "object") throw new AdminError("Thao tác không hợp lệ.");
  const p = value as Record<string, unknown>;
  if (p.action === "delete" && validDiscordId(p.channel) && validDiscordId(p.message)) return { action: "delete", channel: p.channel, message: p.message };
  if (["timeout", "untimeout", "kick", "ban"].includes(String(p.action)) && validDiscordId(p.target)) {
    if (p.action === "timeout" && (!Number.isInteger(p.minutes) || Number(p.minutes) < 1 || Number(p.minutes) > 40320)) throw new AdminError("Timeout cần từ 1 đến 40320 phút.");
    return { action: p.action as "timeout" | "untimeout" | "kick" | "ban", target: p.target, ...(p.action === "timeout" ? { minutes: Number(p.minutes) } : {}) };
  }
  throw new AdminError("Thao tác hoặc ID không hợp lệ.");
}
function requiredPermission(payload: ModerationPayload): bigint {
  return payload.action === "delete" ? DiscordPermission.MANAGE_MESSAGES : payload.action === "kick" ? DiscordPermission.KICK_MEMBERS : payload.action === "ban" ? DiscordPermission.BAN_MEMBERS : DiscordPermission.MODERATE_MEMBERS;
}
async function checkTarget(auth: GuildAuthorization, payload: ModerationPayload): Promise<void> {
  if (payload.action === "delete") {
    await authorizeChannelAdministration(auth, payload.channel, DiscordPermission.MANAGE_MESSAGES);
    const message = await auth.rest.request<{ id: string; channel_id: string }>("GET", `/channels/${payload.channel}/messages/${payload.message}`);
    if (message.id !== payload.message || message.channel_id !== payload.channel) throw new AdminError("Không xác minh được tin nhắn.");
    return;
  }
  if ([auth.actorId, auth.botId, auth.guild.owner_id].includes(payload.target)) throw new AdminError("Không được thao tác lên chính bạn, bot hoặc chủ server.");
  const target = await auth.rest.request<GuildMember>("GET", `/guilds/${auth.guildId}/members/${payload.target}`);
  if (target.user?.id !== payload.target || !Array.isArray(target.roles) || target.user.bot) throw new AdminError("Không xác minh được thành viên hoặc target là bot.");
  memberPermissions(target, auth.roles, auth.guildId); // Validate target role IDs before hierarchy comparisons.
  const rank = (member: GuildMember) => Math.max(0, ...auth.roles.filter(r => member.roles.includes(r.id)).map(r => r.position));
  if ((auth.actorId !== auth.guild.owner_id && rank(auth.actor) <= rank(target)) || rank(auth.bot) <= rank(target)) throw new AdminError("Role của bạn và bot phải cao hơn role của thành viên đích.");
  if ((payload.action === "timeout" || payload.action === "untimeout") && (memberPermissions(target, auth.roles, auth.guildId) & DiscordPermission.ADMINISTRATOR) !== 0n) throw new AdminError("Không timeout thành viên có quyền Administrator.");
}
function describe(payload: ModerationPayload): string {
  return payload.action === "delete" ? `DELETE tin nhắn ${payload.message} tại channel ${payload.channel}` : `${payload.action.toUpperCase()} user ${payload.target}${payload.action === "timeout" ? ` trong ${payload.minutes} phút` : ""}`;
}
/** Deterministic human-only actions. Never exposed to the LLM or runtime tools. */
export async function handleModerationInteraction(interaction: AdminInteraction, env: AdminEnv, fetcher: typeof fetch = fetch): Promise<Response> {
  let claimed: PendingAction | undefined;
  try {
    if (interaction.type === 2 && interaction.data?.name === "moderate") {
      const entries = interaction.data.options ?? [];
      const subcommand = entries.find(x => x.options);
      const options = subcommand?.options ?? entries;
      const values = Object.fromEntries(options.map(x => [x.name, x.value]));
      const payload = parsePayload({ ...values, action: subcommand?.name ?? values.action, target: values.user ?? values.target });
      const auth = await authorizeGuildAdministration(interaction, env, requiredPermission(payload), fetcher);
      await checkTarget(auth, payload);
      const id = await createPendingAction(env, auth, "moderation", payload);
      return adminNotice(`Xem trước: ${describe(payload)}. Thao tác chỉ chạy sau xác nhận của bạn trong server này, hết hạn sau 2 phút. Không gọi AI.`, [{ type: 1, components: [{ type: 2, style: 4, label: "Xác nhận thao tác", custom_id: `moderate:confirm:${id}` }] }]);
    }
    const match = interaction.type === 3 && interaction.data?.custom_id?.match(/^moderate:confirm:([a-f0-9-]{36})$/);
    if (!match) return adminNotice("Thao tác moderation không hợp lệ.");
    const pending = await readPendingAction(env, interaction, match[1], "moderation");
    const payload = parsePayload(JSON.parse(pending.payload));
    const auth = await authorizeGuildAdministration(interaction, env, requiredPermission(payload), fetcher);
    await checkTarget(auth, payload); // Fresh permissions + target hierarchy before the one-use claim.
    claimed = await claimPendingAction(env, interaction, pending.id, "moderation");
    if (payload.action === "delete") await auth.rest.request("DELETE", `/channels/${payload.channel}/messages/${payload.message}`);
    else if (payload.action === "kick") await auth.rest.request("DELETE", `/guilds/${auth.guildId}/members/${payload.target}`);
    else if (payload.action === "ban") await auth.rest.request("PUT", `/guilds/${auth.guildId}/bans/${payload.target}`, { delete_message_seconds: 0 });
    else await auth.rest.request("PATCH", `/guilds/${auth.guildId}/members/${payload.target}`, { communication_disabled_until: payload.action === "untimeout" ? null : new Date(Date.now() + payload.minutes! * 60_000).toISOString() });
    await finishPendingAction(env, claimed, "completed", payload.action === "delete" ? payload.message : payload.target);
    return adminNotice(`Discord đã xác nhận: ${describe(payload)}. Audit đã ghi; không tiêu thụ request AI.`);
  } catch (error) {
    if (claimed) { try { await finishPendingAction(env, claimed, "failed", null); } catch { /* Claimed remains non-replayable even if audit storage fails. */ } }
    const detail = error instanceof AdminError ? error.message : "Không xác minh được thao tác hoặc ghi audit. Kiểm tra migration/database.";
    return adminNotice(`${detail}${claimed ? " Xác nhận đã dùng, không tự thử lại; kiểm tra Discord trước khi tạo yêu cầu mới." : " Chưa gửi thao tác thay đổi tới Discord."}`);
  }
}
