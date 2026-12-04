import { isOwner, userTier } from "./permissions";

type SettingsEnv = { BOT_OWNER_IDS?: string; LLM_USAGE_DB: D1Database };
interface Interaction {
  id?: string; type: number; guild_id?: string | null; channel_id?: string;
  user?: { id?: string }; member?: { user?: { id?: string }; permissions?: string };
  data?: { name?: string; custom_id?: string; components?: Array<{ components?: Array<{ custom_id?: string; value?: string }> }> };
}
interface Settings { scope_id: string; ai_enabled: number; memory_enabled: number; allowed_channels: string; version: number }
interface Draft extends Settings { nonce: string; actor_id: string; expected_version: number; revision: number; expires_at: number; consumed_at: number | null }
const GLOBAL = "global", TTL = 15 * 60_000;
const mentions = { parse: [] as string[] };
const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
const response = (data: unknown, type = 4) => new Response(JSON.stringify({ type, data }), { headers: { "Content-Type": "application/json" } });
const notice = (content: string) => response({ content, flags: 64, allowed_mentions: mentions });
const button = (label: string, custom_id: string, style = 2) => ({ type: 2, label, custom_id, style });
const row = (...components: ReturnType<typeof button>[]) => ({ type: 1, components });
function channels(value: string): string[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.length > 25 || !parsed.every(x => typeof x === "string" && /^\d{1,20}$/.test(x))) throw new Error("Invalid stored channel allowlist");
  return parsed;
}
/** Global pause applies to every rank and DM. Missing tables/DB failures must propagate to caller (fail closed). */
export async function getAIPolicy(db: D1Database, context: { guildId?: string; channelId?: string; isDM?: boolean }): Promise<{ allowed: boolean; memoryEnabled: boolean }> {
  const rows = await db.prepare("SELECT * FROM bot_ai_settings WHERE scope_id IN (?, ?)").bind(GLOBAL, context.isDM ? GLOBAL : context.guildId ?? "").all<Settings>();
  const global = rows.results.find(x => x.scope_id === GLOBAL);
  if (global && global.ai_enabled !== 1) return { allowed: false, memoryEnabled: false };
  if (context.isDM) return { allowed: true, memoryEnabled: true };
  if (!context.guildId) return { allowed: false, memoryEnabled: false };
  const guild = rows.results.find(x => x.scope_id === context.guildId);
  const allowedChannels = channels(guild?.allowed_channels ?? "[]");
  const allowed = (!guild || guild.ai_enabled === 1) && (!allowedChannels.length || (!!context.channelId && allowedChannels.includes(context.channelId)));
  return { allowed, memoryEnabled: allowed && guild?.memory_enabled === 1 };
}
async function settings(db: D1Database, scope: string): Promise<Settings> {
  await db.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(scope).run();
  const value = await db.prepare("SELECT * FROM bot_ai_settings WHERE scope_id = ?").bind(scope).first<Settings>();
  if (!value) throw new Error("Settings unavailable");
  channels(value.allowed_channels);
  return value;
}
async function createDraft(db: D1Database, actor: string, scope: string, ai?: number): Promise<Draft> {
  const current = await settings(db, scope), key = nonce(), now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM bot_settings_drafts WHERE expires_at <= ? OR consumed_at IS NOT NULL").bind(now),
    db.prepare("INSERT INTO bot_settings_drafts(nonce, actor_id, scope_id, expected_version, ai_enabled, memory_enabled, allowed_channels, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(key, actor, scope, current.version, ai ?? current.ai_enabled, current.memory_enabled, current.allowed_channels, now + TTL),
  ]);
  return { ...current, nonce: key, actor_id: actor, expected_version: current.version, ai_enabled: ai ?? current.ai_enabled, revision: 0, expires_at: now + TTL, consumed_at: null };
}
function draftView(draft: Draft) {
  const key = `${draft.nonce}:${draft.revision}`, ids = channels(draft.allowed_channels);
  return { flags: 64, allowed_mentions: mentions,
    embeds: [{ title: "Yuuka · Cấu hình AI server", color: 0x8b5cf6,
      description: "Bản nháp riêng · chỉ lưu khi bấm Save. Hết hạn sau 15 phút. Memory chỉ lưu khi người dùng cũng bật /memory on. Quyền bot được kiểm tra lại ở mỗi thao tác.",
      fields: [{ name: "AI", value: draft.ai_enabled ? "Bật" : "Tắt" }, { name: "Memory server (cần user opt-in)", value: draft.memory_enabled ? "Bật" : "Tắt" },
        { name: "Kênh được dùng", value: ids.join(", ") || "Mọi kênh bot có quyền truy cập" },
        { name: "Giới hạn cố định", value: "1.000 request AI/ngày Việt Nam/server; owner/manager miễn lượt. Safety không thể tắt tại đây." }] }],
    components: [row(button("Bật/tắt AI", `settings:ai:${key}`), button("Bật/tắt memory", `settings:memory:${key}`), button("Chọn kênh", `settings:channels:${key}`)),
      row(button("Save", `settings:save:${key}`, 3), button("Cancel", `settings:cancel:${key}`, 4), button("Reload", `settings:reload:${key}`))],
  };
}
export async function aiControlView(env: SettingsEnv) {
  const current = await settings(env.LLM_USAGE_DB, GLOBAL);
  return { flags: 64, allowed_mentions: mentions, content: `AI toàn bot: ${current.ai_enabled ? "đang bật" : "đang TẠM DỪNG"}. Tạm dừng áp dụng cả owner/manager và DM; panel/quản trị vẫn hoạt động.`,
    components: [row(button(current.ai_enabled ? "Tạm dừng AI toàn bot" : "Bật lại AI toàn bot", current.ai_enabled ? "ai-control:pause" : "ai-control:resume", current.ai_enabled ? 4 : 3))] };
}
const invalid = () => notice("Bản nháp đã cũ, hết hạn, đã dùng hoặc không dành cho bạn. Mở lại /settings hoặc /ai-control.");
/** Single-statement CAS plus atomic consume. No saved settings can be overwritten by stale/replayed drafts. */
async function save(db: D1Database, d: Draft, actor: string, now: number, owner: boolean): Promise<boolean> {
  const valid = "nonce = ? AND actor_id = ? AND scope_id = ? AND revision = ? AND consumed_at IS NULL AND expires_at > ?";
  const args = [d.nonce, actor, d.scope_id, d.revision, now];
  const results = await db.batch([
    db.prepare(`UPDATE bot_ai_settings SET ai_enabled = ?, memory_enabled = ?, allowed_channels = ?, version = version + 1, update_nonce = ?
      WHERE scope_id = ? AND version = ? AND (? = 1 OR EXISTS(SELECT 1 FROM bot_managers WHERE user_id = ?)) AND EXISTS(SELECT 1 FROM bot_settings_drafts WHERE ${valid})`)
      .bind(d.ai_enabled, d.memory_enabled, d.allowed_channels, d.nonce, d.scope_id, d.expected_version, owner ? 1 : 0, actor, ...args),
    db.prepare(`INSERT INTO bot_settings_audit(actor_id, scope_id, version, created_at)
      SELECT ?, scope_id, version, ? FROM bot_ai_settings WHERE scope_id = ? AND update_nonce = ?
      AND EXISTS(SELECT 1 FROM bot_settings_drafts WHERE ${valid})`)
      .bind(actor, now, d.scope_id, d.nonce, ...args),
    db.prepare(`UPDATE bot_settings_drafts SET consumed_at = ? WHERE ${valid}
      AND EXISTS(SELECT 1 FROM bot_ai_settings WHERE scope_id = ? AND update_nonce = ?)`)
      .bind(now, ...args, d.scope_id, d.nonce),
  ]);
  return results[0].meta.changes === 1 && results[1].meta.changes === 1 && results[2].meta.changes === 1;
}
export async function handleSettingsInteraction(interaction: Interaction, env: SettingsEnv): Promise<Response> {
  const id = interaction.data?.custom_id, global = interaction.data?.name === "ai-control" || id?.startsWith("ai-control:");
  const isDM = interaction.guild_id === undefined || interaction.guild_id === null;
  const actor = isDM ? interaction.user?.id ?? "" : interaction.member?.user?.id ?? "";
  if (!/^\d{1,20}$/.test(actor) || (isDM ? !!interaction.member : !!interaction.user)) return notice("Danh tính tương tác không hợp lệ.");
  try {
    if (global) {
      if (!isDM || !isOwner(env, actor)) return notice("Chỉ chủ bot được điều khiển AI toàn bot, trong DM.");
      if ((interaction.type === 2 && interaction.data?.name === "ai-control") || (interaction.type === 3 && id === "ai-control:open")) return response(await aiControlView(env));
      if (interaction.type === 3 && (id === "ai-control:pause" || id === "ai-control:resume")) {
        const d = await createDraft(env.LLM_USAGE_DB, actor, GLOBAL, id.endsWith(":pause") ? 0 : 1);
        return response({ flags: 64, allowed_mentions: mentions, content: `Xác nhận ${d.ai_enabled ? "BẬT LẠI" : "TẠM DỪNG"} AI toàn bot? Áp dụng mọi server và DM, kể cả chủ bot.`,
          components: [row(button("Xác nhận", `ai-control:confirm:${d.nonce}:0`, d.ai_enabled ? 3 : 4), button("Huỷ", `ai-control:cancel:${d.nonce}:0`))] });
      }
    } else {
      if (isDM || !/^\d{1,20}$/.test(interaction.guild_id ?? "")) return notice("/settings chỉ dùng trong server. Dùng /ai-control trong DM để điều khiển toàn bot.");
      if (await userTier(env, env.LLM_USAGE_DB, actor) === "user") return notice("Chỉ chủ bot hoặc người quản lí được chủ bot cấp quyền mới được cấu hình. Discord Administrator không cấp quyền này.");
      if (interaction.type === 2 && interaction.data?.name === "settings") return response(draftView(await createDraft(env.LLM_USAGE_DB, actor, interaction.guild_id!)));
    }
    const match = id?.match(/^(settings|ai-control):(ai|memory|channels|channels-modal|save|cancel|reload|confirm):([0-9a-f]{32}):(\d{1,10})$/);
    if (!match || (global ? match[1] !== "ai-control" : match[1] !== "settings")) return invalid();
    const [, , action, key, revision] = match, now = Date.now(), scope = global ? GLOBAL : interaction.guild_id!;
    const d = await env.LLM_USAGE_DB.prepare("SELECT * FROM bot_settings_drafts WHERE nonce = ? AND actor_id = ? AND scope_id = ? AND revision = ? AND consumed_at IS NULL AND expires_at > ?")
      .bind(key, actor, scope, Number(revision), now).first<Draft>();
    if (!d) return invalid();
    const where = "nonce = ? AND actor_id = ? AND scope_id = ? AND revision = ? AND consumed_at IS NULL AND expires_at > ?";
    const args = [key, actor, scope, Number(revision), now];
    if (interaction.type === 3 && action === "cancel") {
      await env.LLM_USAGE_DB.prepare(`UPDATE bot_settings_drafts SET consumed_at = ? WHERE ${where}`).bind(now, ...args).run();
      return notice("Đã huỷ bản nháp. Cấu hình đang áp dụng không thay đổi.");
    }
    if (global) {
      if (interaction.type !== 3 || action !== "confirm") return invalid();
      if (!await save(env.LLM_USAGE_DB, d, actor, now, isOwner(env, actor))) return invalid();
      return response(await aiControlView(env));
    }
    if (interaction.type === 3 && action === "reload") {
      await env.LLM_USAGE_DB.prepare(`UPDATE bot_settings_drafts SET consumed_at = ? WHERE ${where}`).bind(now, ...args).run();
      return response(draftView(await createDraft(env.LLM_USAGE_DB, actor, scope)));
    }
    if (interaction.type === 3 && action === "save") {
      if (!await save(env.LLM_USAGE_DB, d, actor, now, isOwner(env, actor))) return notice("Chưa lưu: cấu hình hoặc bản nháp đã thay đổi. Mở lại /settings để tải bản mới; không ghi đè cấu hình mới hơn.");
      return notice("Đã lưu cấu hình AI server. Các request tiếp theo và tác vụ đang chờ sẽ kiểm tra chính sách mới.");
    }
    if (interaction.type === 3 && action === "channels") return response({ custom_id: `settings:channels-modal:${key}:${revision}`, title: "Kênh được dùng AI",
      components: [{ type: 1, components: [{ type: 4, custom_id: "channels", label: "Tối đa 25 channel IDs; trống = mọi kênh", style: 2, required: false, max_length: 550, value: channels(d.allowed_channels).join(", ") }] }] }, 9);
    let assignment: string, value: unknown;
    if (interaction.type === 3 && (action === "ai" || action === "memory")) { assignment = action === "ai" ? "ai_enabled" : "memory_enabled"; value = action === "ai" ? 1 - d.ai_enabled : 1 - d.memory_enabled; }
    else if (interaction.type === 5 && action === "channels-modal") {
      const raw = interaction.data?.components?.flatMap(x => x.components ?? []).find(x => x.custom_id === "channels")?.value;
      if (typeof raw !== "string" || raw.length > 550) return notice("Danh sách kênh không hợp lệ.");
      const ids = [...new Set(raw.trim() ? raw.trim().split(/[\s,]+/) : [])];
      if (ids.length > 25 || ids.some(x => !/^\d{1,20}$/.test(x))) return notice("Chỉ nhận tối đa 25 Discord channel IDs, phân cách bằng dấu phẩy hoặc khoảng trắng.");
      assignment = "allowed_channels"; value = JSON.stringify(ids);
    } else return invalid();
    const changed = await env.LLM_USAGE_DB.prepare(`UPDATE bot_settings_drafts SET ${assignment} = ?, revision = revision + 1 WHERE ${where}`).bind(value, ...args).run();
    if (changed.meta.changes !== 1) return invalid();
    return response(draftView({ ...d, [assignment]: value, revision: d.revision + 1 }));
  } catch { return notice("Không đọc/lưu được cấu hình. AI không được tự bỏ qua lỗi chính sách; chủ bot cần kiểm tra database/migration 0008 trước khi thử lại."); }
}
