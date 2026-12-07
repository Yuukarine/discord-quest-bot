import { effectiveManagerCapabilities, hasCapability, isOwner, scopeAllowed, type ManagerCapability } from "./permissions";
import { DAILY_REQUEST_LIMIT } from "./request-budget";

type SettingsEnv = { BOT_OWNER_IDS?: string; LLM_USAGE_DB: D1Database };
export type SharedContextMode = "off" | "reply_and_thread";

export interface AIPolicy {
  allowed: boolean;
  memoryEnabled: boolean;
}

export interface ExtendedAIPolicy extends AIPolicy {
  sharedContextMode: SharedContextMode;
  visionEnabled: boolean;
  codeFileEnabled: boolean;
  nlModerationEnabled: boolean;
  antispamEnabled: boolean;
  dailyQuotaLimit: number;
  blocked: boolean;
}

interface Interaction {
  id?: string; type: number; guild_id?: string | null; channel_id?: string;
  user?: { id?: string }; member?: { user?: { id?: string }; permissions?: string };
  data?: {
    name?: string;
    custom_id?: string;
    values?: string[];
    components?: Array<{ components?: Array<{ custom_id?: string; value?: string }> }>;
  };
}
interface Settings {
  scope_id: string;
  ai_enabled: number;
  memory_enabled: number;
  allowed_channels: string;
  shared_context_mode?: string;
  vision_enabled?: number;
  code_file_enabled?: number;
  nl_moderation_enabled?: number;
  antispam_enabled?: number;
  daily_quota_override?: number | null;
  blocked?: number;
  version: number;
}
interface Draft extends Settings {
  nonce: string;
  actor_id: string;
  expected_version: number;
  revision: number;
  expires_at: number;
  consumed_at: number | null;
}

const GLOBAL = "global", TTL = 15 * 60_000;
const mentions = { parse: [] as string[] };
const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
const response = (data: unknown, type = 4) => new Response(JSON.stringify({ type, data }), { headers: { "Content-Type": "application/json" } });
const notice = (content: string) => response({ content, flags: 64, allowed_mentions: mentions });
const button = (label: string, custom_id: string, style = 2, disabled = false) => ({ type: 2, label, custom_id, style, ...(disabled ? { disabled: true } : {}) });
const row = (...components: Array<Record<string, unknown>>) => ({ type: 1, components });

function channels(value: string): string[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.length > 25 || !parsed.every(x => typeof x === "string" && /^\d{1,20}$/.test(x))) throw new Error("Invalid stored channel allowlist");
  return parsed;
}

function normalizeSharedMode(value: unknown): SharedContextMode {
  return value === "reply_and_thread" ? "reply_and_thread" : "off";
}

export async function getGlobalDefaults(db: D1Database): Promise<{
  sharedContextMode: SharedContextMode;
  visionEnabled: boolean;
  codeFileEnabled: boolean;
}> {
  try {
    const rows = await db.prepare(
      "SELECT key, value FROM bot_global_policy WHERE key IN ('default_shared_context_mode','default_vision_enabled','default_code_file_enabled')",
    ).all<{ key: string; value: string }>();
    const map = new Map(rows.results.map(r => [r.key, r.value]));
    return {
      sharedContextMode: normalizeSharedMode(map.get("default_shared_context_mode")),
      visionEnabled: map.get("default_vision_enabled") !== "0",
      codeFileEnabled: map.get("default_code_file_enabled") !== "0",
    };
  } catch {
    return { sharedContextMode: "off", visionEnabled: true, codeFileEnabled: true };
  }
}

/** Full policy including multi-user shared context, vision, code-as-file, NL moderation, anti-spam, quota override, and server block state. */
export async function getExtendedAIPolicy(
  db: D1Database,
  context: { guildId?: string; channelId?: string; isDM?: boolean; platform?: "discord" | "telegram" },
): Promise<ExtendedAIPolicy> {
  const inferredPlatform = context.platform ?? (context.guildId?.startsWith("tg:") ? "telegram" : "discord");
  const platformGlobal = inferredPlatform === "telegram" ? "global_telegram" : "global_discord";
  const scope = context.isDM ? GLOBAL : context.guildId ?? "";

  let settingsRows: Settings[];
  let defaults: { sharedContextMode: SharedContextMode; visionEnabled: boolean; codeFileEnabled: boolean };
  try {
    const [sRes, dRes] = await db.batch([
      db.prepare("SELECT * FROM bot_ai_settings WHERE scope_id IN (?, ?, ?)").bind(GLOBAL, platformGlobal, scope),
      db.prepare("SELECT key, value FROM bot_global_policy WHERE key IN ('default_shared_context_mode','default_vision_enabled','default_code_file_enabled')"),
    ]);
    settingsRows = sRes.results as Settings[];
    const map = new Map((dRes.results as Array<{ key: string; value: string }>).map(r => [r.key, r.value]));
    defaults = {
      sharedContextMode: normalizeSharedMode(map.get("default_shared_context_mode")),
      visionEnabled: map.get("default_vision_enabled") !== "0",
      codeFileEnabled: map.get("default_code_file_enabled") !== "0",
    };
  } catch {
    // Graceful fallback if bot_global_policy is absent while still propagating bot_ai_settings errors (fail closed).
    const sRes = await db.prepare("SELECT * FROM bot_ai_settings WHERE scope_id IN (?, ?, ?)")
      .bind(GLOBAL, platformGlobal, scope).all<Settings>();
    settingsRows = sRes.results;
    defaults = { sharedContextMode: "off", visionEnabled: true, codeFileEnabled: true };
  }

  const global = settingsRows.find(x => x.scope_id === GLOBAL);
  const platRow = settingsRows.find(x => x.scope_id === platformGlobal);
  if ((global && global.ai_enabled !== 1) || (platRow && platRow.ai_enabled !== 1)) {
    return {
      allowed: false,
      memoryEnabled: false,
      sharedContextMode: "off",
      visionEnabled: false,
      codeFileEnabled: false,
      nlModerationEnabled: false,
      antispamEnabled: false,
      dailyQuotaLimit: DAILY_REQUEST_LIMIT,
      blocked: false,
    };
  }
  if (context.isDM) {
    return {
      allowed: true,
      memoryEnabled: true,
      sharedContextMode: "off",
      visionEnabled: defaults.visionEnabled,
      codeFileEnabled: defaults.codeFileEnabled,
      nlModerationEnabled: false,
      antispamEnabled: false,
      dailyQuotaLimit: DAILY_REQUEST_LIMIT,
      blocked: false,
    };
  }
  if (!context.guildId) {
    return {
      allowed: false,
      memoryEnabled: false,
      sharedContextMode: "off",
      visionEnabled: false,
      codeFileEnabled: false,
      nlModerationEnabled: false,
      antispamEnabled: false,
      dailyQuotaLimit: DAILY_REQUEST_LIMIT,
      blocked: false,
    };
  }
  const guild = settingsRows.find(x => x.scope_id === context.guildId);
  const blocked = guild?.blocked === 1;
  const allowedChannels = channels(guild?.allowed_channels ?? "[]");
  const allowed = !blocked && (!guild || guild.ai_enabled === 1) && (!allowedChannels.length || (!!context.channelId && allowedChannels.includes(context.channelId)));
  const dailyQuotaLimit = typeof guild?.daily_quota_override === "number" && guild.daily_quota_override >= 1 && guild.daily_quota_override <= DAILY_REQUEST_LIMIT
    ? guild.daily_quota_override
    : DAILY_REQUEST_LIMIT;
  return {
    allowed,
    memoryEnabled: allowed && guild?.memory_enabled === 1,
    sharedContextMode: guild ? normalizeSharedMode(guild.shared_context_mode) : defaults.sharedContextMode,
    visionEnabled: guild ? guild.vision_enabled !== 0 : defaults.visionEnabled,
    codeFileEnabled: guild ? guild.code_file_enabled !== 0 : defaults.codeFileEnabled,
    nlModerationEnabled: !blocked && guild?.nl_moderation_enabled === 1,
    antispamEnabled: !blocked && guild?.antispam_enabled === 1,
    dailyQuotaLimit,
    blocked,
  };
}

/** Global pause applies to every rank and DM. Missing tables/DB failures must propagate to caller (fail closed). */
export async function getAIPolicy(
  db: D1Database,
  context: { guildId?: string; channelId?: string; isDM?: boolean; platform?: "discord" | "telegram" },
): Promise<AIPolicy> {
  const inferredPlatform = context.platform ?? (context.guildId?.startsWith("tg:") ? "telegram" : "discord");
  const platformGlobal = inferredPlatform === "telegram" ? "global_telegram" : "global_discord";
  const scope = context.isDM ? GLOBAL : context.guildId ?? "";
  const rows = await db.prepare(
    "SELECT scope_id, ai_enabled, memory_enabled, allowed_channels, blocked FROM bot_ai_settings WHERE scope_id IN (?, ?, ?)",
  ).bind(GLOBAL, platformGlobal, scope).all<Pick<Settings, "scope_id" | "ai_enabled" | "memory_enabled" | "allowed_channels" | "blocked">>();
  const global = rows.results.find(x => x.scope_id === GLOBAL);
  const platRow = rows.results.find(x => x.scope_id === platformGlobal);
  if ((global && global.ai_enabled !== 1) || (platRow && platRow.ai_enabled !== 1)) {
    return { allowed: false, memoryEnabled: false };
  }
  if (context.isDM) return { allowed: true, memoryEnabled: true };
  if (!context.guildId) return { allowed: false, memoryEnabled: false };
  const guild = rows.results.find(x => x.scope_id === context.guildId);
  const blocked = guild?.blocked === 1;
  const allowedChannels = channels(guild?.allowed_channels ?? "[]");
  const allowed = !blocked && (!guild || guild.ai_enabled === 1) && (!allowedChannels.length || (!!context.channelId && allowedChannels.includes(context.channelId)));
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
  const sharedMode = normalizeSharedMode(current.shared_context_mode);
  const vision = current.vision_enabled === 0 ? 0 : 1;
  const codeFile = current.code_file_enabled === 0 ? 0 : 1;
  const nlMod = current.nl_moderation_enabled === 1 ? 1 : 0;
  const antispam = current.antispam_enabled === 1 ? 1 : 0;
  await db.batch([
    db.prepare("DELETE FROM bot_settings_drafts WHERE expires_at <= ? OR consumed_at IS NOT NULL").bind(now),
    db.prepare(`INSERT INTO bot_settings_drafts(
        nonce, actor_id, scope_id, expected_version, ai_enabled, memory_enabled, allowed_channels,
        shared_context_mode, vision_enabled, code_file_enabled, nl_moderation_enabled, antispam_enabled, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(key, actor, scope, current.version, ai ?? current.ai_enabled, current.memory_enabled, current.allowed_channels, sharedMode, vision, codeFile, nlMod, antispam, now + TTL),
  ]);
  return {
    ...current,
    nonce: key,
    actor_id: actor,
    expected_version: current.version,
    ai_enabled: ai ?? current.ai_enabled,
    shared_context_mode: sharedMode,
    vision_enabled: vision,
    code_file_enabled: codeFile,
    nl_moderation_enabled: nlMod,
    antispam_enabled: antispam,
    revision: 0,
    expires_at: now + TTL,
    consumed_at: null,
  };
}

function draftView(
  draft: Draft,
  caps: { ai: boolean; memory: boolean; features: boolean } = { ai: true, memory: true, features: true },
) {
  const key = `${draft.nonce}:${draft.revision}`, ids = channels(draft.allowed_channels);
  const sharedLabel = normalizeSharedMode(draft.shared_context_mode) === "reply_and_thread" ? "Đang bật (Reply & Chủ đề)" : "Đang tắt (chỉ 1-1)";
  const quotaLabel = typeof draft.daily_quota_override === "number"
    ? `${draft.daily_quota_override.toLocaleString("vi-VN")}/${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")}`
    : `${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")}`;
  return {
    flags: 64,
    allowed_mentions: mentions,
    embeds: [{
      title: "Yuuka · Cài đặt AI cho server",
      color: 0x8b5cf6,
      description: "Bản nháp riêng · thay đổi chỉ áp dụng sau khi bấm Lưu (hết hạn sau 15 phút). Trí nhớ cá nhân cần thành viên tự bật /memory on; chế độ nhiều người hoạt động khi reply hoặc chat trong chủ đề.",
      fields: [
        { name: "Trả lời AI", value: draft.ai_enabled ? "Bật" : "Tắt", inline: true },
        { name: "Trí nhớ server (24 giờ)", value: draft.memory_enabled ? "Bật" : "Tắt", inline: true },
        { name: "Hiểu nhiều người cùng chat", value: sharedLabel, inline: true },
        { name: "Đọc ảnh · Tự gửi tệp code", value: `${draft.vision_enabled !== 0 ? "Đọc ảnh: Bật" : "Đọc ảnh: Tắt"} · ${draft.code_file_enabled !== 0 ? "Tệp code: Bật" : "Tệp code: Tắt"}`, inline: true },
        { name: "Quản trị bằng AI · Chống spam", value: `${draft.nl_moderation_enabled === 1 ? "AI Quản trị: Bật" : "AI Quản trị: Tắt"} · ${draft.antispam_enabled === 1 ? "Chống spam: Bật" : "Chống spam: Tắt"}`, inline: true },
        { name: "Kênh được phép dùng AI", value: ids.join(", ") || "Mọi kênh bot có quyền truy cập" },
        { name: "Giới hạn lượt hỏi mỗi ngày", value: `${quotaLabel} lượt/ngày (làm mới 00:00 Việt Nam); Chủ bot và Quản trị viên được miễn lượt.` },
      ],
    }],
    components: [
      row(
        button("Bật/tắt AI", `settings:ai:${key}`, 2, !caps.ai),
        button("Bật/tắt trí nhớ", `settings:memory:${key}`, 2, !caps.memory),
        button("Chọn kênh", `settings:channels:${key}`, 2, !caps.ai),
      ),
      row(
        button("Lưu cài đặt", `settings:save:${key}`, 3),
        button("Hủy", `settings:cancel:${key}`, 4),
        button("Tải lại", `settings:reload:${key}`),
        button("Nhiều người chat", `settings:shared:${key}`, 2, !caps.memory),
        button("Đọc hình ảnh", `settings:vision:${key}`, 2, !caps.features),
      ),
      row(
        button(draft.code_file_enabled !== 0 ? "Tắt gửi tệp code" : "Bật gửi tệp code", `settings:codefile:${key}`, 2, !caps.features),
        button(draft.nl_moderation_enabled === 1 ? "Tắt AI quản trị" : "Bật AI quản trị", `settings:nlmod:${key}`, 2, !caps.features),
        button(draft.antispam_enabled === 1 ? "Tắt chống spam" : "Bật chống spam", `settings:antispam:${key}`, 2, !caps.features),
      ),
      row({
        type: 8,
        custom_id: `settings:channel-select:${key}`,
        placeholder: "Chọn nhanh kênh được dùng AI (bỏ trống = mọi kênh)",
        channel_types: [0, 5, 10, 11, 12],
        min_values: 0,
        max_values: 25,
        disabled: !caps.ai,
      }),
    ],
  };
}

export async function aiControlView(env: SettingsEnv, actorIsOwner = true) {
  const current = await settings(env.LLM_USAGE_DB, GLOBAL);
  const canResume = actorIsOwner;
  return {
    flags: 64,
    allowed_mentions: mentions,
    content: `AI toàn bot: ${current.ai_enabled ? "đang bật" : "đang TẠM DỪNG"}. Tạm dừng áp dụng cả owner/manager và DM; panel/quản trị vẫn hoạt động.`,
    components: [
      row(
        current.ai_enabled
          ? button("Tạm dừng AI toàn bot", "ai-control:pause", 4)
          : button("Bật lại AI toàn bot", "ai-control:resume", 3, !canResume),
      ),
    ],
  };
}

const invalid = () => notice("Bản nháp đã cũ, hết hạn, đã dùng hoặc không dành cho bạn. Mở lại /settings hoặc /ai-control.");

/** Single-statement CAS plus atomic consume. No saved settings can be overwritten by stale/replayed drafts. */
async function save(db: D1Database, d: Draft, actor: string, now: number, owner: boolean): Promise<boolean> {
  const valid = "nonce = ? AND actor_id = ? AND scope_id = ? AND revision = ? AND consumed_at IS NULL AND expires_at > ?";
  const args = [d.nonce, actor, d.scope_id, d.revision, now];
  const sharedMode = normalizeSharedMode(d.shared_context_mode);
  const vision = d.vision_enabled === 0 ? 0 : 1;
  const codeFile = d.code_file_enabled === 0 ? 0 : 1;
  const nlMod = d.nl_moderation_enabled === 1 ? 1 : 0;
  const antispam = d.antispam_enabled === 1 ? 1 : 0;
  const results = await db.batch([
    db.prepare(`UPDATE bot_ai_settings
      SET ai_enabled = ?, memory_enabled = ?, allowed_channels = ?, shared_context_mode = ?, vision_enabled = ?, code_file_enabled = ?, nl_moderation_enabled = ?, antispam_enabled = ?, version = version + 1, update_nonce = ?
      WHERE scope_id = ? AND version = ? AND (? = 1 OR EXISTS(SELECT 1 FROM bot_managers WHERE user_id = ?)) AND EXISTS(SELECT 1 FROM bot_settings_drafts WHERE ${valid})`)
      .bind(d.ai_enabled, d.memory_enabled, d.allowed_channels, sharedMode, vision, codeFile, nlMod, antispam, d.nonce, d.scope_id, d.expected_version, owner ? 1 : 0, actor, ...args),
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

async function settingsCapsFor(env: SettingsEnv, actor: string, scopeId: string) {
  if (isOwner(env, actor)) return { ai: true, memory: true, features: true, any: true };
  const info = await effectiveManagerCapabilities(env.LLM_USAGE_DB, actor);
  if (!info || !scopeAllowed(info.profile.allowedScopes, scopeId)) {
    return { ai: false, memory: false, features: false, any: false };
  }
  const ai = info.effective.has("manage_guild_ai");
  const memory = info.effective.has("manage_guild_memory");
  const features = info.effective.has("manage_ai_features");
  return { ai, memory, features, any: ai || memory || features };
}

export async function handleSettingsInteraction(interaction: Interaction, env: SettingsEnv): Promise<Response> {
  const id = interaction.data?.custom_id, global = interaction.data?.name === "ai-control" || id?.startsWith("ai-control:");
  const isDM = interaction.guild_id === undefined || interaction.guild_id === null;
  const actor = isDM ? interaction.user?.id ?? "" : interaction.member?.user?.id ?? "";
  if (!/^\d{1,20}$/.test(actor) || (isDM ? !!interaction.member : !!interaction.user)) return notice("Danh tính tương tác không hợp lệ.");
  try {
    let guildCaps: { ai: boolean; memory: boolean; features: boolean; any: boolean } | null = null;
    if (global) {
      const ownerActor = isOwner(env, actor);
      const canEmergencyPause = !ownerActor && isDM && await hasCapability(env, env.LLM_USAGE_DB, actor, "emergency_pause_global");
      if (!isDM || (!ownerActor && !canEmergencyPause)) {
        return notice("Chỉ chủ bot được điều khiển AI toàn bot, trong DM.");
      }
      if ((interaction.type === 2 && interaction.data?.name === "ai-control") || (interaction.type === 3 && id === "ai-control:open")) {
        return response(await aiControlView(env, ownerActor));
      }
      if (interaction.type === 3 && (id === "ai-control:pause" || id === "ai-control:resume")) {
        if (id === "ai-control:resume" && !ownerActor) {
          return notice("Chỉ chủ bot mới được bật lại AI toàn bot sau khi tạm dừng khẩn cấp.");
        }
        const d = await createDraft(env.LLM_USAGE_DB, actor, GLOBAL, id.endsWith(":pause") ? 0 : 1);
        return response({
          flags: 64,
          allowed_mentions: mentions,
          content: `Xác nhận ${d.ai_enabled ? "BẬT LẠI" : "TẠM DỪNG"} AI toàn bot? Áp dụng mọi server và DM, kể cả chủ bot.`,
          components: [row(button("Xác nhận", `ai-control:confirm:${d.nonce}:0`, d.ai_enabled ? 3 : 4), button("Huỷ", `ai-control:cancel:${d.nonce}:0`))],
        });
      }
    } else {
      if (isDM || !/^\d{1,20}$/.test(interaction.guild_id ?? "")) return notice("/settings chỉ dùng trong server. Dùng /ai-control trong DM để điều khiển toàn bot.");
      guildCaps = await settingsCapsFor(env, actor, interaction.guild_id!);
      if (!guildCaps.any) {
        return notice("Chỉ chủ bot hoặc người quản lí được chủ bot cấp quyền cấu hình server này mới được dùng /settings. Discord Administrator không cấp quyền này.");
      }
      if (interaction.type === 2 && interaction.data?.name === "settings") {
        return response(draftView(await createDraft(env.LLM_USAGE_DB, actor, interaction.guild_id!), guildCaps));
      }
    }
    const match = id?.match(/^(settings|ai-control):(ai|memory|shared|vision|codefile|nlmod|antispam|channels|channels-modal|channel-select|save|cancel|reload|confirm):([0-9a-f]{32}):(\d{1,10})$/);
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
      const ownerActor = isOwner(env, actor);
      if (!ownerActor && (d.ai_enabled !== 0 || !await hasCapability(env, env.LLM_USAGE_DB, actor, "emergency_pause_global"))) {
        return notice("Bạn không có quyền xác nhận thao tác này.");
      }
      if (!await save(env.LLM_USAGE_DB, d, actor, now, ownerActor)) return invalid();
      return response(await aiControlView(env, ownerActor));
    }

    const caps = guildCaps ?? await settingsCapsFor(env, actor, scope);
    if (!caps.any) return notice("Quyền cấu hình của bạn đã bị thu hồi hoặc không bao gồm server này.");

    if (interaction.type === 3 && action === "reload") {
      await env.LLM_USAGE_DB.prepare(`UPDATE bot_settings_drafts SET consumed_at = ? WHERE ${where}`).bind(now, ...args).run();
      return response(draftView(await createDraft(env.LLM_USAGE_DB, actor, scope), caps));
    }
    if (interaction.type === 3 && action === "save") {
      // Re-verify per-field capability against live stored row before committing!
      const live = await settings(env.LLM_USAGE_DB, scope);
      const changedAi = d.ai_enabled !== live.ai_enabled || d.allowed_channels !== live.allowed_channels;
      const changedMem = d.memory_enabled !== live.memory_enabled || normalizeSharedMode(d.shared_context_mode) !== normalizeSharedMode(live.shared_context_mode);
      const changedFeat = (d.vision_enabled ?? 1) !== (live.vision_enabled ?? 1)
        || (d.code_file_enabled ?? 1) !== (live.code_file_enabled ?? 1)
        || (d.nl_moderation_enabled ?? 0) !== (live.nl_moderation_enabled ?? 0)
        || (d.antispam_enabled ?? 0) !== (live.antispam_enabled ?? 0);
      if ((changedAi && !caps.ai) || (changedMem && !caps.memory) || (changedFeat && !caps.features)) {
        return notice("Chủ bot đã giới hạn một số quyền cấu hình của bạn. Mở lại /settings để cập nhật.");
      }
      if (!await save(env.LLM_USAGE_DB, d, actor, now, isOwner(env, actor))) {
        return notice("Chưa lưu: cấu hình hoặc bản nháp đã thay đổi. Mở lại /settings để tải bản mới; không ghi đè cấu hình mới hơn.");
      }
      return notice("Đã lưu cấu hình AI server. Các request tiếp theo và tác vụ đang chờ sẽ kiểm tra chính sách mới.");
    }

    const requiredCap: Record<string, ManagerCapability> = {
      ai: "manage_guild_ai",
      channels: "manage_guild_ai",
      "channels-modal": "manage_guild_ai",
      "channel-select": "manage_guild_ai",
      memory: "manage_guild_memory",
      shared: "manage_guild_memory",
      vision: "manage_ai_features",
      codefile: "manage_ai_features",
      nlmod: "manage_ai_features",
      antispam: "manage_ai_features",
    };
    const need = requiredCap[action];
    if (need && !await hasCapability(env, env.LLM_USAGE_DB, actor, need, scope)) {
      return notice("Chủ bot chưa cấp quyền chỉnh mục này cho bạn.");
    }

    if (interaction.type === 3 && action === "channels") {
      return response({
        custom_id: `settings:channels-modal:${key}:${revision}`,
        title: "Kênh được dùng AI",
        components: [{ type: 1, components: [{ type: 4, custom_id: "channels", label: "Tối đa 25 channel IDs; trống = mọi kênh", style: 2, required: false, max_length: 550, value: channels(d.allowed_channels).join(", ") }] }],
      }, 9);
    }

    let assignment: string, value: unknown;
    if (interaction.type === 3 && action === "ai") { assignment = "ai_enabled"; value = 1 - d.ai_enabled; }
    else if (interaction.type === 3 && action === "memory") { assignment = "memory_enabled"; value = 1 - d.memory_enabled; }
    else if (interaction.type === 3 && action === "shared") {
      assignment = "shared_context_mode";
      value = normalizeSharedMode(d.shared_context_mode) === "reply_and_thread" ? "off" : "reply_and_thread";
    }
    else if (interaction.type === 3 && action === "vision") { assignment = "vision_enabled"; value = d.vision_enabled === 0 ? 1 : 0; }
    else if (interaction.type === 3 && action === "codefile") { assignment = "code_file_enabled"; value = d.code_file_enabled === 0 ? 1 : 0; }
    else if (interaction.type === 3 && action === "nlmod") { assignment = "nl_moderation_enabled"; value = d.nl_moderation_enabled === 1 ? 0 : 1; }
    else if (interaction.type === 3 && action === "antispam") { assignment = "antispam_enabled"; value = d.antispam_enabled === 1 ? 0 : 1; }
    else if (interaction.type === 3 && action === "channel-select") {
      const selected = Array.isArray(interaction.data?.values) ? [...new Set(interaction.data.values)] : [];
      if (selected.length > 25 || selected.some(x => !/^\d{1,20}$/.test(x))) return notice("Danh sách kênh không hợp lệ.");
      assignment = "allowed_channels";
      value = JSON.stringify(selected);
    }
    else if (interaction.type === 5 && action === "channels-modal") {
      const raw = interaction.data?.components?.flatMap(x => x.components ?? []).find(x => x.custom_id === "channels")?.value;
      if (typeof raw !== "string" || raw.length > 550) return notice("Danh sách kênh không hợp lệ.");
      const ids = [...new Set(raw.trim() ? raw.trim().split(/[\s,]+/) : [])];
      if (ids.length > 25 || ids.some(x => !/^\d{1,20}$/.test(x))) return notice("Chỉ nhận tối đa 25 Discord channel IDs, phân cách bằng dấu phẩy hoặc khoảng trắng.");
      assignment = "allowed_channels";
      value = JSON.stringify(ids);
    } else return invalid();

    const changed = await env.LLM_USAGE_DB.prepare(`UPDATE bot_settings_drafts SET ${assignment} = ?, revision = revision + 1 WHERE ${where}`).bind(value, ...args).run();
    if (changed.meta.changes !== 1) return invalid();
    return response(draftView({ ...d, [assignment]: value, revision: d.revision + 1 }, caps));
  } catch { return notice("Không đọc/lưu được cấu hình. AI không được tự bỏ qua lỗi chính sách; chủ bot cần kiểm tra database/migration 0008–0015 trước khi thử lại."); }
}
