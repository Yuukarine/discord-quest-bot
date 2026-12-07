import {
  CAPABILITY_LABELS,
  effectiveManagerCapabilities,
  getManagerPolicyCeiling,
  getManagerProfile,
  hasCapability,
  inferPreset,
  isOwner,
  MANAGER_CAPABILITIES,
  MANAGER_PRESETS,
  parseAllowedScopes,
  parseCapabilities,
  sanitizeAllowedScopes,
  sanitizeCapabilities,
  scopeAllowed,
  serializeAllowedScopes,
  type ManagerCapability,
  type ManagerPreset,
} from "./permissions";
import { getGlobalDefaults } from "./bot-settings";
import { cleanBotMessages, sendGuildAnnouncement } from "./discord-rest";
import { DAILY_REQUEST_LIMIT, vietnamDate } from "./request-budget";
import { sendTelegramChunk } from "./telegram";
import type { Env } from "./llm-queue";

type PanelEnv = Pick<
  Env,
  | "BOT_OWNER_IDS"
  | "LLM_USAGE_DB"
  | "LLM_MODEL"
  | "DISCORD_BOT_TOKEN"
  | "TELEGRAM_BOT_TOKEN"
  | "TELEGRAM_WEBHOOK_SECRET"
  | "TELEGRAM_OWNER_IDS"
>;

const CONFIRMATION_TTL_MS = 120_000;
const pendingNonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
const mentions = { parse: [] as string[] };
const button = (label: string, custom_id: string, style = 2, disabled = false) => ({
  type: 2,
  label,
  custom_id,
  style,
  ...(disabled ? { disabled: true } : {}),
});
const row = (...components: Array<Record<string, unknown>>) => ({ type: 1, components });
const response = (data: unknown, type = 4) => new Response(JSON.stringify({ type, data }), { headers: { "Content-Type": "application/json" } });
const notice = (content: string) => response({ content, flags: 64, allowed_mentions: mentions });

const OWNER_TABS = [
  { label: "📊 Tổng quan & Sức khỏe", value: "overview", description: "Trạng thái hệ thống, quota hôm nay, nút nhanh" },
  { label: "🛡️ Manager & Phân quyền", value: "managers", description: "Cấp/thu hồi, 12 quyền chi tiết, phạm vi & trần toàn cục" },
  { label: "🌐 Server & Nhóm", value: "servers", description: "Danh sách Discord/Telegram, quota & chặn nhóm" },
  { label: "⚙️ Chính sách toàn cục", value: "policy", description: "Mặc định Vision/File/Ngữ cảnh chung, dọn job kẹt" },
  { label: "📜 Nhật ký Audit & Lỗi", value: "audit", description: "Lịch sử thao tác & thống kê lỗi metadata (không nội dung chat)" },
  { label: "📢 Thông báo (Broadcast)", value: "broadcast", description: "Gửi thông báo có xem trước + xác nhận" },
  { label: "✈️ Telegram Bridge", value: "telegram", description: "Trạng thái webhook, nhóm & manager Telegram" },
] as const;

type PanelTab = (typeof OWNER_TABS)[number]["value"];

function tabSelectRow(currentTab: PanelTab, prefix: "panel" | "admin-panel", allowedTabs?: Set<PanelTab>) {
  const options = OWNER_TABS
    .filter(t => !allowedTabs || allowedTabs.has(t.value))
    .map(t => ({
      label: t.label,
      value: t.value,
      description: t.description,
      default: t.value === currentTab,
    }));
  return row({
    type: 3,
    custom_id: `${prefix}:tab`,
    placeholder: "Chọn mục điều khiển...",
    options,
  });
}

function formatScopesShort(scopes: "*" | string[]): string {
  return scopes === "*" ? "Toàn hệ thống" : `${scopes.length} nhóm`;
}

function validScopeId(value: string): boolean {
  return /^\d{1,20}$/.test(value) || /^tg:-?\d{1,20}$/.test(value);
}

function validManagerId(value: string): boolean {
  return /^\d{1,20}$/.test(value) || /^tg:\d{1,20}$/.test(value);
}

async function createPanelAction(
  db: D1Database,
  actorId: string,
  action: string,
  targetId: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const nonce = pendingNonce();
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM bot_panel_actions WHERE expires_at <= ?").bind(now),
    db.prepare(
      "INSERT INTO bot_panel_actions(nonce, actor_id, action, target_id, payload, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(nonce, actorId, action, targetId, JSON.stringify(payload), now + CONFIRMATION_TTL_MS),
  ]);
  return nonce;
}

export async function panelView(env: PanelEnv) {
  const today = vietnamDate();
  const dayAgo = Date.now() - 24 * 60 * 60_000;
  const [managers, globalAi, stats] = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare("SELECT user_id FROM bot_managers ORDER BY created_at DESC, user_id LIMIT 25"),
    env.LLM_USAGE_DB.prepare("SELECT ai_enabled FROM bot_ai_settings WHERE scope_id = 'global'"),
    env.LLM_USAGE_DB.prepare(
      `SELECT COUNT(*) AS jobs_24h,
        SUM(CASE WHEN outcome IN ('answer_unavailable','delivery_exhausted','stream_interrupted','memory_unavailable') THEN 1 ELSE 0 END) AS errors_24h,
        (SELECT COALESCE(SUM(request_count), 0) FROM daily_ai_requests WHERE day = ?) AS quota_today
       FROM ai_jobs WHERE created_at >= ?`,
    ).bind(today, dayAgo),
  ]);
  const managerRows = (managers.results as Array<{ user_id: string }>);
  const globalRow = (globalAi.results as Array<{ ai_enabled: number }>)[0];
  const statRow = (stats.results as Array<{ jobs_24h?: number; errors_24h?: number; quota_today?: number }>)[0];
  const tgConfigured = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET);

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "Bot Control Panel · Chủ bot",
      color: 0x8b5cf6,
      description: "Chỉ chủ bot được dùng panel này trong DM. Mọi thay đổi quyền/chính sách đều cần xác nhận và được ghi audit.",
      fields: [
        {
          name: "Người quản lí (tối đa 25 gần nhất)",
          value: managerRows.filter(x => /^\d{1,20}$/.test(x.user_id)).map(x => `• ${x.user_id}`).join("\n") || "Chưa cấp quyền cho ai.",
        },
        {
          name: "Quota",
          value: `${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")} request AI/ngày/nhóm · reset 00:00 Việt Nam. Hôm nay: ${statRow?.quota_today ?? 0} lượt nhóm (${statRow?.jobs_24h ?? 0} job 24h · ${statRow?.errors_24h ?? 0} lỗi). Chủ bot/người quản lí không bị tính lượt.`,
        },
        {
          name: "DM & bảo mật",
          value: "DM: chủ bot và người quản lí. User thường bị từ chối. Không hiển thị API key. Đã bỏ bộ phân loại nội dung AI; vẫn che khóa bí mật.",
        },
        {
          name: "AI & module",
          value: `AI toàn bot: ${globalRow?.ai_enabled === 0 ? "ĐANG TẠM DỪNG" : "Đang bật"} · Chat: ${env.LLM_MODEL ? "đã chọn model" : "chưa chọn model"} · Telegram: ${tgConfigured ? "sẵn sàng" : "ngủ đông"} · Delta Force: chờ API.`,
        },
      ],
    }],
    components: [
      row(button("Làm mới / Danh sách", "panel:refresh", 1), button("Cấp quản lí", "panel:grant", 3), button("Thu hồi quyền", "panel:revoke", 4)),
      row(button("Điều khiển AI", "ai-control:open", 2), button("Dashboard server", "dashboard:open", 2)),
      tabSelectRow("overview", "panel"),
    ],
  };
}

async function renderManagersTab(env: PanelEnv) {
  const [mgrRes, ceiling] = await Promise.all([
    env.LLM_USAGE_DB.prepare(
      `SELECT m.user_id, p.preset, p.capabilities, p.allowed_scopes, m.created_at
       FROM bot_managers m
       LEFT JOIN bot_manager_profiles p ON p.user_id = m.user_id
       ORDER BY m.created_at DESC, m.user_id LIMIT 25`,
    ).all<{ user_id: string; preset?: string | null; capabilities?: string | null; allowed_scopes?: string | null; created_at: number }>(),
    getManagerPolicyCeiling(env.LLM_USAGE_DB),
  ]);
  const rows = mgrRes.results;
  const lines = rows.map(r => {
    const preset = (r.preset ?? "moderator") as ManagerPreset;
    const caps = parseCapabilities(r.capabilities, preset);
    const scopes = parseAllowedScopes(r.allowed_scopes);
    const kind = r.user_id.startsWith("tg:") ? "TG" : "DC";
    return `• [${kind}] \`${r.user_id}\` · **${preset}** (${caps.size}/${MANAGER_CAPABILITIES.length} quyền · ${formatScopesShort(scopes)})`;
  });

  const components: Array<Record<string, unknown>> = [
    row(
      button("Cấp Manager mới", "panel:grant", 3),
      button("Thu hồi Manager", "panel:revoke", 4),
      button(`Trần quyền toàn cục (${ceiling.size}/12)`, "panel:ceiling", 2),
    ),
  ];
  if (rows.length) {
    components.push(row({
      type: 3,
      custom_id: "panel:mgr_select",
      placeholder: "Chọn Manager để chỉnh 12 quyền chi tiết & phạm vi...",
      options: rows.slice(0, 25).map(r => {
        const preset = (r.preset ?? "moderator") as ManagerPreset;
        const caps = parseCapabilities(r.capabilities, preset);
        return {
          label: r.user_id.slice(0, 100),
          value: r.user_id,
          description: `${preset} · ${caps.size}/12 quyền · ${formatScopesShort(parseAllowedScopes(r.allowed_scopes))}`,
        };
      }),
    }));
  }
  components.push(tabSelectRow("managers", "panel"));

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "🛡️ Quản lý Manager & Phân quyền chi tiết",
      color: 0x8b5cf6,
      description: "Chủ bot chọn từng Manager để bật/tắt 12 quyền nguyên tử, đổi Preset hoặc giới hạn Server/Nhóm được phép thao tác.",
      fields: [
        { name: `Danh sách Manager (${rows.length})`, value: lines.join("\n").slice(0, 1024) || "Chưa có Manager nào." },
        { name: "Trần quyền toàn cục (Policy Ceiling)", value: `${ceiling.size}/${MANAGER_CAPABILITIES.length} quyền đang mở cho Manager. Khóa 1 quyền ở trần sẽ chặn toàn bộ Manager dùng quyền đó ngay lập tức.` },
      ],
    }],
    components,
  };
}

async function renderManagerDetail(env: PanelEnv, targetId: string) {
  const [profile, ceiling] = await Promise.all([
    getManagerProfile(env.LLM_USAGE_DB, targetId),
    getManagerPolicyCeiling(env.LLM_USAGE_DB),
  ]);
  if (!profile) return null;
  const activeList = MANAGER_CAPABILITIES.map(c => {
    const has = profile.capabilities.has(c);
    const blockedByCeiling = has && !ceiling.has(c);
    const icon = blockedByCeiling ? "🔒" : has ? "✅" : "❌";
    return `${icon} \`${c}\` — ${CAPABILITY_LABELS[c]}${blockedByCeiling ? " *(bị khóa ở trần)*" : ""}`;
  }).join("\n");

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: `🛡️ Phân quyền Manager: ${profile.userId}`,
      color: 0x8b5cf6,
      description: `Preset: **${profile.preset}** · Phạm vi: **${profile.allowedScopes === "*" ? "Toàn hệ thống (*)" : profile.allowedScopes.join(", ")}**`,
      fields: [
        { name: `Chi tiết 12 quyền (${profile.capabilities.size}/12)`, value: activeList.slice(0, 1024) },
      ],
    }],
    components: [
      row(
        button("Preset: Observer", `panel:mgr_preset:${profile.userId}:observer`, 2),
        button("Preset: Operator", `panel:mgr_preset:${profile.userId}:operator`, 2),
        button("Preset: Moderator", `panel:mgr_preset:${profile.userId}:moderator`, 1),
        button("Đặt phạm vi Server", `panel:mgr_scope:${profile.userId}`, 2),
        button("Thu hồi", `panel:mgr_revoke:${profile.userId}`, 4),
      ),
      row({
        type: 3,
        custom_id: `panel:mgr_caps:${profile.userId}`,
        placeholder: "Tích chọn các quyền được phép dùng (0–12 quyền)...",
        min_values: 0,
        max_values: MANAGER_CAPABILITIES.length,
        options: MANAGER_CAPABILITIES.map(c => ({
          label: c,
          value: c,
          description: CAPABILITY_LABELS[c].slice(0, 100),
          default: profile.capabilities.has(c),
        })),
      }),
      tabSelectRow("managers", "panel"),
    ],
  };
}

async function renderCeilingView(env: PanelEnv) {
  const ceiling = await getManagerPolicyCeiling(env.LLM_USAGE_DB);
  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "🔐 Khóa trần quyền Manager toàn cục (Policy Ceiling)",
      color: 0xef4444,
      description: "Chọn các quyền ĐƯỢC PHÉP mở cho đội ngũ Manager. Quyền nào bỏ tích sẽ bị chặn ngay lập tức với TẤT CẢ Manager (không ảnh hưởng Chủ bot).",
      fields: [{
        name: `Đang mở (${ceiling.size}/${MANAGER_CAPABILITIES.length})`,
        value: MANAGER_CAPABILITIES.map(c => `${ceiling.has(c) ? "✅" : "🔒"} \`${c}\``).join(" · "),
      }],
    }],
    components: [
      row({
        type: 3,
        custom_id: "panel:ceiling_set",
        placeholder: "Chọn các quyền được mở trong trần toàn cục...",
        min_values: 0,
        max_values: MANAGER_CAPABILITIES.length,
        options: MANAGER_CAPABILITIES.map(c => ({
          label: c,
          value: c,
          description: CAPABILITY_LABELS[c].slice(0, 100),
          default: ceiling.has(c),
        })),
      }),
      tabSelectRow("managers", "panel"),
    ],
  };
}

async function renderServersTab(
  env: PanelEnv,
  options: { filter?: "all" | "discord" | "telegram" | "paused"; page?: number; allowedScopes?: "*" | string[]; prefix?: "panel" | "admin-panel"; allowedTabs?: Set<PanelTab> } = {},
) {
  const filter = options.filter ?? "all";
  const page = Math.max(0, options.page ?? 0);
  const prefix = options.prefix ?? "panel";
  const cutoff = Date.now() - 48 * 60 * 60_000;
  const today = vietnamDate();

  const [jobScopes, cfgScopes] = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare(
      `SELECT DISTINCT guild_id AS scope_id FROM ai_jobs WHERE created_at >= ? AND guild_id NOT LIKE 'dm:%' AND guild_id NOT LIKE 'tg:dm:%'`,
    ).bind(cutoff),
    env.LLM_USAGE_DB.prepare("SELECT scope_id, ai_enabled, memory_enabled, shared_context_mode, vision_enabled, code_file_enabled, daily_quota_override, blocked FROM bot_ai_settings WHERE scope_id != 'global'"),
  ]);

  const cfgMap = new Map(
    (cfgScopes.results as Array<{
      scope_id: string;
      ai_enabled: number;
      memory_enabled: number;
      shared_context_mode?: string;
      vision_enabled?: number;
      code_file_enabled?: number;
      daily_quota_override?: number | null;
      blocked?: number;
    }>).map(r => [r.scope_id, r]),
  );

  const allSet = new Set<string>();
  for (const r of jobScopes.results as Array<{ scope_id: string }>) {
    if (validScopeId(r.scope_id)) allSet.add(r.scope_id);
  }
  for (const key of cfgMap.keys()) {
    if (validScopeId(key)) allSet.add(key);
  }

  let list = [...allSet].sort();
  if (options.allowedScopes && options.allowedScopes !== "*") {
    list = list.filter(s => scopeAllowed(options.allowedScopes!, s));
  }
  if (filter === "discord") list = list.filter(s => !s.startsWith("tg:"));
  else if (filter === "telegram") list = list.filter(s => s.startsWith("tg:"));
  else if (filter === "paused") {
    list = list.filter(s => {
      const c = cfgMap.get(s);
      return c && (c.ai_enabled !== 1 || c.blocked === 1);
    });
  }

  const pageSize = 5;
  const slice = list.slice(page * pageSize, page * pageSize + pageSize);
  const hasNext = (page + 1) * pageSize < list.length;

  const lines: string[] = [];
  if (slice.length) {
    const ph = slice.map(() => "?").join(", ");
    const quotaRows = await env.LLM_USAGE_DB.prepare(
      `SELECT guild_id, request_count FROM daily_ai_requests WHERE guild_id IN (${ph}) AND day = ?`,
    ).bind(...slice, today).all<{ guild_id: string; request_count: number }>();
    const qMap = new Map(quotaRows.results.map(r => [r.guild_id, r.request_count]));
    for (const s of slice) {
      const c = cfgMap.get(s);
      const used = qMap.get(s) ?? 0;
      const limit = c?.daily_quota_override ?? DAILY_REQUEST_LIMIT;
      const status = c?.blocked === 1 ? "🚫 Chặn" : c?.ai_enabled === 0 ? "⏸️ Tạm dừng" : "✅ Bật";
      const kind = s.startsWith("tg:") ? "TG" : "DC";
      lines.push(`• [${kind}] \`${s}\` · ${status} · Quota ${used}/${limit} · Mem:${c?.memory_enabled ? "On" : "Off"} · Shared:${c?.shared_context_mode === "reply_and_thread" ? "On" : "Off"}`);
    }
  }

  const components: Array<Record<string, unknown>> = [
    row(
      button("Tất cả", `${prefix}:srv_filter:all:0`, filter === "all" ? 1 : 2),
      button("Discord", `${prefix}:srv_filter:discord:0`, filter === "discord" ? 1 : 2),
      button("Telegram", `${prefix}:srv_filter:telegram:0`, filter === "telegram" ? 1 : 2),
      button("Đang dừng/chặn", `${prefix}:srv_filter:paused:0`, filter === "paused" ? 1 : 2),
    ),
  ];
  if (page > 0 || hasNext) {
    components.push(row(
      button("◀ Trước", `${prefix}:srv_filter:${filter}:${Math.max(0, page - 1)}`, 2, page === 0),
      button("Sau ▶", `${prefix}:srv_filter:${filter}:${page + 1}`, 2, !hasNext),
    ));
  }
  if (slice.length) {
    components.push(row({
      type: 3,
      custom_id: `${prefix}:srv_select`,
      placeholder: "Chọn Server/Nhóm để xem chi tiết & cấu hình nhanh...",
      options: slice.map(s => ({
        label: s,
        value: s,
        description: s.startsWith("tg:") ? "Nhóm Telegram" : "Server Discord",
      })),
    }));
  }
  components.push(tabSelectRow("servers", prefix, options.allowedTabs));

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: `🌐 Danh sách Server & Nhóm · Trang ${page + 1} (${list.length} nhóm)`,
      color: 0x8b5cf6,
      description: lines.join("\n") || "Chưa có server/nhóm nào khớp bộ lọc.",
    }],
    components,
  };
}

async function renderServerDetail(
  env: PanelEnv,
  scopeId: string,
  opts: { isOwnerActor: boolean; canAi: boolean; canQuota: boolean; prefix: "panel" | "admin-panel"; allowedTabs?: Set<PanelTab> },
) {
  const today = vietnamDate();
  const cutoff = Date.now() - 48 * 60 * 60_000;
  const [cfgRes, quotaRes, statsRes] = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare("SELECT * FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId),
    env.LLM_USAGE_DB.prepare("SELECT request_count FROM daily_ai_requests WHERE guild_id = ? AND day = ?").bind(scopeId, today),
    env.LLM_USAGE_DB.prepare(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN outcome IN ('answer_unavailable','delivery_exhausted','stream_interrupted') THEN 1 ELSE 0 END) AS failed
       FROM ai_jobs WHERE guild_id = ? AND created_at >= ?`,
    ).bind(scopeId, cutoff),
  ]);
  const cfg = (cfgRes.results[0] as Record<string, unknown> | undefined);
  const used = (quotaRes.results[0] as { request_count?: number } | undefined)?.request_count ?? 0;
  const st = (statsRes.results[0] as { total?: number; completed?: number; failed?: number } | undefined);
  const aiOn = !cfg || cfg.ai_enabled !== 0;
  const blocked = cfg?.blocked === 1;
  const limit = typeof cfg?.daily_quota_override === "number" ? cfg.daily_quota_override : DAILY_REQUEST_LIMIT;

  const actions = [
    button(aiOn ? "Tạm dừng AI nhóm" : "Bật lại AI nhóm", `${opts.prefix}:srv_toggle_ai:${scopeId}`, aiOn ? 4 : 3, !opts.canAi),
    button("Đặt giới hạn quota", `${opts.prefix}:srv_quota:${scopeId}`, 2, !opts.canQuota),
  ];
  if (opts.isOwnerActor) {
    actions.push(button(blocked ? "Bỏ chặn nhóm" : "Chặn nhóm (Owner)", `${opts.prefix}:srv_block:${scopeId}`, blocked ? 3 : 4));
  }

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: `🌐 Chi tiết nhóm: ${scopeId}`,
      color: blocked ? 0xef4444 : 0x8b5cf6,
      fields: [
        { name: "Trạng thái", value: blocked ? "🚫 ĐÃ CHẶN" : aiOn ? "✅ AI Bật" : "⏸️ AI Tạm dừng", inline: true },
        { name: "Quota hôm nay", value: `${used}/${limit.toLocaleString("vi-VN")} (trần ${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")})`, inline: true },
        { name: "Thống kê 48h", value: `${st?.total ?? 0} nhận · ${st?.completed ?? 0} đóng · ${st?.failed ?? 0} lỗi`, inline: true },
        {
          name: "Tính năng",
          value: `Memory: ${cfg?.memory_enabled === 1 ? "Bật" : "Tắt"} · Shared Context: ${cfg?.shared_context_mode === "reply_and_thread" ? "Bật (Reply & Thread)" : "Tắt"} · Vision: ${cfg?.vision_enabled === 0 ? "Tắt" : "Bật"} · File Code: ${cfg?.code_file_enabled === 0 ? "Tắt" : "Bật"}`,
        },
      ],
    }],
    components: [
      row(...actions),
      tabSelectRow("servers", opts.prefix, opts.allowedTabs),
    ],
  };
}

async function renderPolicyTab(env: PanelEnv) {
  const [defaults, ceiling, stuck] = await Promise.all([
    getGlobalDefaults(env.LLM_USAGE_DB),
    getManagerPolicyCeiling(env.LLM_USAGE_DB),
    env.LLM_USAGE_DB.prepare(
      "SELECT COUNT(*) AS count FROM ai_jobs WHERE status IN ('generating','delivering') AND lease_until > 0 AND lease_until < ?",
    ).bind(Date.now()).first<{ count: number }>(),
  ]);
  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "⚙️ Chính sách & Mặc định toàn cục (Owner)",
      color: 0x8b5cf6,
      description: "Áp dụng mặc định cho các server mới chưa cấu hình riêng và kiểm soát trần quyền Manager.",
      fields: [
        { name: "Mặc định Shared Context", value: defaults.sharedContextMode === "reply_and_thread" ? "Bật (Reply & Thread)" : "Tắt (chỉ cá nhân)", inline: true },
        { name: "Mặc định Vision (ảnh)", value: defaults.visionEnabled ? "Bật" : "Tắt", inline: true },
        { name: "Mặc định Code-as-File", value: defaults.codeFileEnabled ? "Bật" : "Tắt", inline: true },
        { name: "Trần quyền Manager", value: `${ceiling.size}/${MANAGER_CAPABILITIES.length} quyền đang mở`, inline: true },
        { name: "Job kẹt quá lease", value: `${stuck?.count ?? 0} job`, inline: true },
      ],
    }],
    components: [
      row(
        button("Đổi mặc định Shared Context", "panel:pol_toggle:default_shared_context_mode", 2),
        button("Đổi mặc định Vision", "panel:pol_toggle:default_vision_enabled", 2),
        button("Đổi mặc định File Code", "panel:pol_toggle:default_code_file_enabled", 2),
      ),
      row(
        button("Khóa trần Manager", "panel:ceiling", 2),
        button("Dọn job kẹt quá lease", "panel:cleanup_stuck", 4),
      ),
      tabSelectRow("policy", "panel"),
    ],
  };
}

async function renderAuditTab(
  env: PanelEnv,
  options: { page?: number; prefix?: "panel" | "admin-panel"; allowedTabs?: Set<PanelTab>; includeOwnerAudit?: boolean } = {},
) {
  const page = Math.max(0, options.page ?? 0);
  const prefix = options.prefix ?? "panel";
  const pageSize = 10;
  const dayAgo = Date.now() - 24 * 60 * 60_000;

  const [auditRes, errRes] = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare(
      `SELECT actor_id, action, target_id, detail, created_at FROM (
         SELECT actor_id, action, target_id, '' AS detail, created_at FROM bot_admin_audit
         UNION ALL
         SELECT actor_id, action, target_id, detail, created_at FROM bot_panel_audit
         UNION ALL
         SELECT actor_id, 'settings_v' || version AS action, scope_id AS target_id, '' AS detail, created_at FROM bot_settings_audit
         UNION ALL
         SELECT actor_id, action, guild_id AS target_id, status AS detail, created_at FROM bot_guild_audit
       ) ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    ).bind(pageSize + 1, page * pageSize),
    env.LLM_USAGE_DB.prepare(
      `SELECT outcome, COUNT(*) AS n FROM ai_jobs WHERE created_at >= ? AND outcome IS NOT NULL AND outcome != 'answered' GROUP BY outcome ORDER BY n DESC LIMIT 8`,
    ).bind(dayAgo),
  ]);

  const rows = (auditRes.results as Array<{ actor_id: string; action: string; target_id: string; detail: string; created_at: number }>);
  const hasNext = rows.length > pageSize;
  const visible = rows.slice(0, pageSize).filter(r => options.includeOwnerAudit !== false || !["grant_manager", "revoke_manager", "update_ceiling"].includes(r.action));
  const lines = visible.map(r => {
    const ts = new Date(r.created_at).toISOString().slice(5, 16).replace("T", " ");
    return `• \`${ts}\` · \`${r.actor_id}\` → **${r.action}** (\`${r.target_id}\`)${r.detail ? ` · ${r.detail.slice(0, 40)}` : ""}`;
  });
  const errLines = (errRes.results as Array<{ outcome: string; n: number }>).map(e => `\`${e.outcome}\`: ${e.n}`).join(" · ") || "Không có lỗi 24h qua.";

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: `📜 Nhật ký Audit & Thống kê lỗi · Trang ${page + 1}`,
      color: 0x8b5cf6,
      description: lines.join("\n").slice(0, 3500) || "Chưa có bản ghi audit nào.",
      fields: [
        { name: "Phân loại lỗi/dừng 24h (metadata only)", value: errLines },
      ],
    }],
    components: [
      row(
        button("◀ Trước", `${prefix}:audit:${Math.max(0, page - 1)}`, 2, page === 0),
        button("Sau ▶", `${prefix}:audit:${page + 1}`, 2, !hasNext),
        button("Làm mới", `${prefix}:audit:${page}`, 1),
      ),
      tabSelectRow("audit", prefix, options.allowedTabs),
    ],
  };
}

function renderBroadcastTab(isOwnerActor: boolean, prefix: "panel" | "admin-panel", allowedTabs?: Set<PanelTab>) {
  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "📢 Thông báo hệ thống (Broadcast)",
      color: 0x8b5cf6,
      description: isOwnerActor
        ? "Gửi thông báo bảo trì/cập nhật tới **1 server/nhóm cụ thể** hoặc **TẤT CẢ (`all`)**. Luôn có bước Xem trước + Xác nhận 120 giây, không ping `@everyone/@here`."
        : "Bạn có quyền gửi thông báo tới **1 server/nhóm cụ thể** nằm trong phạm vi được chủ bot cấp (không được gửi `all`). Luôn cần Xem trước + Xác nhận 120 giây.",
    }],
    components: [
      row(button("Soạn thông báo (Mở form)", `${prefix}:broadcast_open`, 1)),
      tabSelectRow("broadcast", prefix, allowedTabs),
    ],
  };
}

async function renderTelegramTab(env: PanelEnv) {
  const cutoff = Date.now() - 48 * 60 * 60_000;
  const [tgMgrs, tgGroups] = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare(
      `SELECT m.user_id, p.preset FROM bot_managers m
       LEFT JOIN bot_manager_profiles p ON p.user_id = m.user_id
       WHERE m.user_id LIKE 'tg:%' ORDER BY m.created_at DESC LIMIT 20`,
    ),
    env.LLM_USAGE_DB.prepare("SELECT DISTINCT guild_id FROM ai_jobs WHERE created_at >= ? AND guild_id LIKE 'tg:-%' LIMIT 20").bind(cutoff),
  ]);
  const configured = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET);
  const mgrList = (tgMgrs.results as Array<{ user_id: string; preset?: string }>).map(m => `• \`${m.user_id}\` (${m.preset ?? "moderator"})`).join("\n") || "Chưa có Manager Telegram.";
  const grpList = (tgGroups.results as Array<{ guild_id: string }>).map(g => `• \`${g.guild_id}\``).join("\n") || "Chưa có nhóm Telegram hoạt động trong 48h.";

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "✈️ Telegram Bridge · Quản lý song song",
      color: 0x0ea5e9,
      fields: [
        { name: "Trạng thái Webhook", value: configured ? "✅ Đã cấu hình (`POST /telegram/webhook`)" : "💤 Ngủ đông (chưa đặt `TELEGRAM_BOT_TOKEN` / `TELEGRAM_WEBHOOK_SECRET`)" },
        { name: "Manager Telegram", value: mgrList },
        { name: "Nhóm Telegram hoạt động (48h)", value: grpList },
      ],
    }],
    components: [
      row(
        button("Cấp Manager Telegram", "panel:tg_grant", 3),
        button("Thu hồi Manager Telegram", "panel:tg_revoke", 4),
      ),
      tabSelectRow("telegram", "panel"),
    ],
  };
}

export async function adminPanelView(env: PanelEnv, actorId: string) {
  if (isOwner(env, actorId)) return panelView(env);
  const res = await effectiveManagerCapabilities(env.LLM_USAGE_DB, actorId);
  if (!res) return null;
  const { profile, effective } = res;
  const allowedTabs = new Set<PanelTab>(["overview"]);
  if (effective.has("view_servers") || effective.has("manage_guild_ai") || effective.has("manage_quota_policy")) allowedTabs.add("servers");
  if (effective.has("view_audit_logs")) allowedTabs.add("audit");
  if (effective.has("send_announcement")) allowedTabs.add("broadcast");

  const actionButtons: Array<Record<string, unknown>> = [
    button("Làm mới", "admin-panel:refresh", 1),
  ];
  if (effective.has("emergency_pause_global")) {
    actionButtons.push(button("Tạm dừng AI khẩn cấp", "ai-control:open", 4));
  }
  if (effective.has("clean_bot_messages")) {
    actionButtons.push(button("Dọn tin của bot", "admin-panel:clean_open", 2));
  }

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "Bot Control Panel · Người quản lí",
      color: 0x6366f1,
      description: `Preset: **${profile.preset}** · Phạm vi: **${formatScopesShort(profile.allowedScopes)}** · Quyền hiệu lực: **${effective.size}/${MANAGER_CAPABILITIES.length}**`,
      fields: [
        {
          name: "Tính năng được Chủ bot mở cho bạn",
          value: [...effective].map(c => `✅ \`${c}\``).join(" · ") || "Chỉ quyền cơ bản (DM, miễn quota, /status).",
        },
      ],
    }],
    components: [
      row(...actionButtons),
      tabSelectRow("overview", "admin-panel", allowedTabs),
    ],
  };
}

interface PanelInteraction {
  type: number;
  guild_id?: string;
  user?: { id?: string };
  member?: { user?: { id?: string } };
  data?: {
    name?: string;
    custom_id?: string;
    values?: string[];
    components?: Array<{ components?: Array<{ custom_id?: string; value?: string }> }>;
  };
}

function modalField(interaction: PanelInteraction, customId: string): string {
  return interaction.data?.components?.flatMap(x => x.components ?? []).find(x => x.custom_id === customId)?.value?.trim() ?? "";
}

async function executePanelAction(
  env: PanelEnv,
  actor: string,
  nonce: string,
  isOwnerActor: boolean,
  fetcher: typeof fetch,
): Promise<Response> {
  const now = Date.now();
  const pending = await env.LLM_USAGE_DB.prepare(
    "SELECT action, target_id, payload FROM bot_panel_actions WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?",
  ).bind(nonce, actor, now).first<{ action: string; target_id: string; payload: string }>();
  if (!pending) return notice("Xác nhận đã hết hạn, đã dùng hoặc không dành cho bạn.");

  let data: Record<string, unknown>;
  try { data = JSON.parse(pending.payload) as Record<string, unknown>; } catch { return notice("Dữ liệu xác nhận không hợp lệ."); }

  const claim = await env.LLM_USAGE_DB.prepare(
    "UPDATE bot_panel_actions SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?",
  ).bind(now, nonce, actor, now).run();
  if (claim.meta.changes !== 1) return notice("Xác nhận đã hết hạn hoặc đã dùng.");

  const audit = (action: string, target: string, detail = "") => env.LLM_USAGE_DB.prepare(
    "INSERT INTO bot_panel_audit(actor_id, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(actor, action, target, detail.slice(0, 120), now).run();

  if (pending.action === "update_manager_perms") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được sửa quyền Manager.");
    const existing = await getManagerProfile(env.LLM_USAGE_DB, pending.target_id);
    if (!existing) return notice(`Manager \`${pending.target_id}\` đã bị thu hồi trước đó.`);
    const caps = sanitizeCapabilities(data.capabilities);
    const preset = inferPreset(new Set(caps));
    const scopes = data.allowedScopes !== undefined
      ? sanitizeAllowedScopes(data.allowedScopes)
      : existing.allowedScopes;
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_manager_profiles(user_id, preset, capabilities, allowed_scopes, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         preset = excluded.preset,
         capabilities = excluded.capabilities,
         allowed_scopes = excluded.allowed_scopes,
         updated_at = excluded.updated_at`,
    ).bind(pending.target_id, preset, JSON.stringify(caps), serializeAllowedScopes(scopes), now).run();
    await audit("update_manager_perms", pending.target_id, `${preset}:${caps.length}`);
    const detail = await renderManagerDetail(env, pending.target_id);
    return response({ ...(detail ?? await renderManagersTab(env)), content: `Đã cập nhật phân quyền cho \`${pending.target_id}\` (**${preset}**, ${caps.length}/12 quyền).`, flags: 64 });
  }

  if (pending.action === "update_ceiling") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được sửa trần quyền Manager.");
    const caps = sanitizeCapabilities(data.capabilities);
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_global_policy(key, value, updated_by, updated_at) VALUES ('manager_policy_ceiling', ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).bind(JSON.stringify(caps), actor, now).run();
    await audit("update_ceiling", "global", `${caps.length}/12`);
    return response({ ...await renderCeilingView(env), content: `Đã cập nhật trần quyền toàn cục cho Manager (${caps.length}/12 quyền mở).`, flags: 64 });
  }

  if (pending.action === "update_global_default") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được sửa chính sách mặc định toàn cục.");
    const key = String(data.key ?? "");
    const value = String(data.value ?? "");
    if (!["default_shared_context_mode", "default_vision_enabled", "default_code_file_enabled"].includes(key)) {
      return notice("Khóa chính sách không hợp lệ.");
    }
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_global_policy(key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).bind(key, value, actor, now).run();
    await audit("update_global_default", key, value);
    return response({ ...await renderPolicyTab(env), content: `Đã cập nhật \`${key}\` = \`${value}\`.`, flags: 64 });
  }

  if (pending.action === "cleanup_stuck") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được dọn job kẹt.");
    const res = await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare(
        "UPDATE ai_jobs SET status = 'completed', outcome = 'delivery_exhausted', content = NULL, lease_until = 0, finished_at = ? WHERE status IN ('generating','delivering') AND lease_until > 0 AND lease_until < ?",
      ).bind(now, now),
      env.LLM_USAGE_DB.prepare("DELETE FROM ai_conversation_locks WHERE lease_until < ?").bind(now),
    ]);
    await audit("cleanup_stuck", "global", `jobs=${res[0].meta.changes}`);
    return response({ ...await renderPolicyTab(env), content: `Đã dọn ${res[0].meta.changes} job kẹt quá lease và giải phóng lock hết hạn.`, flags: 64 });
  }

  if (pending.action === "srv_toggle_ai") {
    if (!isOwnerActor && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_guild_ai", pending.target_id)) {
      return notice("Bạn không có quyền bật/tắt AI cho nhóm này.");
    }
    const nextAi = data.ai_enabled === 0 ? 0 : 1;
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET ai_enabled = ?, version = version + 1 WHERE scope_id = ?").bind(nextAi, pending.target_id),
    ]);
    await audit("srv_toggle_ai", pending.target_id, nextAi ? "on" : "off");
    return notice(`Đã ${nextAi ? "BẬT" : "TẠM DỪNG"} AI cho nhóm \`${pending.target_id}\`.`);
  }

  if (pending.action === "srv_quota") {
    if (!isOwnerActor && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_quota_policy", pending.target_id)) {
      return notice("Bạn không có quyền chỉnh quota cho nhóm này.");
    }
    const quota = Number(data.quota);
    if (!Number.isInteger(quota) || quota < 1 || quota > DAILY_REQUEST_LIMIT) {
      return notice(`Quota phải từ 1 đến ${DAILY_REQUEST_LIMIT}.`);
    }
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET daily_quota_override = ?, version = version + 1 WHERE scope_id = ?").bind(quota, pending.target_id),
    ]);
    await audit("srv_quota", pending.target_id, String(quota));
    return notice(`Đã đặt quota ngày cho nhóm \`${pending.target_id}\` thành **${quota.toLocaleString("vi-VN")}** request/ngày.`);
  }

  if (pending.action === "srv_block") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được chặn/bỏ chặn nhóm.");
    const nextBlocked = data.blocked === 1 ? 1 : 0;
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET blocked = ?, version = version + 1 WHERE scope_id = ?").bind(nextBlocked, pending.target_id),
    ]);
    await audit(nextBlocked ? "block_guild" : "unblock_guild", pending.target_id);
    return notice(`Đã ${nextBlocked ? "CHẶN" : "BỎ CHẶN"} nhóm \`${pending.target_id}\`.`);
  }

  if (pending.action === "tg_grant" || pending.action === "tg_revoke") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được cấp/thu hồi Manager Telegram.");
    if (pending.action === "tg_grant") {
      await env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_managers(user_id, granted_by, created_at) VALUES (?, ?, ?)").bind(pending.target_id, actor, now).run();
    } else {
      await env.LLM_USAGE_DB.prepare("DELETE FROM bot_managers WHERE user_id = ?").bind(pending.target_id).run();
    }
    await audit(pending.action, pending.target_id);
    return response({ ...await renderTelegramTab(env), content: `Đã ${pending.action === "tg_grant" ? "cấp" : "thu hồi"} quyền Manager Telegram cho \`${pending.target_id}\`.`, flags: 64 });
  }

  if (pending.action === "broadcast") {
    const target = String(data.target ?? "");
    const title = String(data.title ?? "Thông báo từ Yuuka").slice(0, 200);
    const body = String(data.body ?? "").slice(0, 2000);
    if (!body) return notice("Nội dung thông báo trống.");
    let targets: string[] = [];
    if (target === "all") {
      if (!isOwnerActor) return notice("Chỉ chủ bot được gửi thông báo tới tất cả nhóm.");
      const cutoff = now - 48 * 60 * 60_000;
      const rows = await env.LLM_USAGE_DB.prepare(
        "SELECT DISTINCT guild_id FROM ai_jobs WHERE created_at >= ? AND guild_id NOT LIKE 'dm:%' AND guild_id NOT LIKE 'tg:dm:%' LIMIT 30",
      ).bind(cutoff).all<{ guild_id: string }>();
      targets = rows.results.map(r => r.guild_id).filter(validScopeId);
    } else {
      if (!validScopeId(target)) return notice("Đích thông báo không hợp lệ.");
      if (!isOwnerActor && !await hasCapability(env, env.LLM_USAGE_DB, actor, "send_announcement", target)) {
        return notice("Bạn không có quyền gửi thông báo tới nhóm này.");
      }
      targets = [target];
    }
    let sent = 0, failed = 0;
    for (const dest of targets) {
      if (dest.startsWith("tg:")) {
        try {
          await sendTelegramChunk(dest.slice(3), `📢 ${title}\n\n${body}`, env.TELEGRAM_BOT_TOKEN, fetcher, { seq: 0 });
          sent += 1;
        } catch { failed += 1; }
      } else {
        const r = await sendGuildAnnouncement(dest, title, body, env.DISCORD_BOT_TOKEN, fetcher);
        if (r.sent) sent += 1;
        else failed += 1;
      }
    }
    await audit("broadcast", target, `sent=${sent},failed=${failed}`);
    return notice(`Đã gửi thông báo tới **${sent}/${targets.length}** đích (lỗi: ${failed}). Không có mention tự động.`);
  }

  if (pending.action === "clean_bot") {
    const channelId = String(data.channelId ?? "");
    const amount = Number(data.amount ?? 10);
    if (!/^\d{1,20}$/.test(channelId)) return notice("Channel ID không hợp lệ.");
    if (!isOwnerActor && !await hasCapability(env, env.LLM_USAGE_DB, actor, "clean_bot_messages")) {
      return notice("Bạn không có quyền dọn tin nhắn của bot.");
    }
    const result = await cleanBotMessages(channelId, amount, env.DISCORD_BOT_TOKEN, fetcher);
    await audit("clean_bot_messages", channelId, `deleted=${result.deleted}`);
    return notice(`Đã xóa **${result.deleted}** tin nhắn của bot trong kênh \`${channelId}\` (quét ${result.scanned} tin gần nhất).`);
  }

  return notice("Thao tác không được hỗ trợ.");
}

export async function handlePanelInteraction(
  interaction: PanelInteraction,
  env: PanelEnv,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const actor = interaction.user?.id ?? "";
  const isDM = interaction.guild_id === undefined || interaction.guild_id === null;
  const customId = interaction.data?.custom_id ?? "";
  const isAdminPanel = interaction.data?.name === "admin-panel" || customId.startsWith("admin-panel:");

  if (!isDM || interaction.member || !/^\d{1,20}$/.test(actor)) {
    return notice("Control panel chỉ dành cho chủ bot, trong DM. Người quản lí không được cấp/thu hồi quyền.");
  }

  const owner = isOwner(env, actor);
  if (!isAdminPanel && !owner) {
    return notice("Control panel chỉ dành cho chủ bot, trong DM. Người quản lí không được cấp/thu hồi quyền.");
  }

  let managerInfo: { profile: Awaited<ReturnType<typeof getManagerProfile>> & {}; effective: Set<ManagerCapability> } | null = null;
  let allowedTabs: Set<PanelTab> | undefined;
  if (!owner) {
    const res = await effectiveManagerCapabilities(env.LLM_USAGE_DB, actor);
    if (!res) return notice("Panel quản lí chỉ dành cho chủ bot và người quản lí được chủ bot cấp quyền.");
    managerInfo = res;
    allowedTabs = new Set<PanelTab>(["overview"]);
    if (res.effective.has("view_servers") || res.effective.has("manage_guild_ai") || res.effective.has("manage_quota_policy")) allowedTabs.add("servers");
    if (res.effective.has("view_audit_logs")) allowedTabs.add("audit");
    if (res.effective.has("send_announcement")) allowedTabs.add("broadcast");
  }

  const prefix: "panel" | "admin-panel" = isAdminPanel && !owner ? "admin-panel" : "panel";
  const id = customId;

  try {
    // --- Entry points & Refresh ---
    if ((interaction.type === 2 && interaction.data?.name === "panel") || (interaction.type === 3 && id === "panel:refresh")) {
      return response({ ...await panelView(env), flags: 64 });
    }
    if ((interaction.type === 2 && interaction.data?.name === "admin-panel") || (interaction.type === 3 && id === "admin-panel:refresh")) {
      const view = await adminPanelView(env, actor);
      return view ? response({ ...view, flags: 64 }) : notice("Bạn chưa có quyền quản lí.");
    }

    // --- Tab Selector ---
    if (interaction.type === 3 && (id === "panel:tab" || id === "admin-panel:tab")) {
      const tab = interaction.data?.values?.[0] as PanelTab | undefined;
      if (!tab || (allowedTabs && !allowedTabs.has(tab))) return notice("Chủ bot chưa cấp quyền truy cập mục này cho bạn.");
      if (tab === "overview") return response({ ...(owner ? await panelView(env) : await adminPanelView(env, actor)), flags: 64 });
      if (tab === "managers") return owner ? response({ ...await renderManagersTab(env), flags: 64 }) : notice("Chỉ chủ bot được quản lý Manager.");
      if (tab === "servers") {
        return response({
          ...await renderServersTab(env, { prefix, allowedScopes: managerInfo?.profile.allowedScopes, allowedTabs }),
          flags: 64,
        });
      }
      if (tab === "policy") return owner ? response({ ...await renderPolicyTab(env), flags: 64 }) : notice("Chỉ chủ bot được sửa chính sách toàn cục.");
      if (tab === "audit") {
        return response({
          ...await renderAuditTab(env, { prefix, allowedTabs, includeOwnerAudit: owner }),
          flags: 64,
        });
      }
      if (tab === "broadcast") return response({ ...renderBroadcastTab(owner, prefix, allowedTabs), flags: 64 });
      if (tab === "telegram") return owner ? response({ ...await renderTelegramTab(env), flags: 64 }) : notice("Chỉ chủ bot được quản lý Telegram Bridge.");
      return notice("Mục không hợp lệ.");
    }

    // --- Original Grant / Revoke flow (strictly Owner-only, backward-compatible custom_ids) ---
    if (interaction.type === 3 && (id === "panel:grant" || id === "panel:revoke")) {
      return response({
        custom_id: `${id}-modal`,
        title: id === "panel:grant" ? "Cấp quyền người quản lí" : "Thu hồi quyền người quản lí",
        components: [{
          type: 1,
          components: [{
            type: 4,
            custom_id: "target",
            label: "Discord user ID (không phải tên role)",
            style: 1,
            placeholder: "Bật Developer Mode → Copy User ID",
            required: true,
            min_length: 1,
            max_length: 20,
          }],
        }],
      }, 9);
    }
    if (interaction.type === 5 && (id === "panel:grant-modal" || id === "panel:revoke-modal")) {
      const target = modalField(interaction, "target");
      if (!target || !/^\d{1,20}$/.test(target) || isOwner(env, target)) return notice("ID không hợp lệ hoặc là chủ bot. Không thể thay quyền chủ bot từ panel.");
      const action = id === "panel:grant-modal" ? "grant" : "revoke";
      const nonce = pendingNonce(), now = Date.now();
      await env.LLM_USAGE_DB.batch([
        env.LLM_USAGE_DB.prepare("DELETE FROM bot_panel_confirmations WHERE expires_at <= ?").bind(now),
        env.LLM_USAGE_DB.prepare("INSERT INTO bot_panel_confirmations(nonce, actor_id, action, target_id, expires_at) VALUES (?, ?, ?, ?, ?)")
          .bind(nonce, actor, action, target, now + CONFIRMATION_TTL_MS),
      ]);
      return response({
        content: `Xác nhận ${action === "grant" ? "CẤP" : "THU HỒI"} quyền quản lí bot cho user ID ${target}? Quyền này có phạm vi toàn bot, cho phép DM và miễn quota, nhưng không cấp quyền quản trị server.`,
        flags: 64,
        allowed_mentions: mentions,
        components: [row(button("Xác nhận", `panel:confirm:${nonce}`, action === "grant" ? 3 : 4), button("Huỷ", `panel:cancel:${nonce}`))],
      });
    }
    if (interaction.type === 3 && id.startsWith("panel:cancel:")) {
      const match = id.match(/^panel:cancel:([0-9a-f]{32})$/);
      if (!match) return notice("Thao tác huỷ không hợp lệ.");
      await env.LLM_USAGE_DB.prepare("UPDATE bot_panel_confirmations SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL")
        .bind(Date.now(), match[1], actor).run();
      return response({ ...await panelView(env), content: "Đã đóng xác nhận. Mở lại thao tác nếu cần.", flags: 64 });
    }
    if (interaction.type === 3 && id.startsWith("panel:confirm:")) {
      const match = id.match(/^panel:confirm:([0-9a-f]{32})$/);
      if (!match) return notice("Thao tác không hợp lệ hoặc đã cũ. Mở lại /panel.");
      const nonce = match[1], now = Date.now();
      const pending = await env.LLM_USAGE_DB.prepare("SELECT action, target_id FROM bot_panel_confirmations WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?")
        .bind(nonce, actor, now).first<{ action: "grant" | "revoke"; target_id: string }>();
      if (!pending || isOwner(env, pending.target_id)) return notice("Xác nhận đã hết hạn, đã dùng hoặc không dành cho bạn. Mở lại /panel.");
      const valid = "nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?";
      const results = await env.LLM_USAGE_DB.batch([
        env.LLM_USAGE_DB.prepare(`INSERT OR IGNORE INTO bot_managers(user_id, granted_by, created_at)
          SELECT target_id, actor_id, ? FROM bot_panel_confirmations WHERE ${valid} AND action = 'grant'`)
          .bind(now, nonce, actor, now),
        env.LLM_USAGE_DB.prepare(`DELETE FROM bot_managers WHERE user_id IN
          (SELECT target_id FROM bot_panel_confirmations WHERE ${valid} AND action = 'revoke')`)
          .bind(nonce, actor, now),
        env.LLM_USAGE_DB.prepare(`INSERT INTO bot_admin_audit(actor_id, action, target_id, created_at)
          SELECT actor_id, CASE action WHEN 'grant' THEN 'grant_manager' ELSE 'revoke_manager' END, target_id, ?
          FROM bot_panel_confirmations WHERE ${valid}`).bind(now, nonce, actor, now),
        env.LLM_USAGE_DB.prepare(`UPDATE bot_panel_confirmations SET consumed_at = ? WHERE ${valid}`).bind(now, nonce, actor, now),
      ]);
      if (results[3].meta.changes !== 1) return notice("Xác nhận đã hết hạn hoặc đã dùng. Mở lại /panel.");
      const action = pending.action, target = pending.target_id;
      return response({ ...await panelView(env), content: `${action === "grant" ? "Đã cấp" : "Đã thu hồi"} quyền cho ${target}.`, flags: 64 });
    }

    // --- Extended Confirmed Action Executor (Owner & Delegated Manager) ---
    if (interaction.type === 3 && /^(?:panel|admin-panel):act_confirm:([0-9a-f]{32})$/.test(id)) {
      const nonce = id.split(":")[2];
      return executePanelAction(env, actor, nonce, owner, fetcher);
    }
    if (interaction.type === 3 && /^(?:panel|admin-panel):act_cancel:([0-9a-f]{32})$/.test(id)) {
      const nonce = id.split(":")[2];
      await env.LLM_USAGE_DB.prepare(
        "UPDATE bot_panel_actions SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL",
      ).bind(Date.now(), nonce, actor).run();
      return notice("Đã hủy thao tác chờ xác nhận.");
    }

    // --- Manager Detail & Granular Permission Editing (Owner-only) ---
    if (owner && interaction.type === 3 && id === "panel:mgr_select") {
      const targetId = interaction.data?.values?.[0] ?? "";
      if (!validManagerId(targetId)) return notice("ID Manager không hợp lệ.");
      const detail = await renderManagerDetail(env, targetId);
      return detail ? response({ ...detail, flags: 64 }) : notice("Không tìm thấy Manager này.");
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:mgr_preset:")) {
      const match = id.match(/^panel:mgr_preset:((?:tg:)?\d{1,20}):(observer|operator|moderator)$/);
      if (!match) return notice("Preset không hợp lệ.");
      const [, targetId, preset] = match;
      const caps = [...MANAGER_PRESETS[preset as Exclude<ManagerPreset, "custom">]];
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "update_manager_perms", targetId, { capabilities: caps });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận đổi Preset cho Manager \`${targetId}\` sang **${preset}** (${caps.length}/12 quyền)?`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, 3), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:mgr_caps:")) {
      const targetId = id.slice("panel:mgr_caps:".length);
      if (!validManagerId(targetId)) return notice("ID Manager không hợp lệ.");
      const caps = sanitizeCapabilities(interaction.data?.values ?? []);
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "update_manager_perms", targetId, { capabilities: caps });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận cập nhật **${caps.length}/12 quyền** cho Manager \`${targetId}\`?\nQuyền chọn: ${caps.map(c => `\`${c}\``).join(", ") || "(chỉ DM/miễn quota)"}`,
        components: [row(button("Xác nhận lưu", `panel:act_confirm:${nonce}`, 3), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:mgr_scope:")) {
      const targetId = id.slice("panel:mgr_scope:".length);
      if (!validManagerId(targetId)) return notice("ID Manager không hợp lệ.");
      const profile = await getManagerProfile(env.LLM_USAGE_DB, targetId);
      const currentVal = !profile || profile.allowedScopes === "*" ? "*" : profile.allowedScopes.join(", ");
      return response({
        custom_id: `panel:mgr_scope_modal:${targetId}`,
        title: "Phạm vi Server/Nhóm của Manager",
        components: [{
          type: 1,
          components: [{
            type: 4,
            custom_id: "scopes",
            label: "* = toàn hệ thống, hoặc nhập danh sách ID",
            style: 2,
            value: currentVal,
            placeholder: "* hoặc 123456789, tg:-100123456",
            required: true,
            max_length: 550,
          }],
        }],
      }, 9);
    }
    if (owner && interaction.type === 5 && id.startsWith("panel:mgr_scope_modal:")) {
      const targetId = id.slice("panel:mgr_scope_modal:".length);
      const profile = await getManagerProfile(env.LLM_USAGE_DB, targetId);
      if (!profile) return notice("Không tìm thấy Manager.");
      const raw = modalField(interaction, "scopes");
      const scopes = sanitizeAllowedScopes(raw);
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "update_manager_perms", targetId, {
        capabilities: [...profile.capabilities],
        allowedScopes: scopes,
      });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận đặt phạm vi của Manager \`${targetId}\` thành **${scopes === "*" ? "Toàn hệ thống (*)" : scopes.join(", ")}**?`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, 3), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:mgr_revoke:")) {
      const targetId = id.slice("panel:mgr_revoke:".length);
      if (!validManagerId(targetId)) return notice("ID không hợp lệ.");
      if (targetId.startsWith("tg:")) {
        const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "tg_revoke", targetId, {});
        return response({
          flags: 64,
          allowed_mentions: mentions,
          content: `Xác nhận THU HỒI quyền Manager Telegram \`${targetId}\`?`,
          components: [row(button("Xác nhận thu hồi", `panel:act_confirm:${nonce}`, 4), button("Hủy", `panel:act_cancel:${nonce}`))],
        });
      }
      const nonce = pendingNonce(), now = Date.now();
      await env.LLM_USAGE_DB.prepare(
        "INSERT INTO bot_panel_confirmations(nonce, actor_id, action, target_id, expires_at) VALUES (?, ?, 'revoke', ?, ?)",
      ).bind(nonce, actor, targetId, now + CONFIRMATION_TTL_MS).run();
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận THU HỒI toàn bộ quyền Manager cho \`${targetId}\`?`,
        components: [row(button("Xác nhận", `panel:confirm:${nonce}`, 4), button("Hủy", `panel:cancel:${nonce}`))],
      });
    }

    // --- Policy Ceiling & Global Defaults (Owner-only) ---
    if (owner && interaction.type === 3 && id === "panel:ceiling") {
      return response({ ...await renderCeilingView(env), flags: 64 });
    }
    if (owner && interaction.type === 3 && id === "panel:ceiling_set") {
      const caps = sanitizeCapabilities(interaction.data?.values ?? []);
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "update_ceiling", "global", { capabilities: caps });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận đặt trần quyền toàn cục cho mọi Manager: mở **${caps.length}/${MANAGER_CAPABILITIES.length}** quyền?`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, 4), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:pol_toggle:")) {
      const key = id.slice("panel:pol_toggle:".length);
      const defaults = await getGlobalDefaults(env.LLM_USAGE_DB);
      const nextValue = key === "default_shared_context_mode"
        ? (defaults.sharedContextMode === "reply_and_thread" ? "off" : "reply_and_thread")
        : key === "default_vision_enabled"
          ? (defaults.visionEnabled ? "0" : "1")
          : key === "default_code_file_enabled"
            ? (defaults.codeFileEnabled ? "0" : "1")
            : null;
      if (!nextValue) return notice("Chính sách không hợp lệ.");
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "update_global_default", key, { key, value: nextValue });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận đổi mặc định toàn cục \`${key}\` sang \`${nextValue}\`?`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, 3), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id === "panel:cleanup_stuck") {
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "cleanup_stuck", "global", {});
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: "Xác nhận dọn các job bị kẹt quá thời hạn lease và giải phóng lock hết hạn? Không ảnh hưởng quota/audit.",
        components: [row(button("Xác nhận dọn", `panel:act_confirm:${nonce}`, 4), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }

    // --- Servers Inventory & Actions (Owner + Scoped Managers) ---
    if (interaction.type === 3 && /^(?:panel|admin-panel):srv_filter:(all|discord|telegram|paused):(\d{1,5})$/.test(id)) {
      const [, , filter, pageStr] = id.match(/^(panel|admin-panel):srv_filter:(all|discord|telegram|paused):(\d{1,5})$/)!;
      if (!owner && !allowedTabs?.has("servers")) return notice("Bạn không có quyền xem danh sách server.");
      return response({
        ...await renderServersTab(env, {
          filter: filter as "all" | "discord" | "telegram" | "paused",
          page: Number(pageStr),
          allowedScopes: managerInfo?.profile.allowedScopes,
          prefix,
          allowedTabs,
        }),
        flags: 64,
      });
    }
    if (interaction.type === 3 && (id === "panel:srv_select" || id === "admin-panel:srv_select")) {
      const scopeId = interaction.data?.values?.[0] ?? "";
      if (!validScopeId(scopeId)) return notice("Server/nhóm không hợp lệ.");
      if (!owner && !scopeAllowed(managerInfo!.profile.allowedScopes, scopeId)) return notice("Nhóm này không nằm trong phạm vi quản lí của bạn.");
      const [canAi, canQuota] = await Promise.all([
        hasCapability(env, env.LLM_USAGE_DB, actor, "manage_guild_ai", scopeId),
        hasCapability(env, env.LLM_USAGE_DB, actor, "manage_quota_policy", scopeId),
      ]);
      return response({
        ...await renderServerDetail(env, scopeId, { isOwnerActor: owner, canAi, canQuota, prefix, allowedTabs }),
        flags: 64,
      });
    }
    if (interaction.type === 3 && /^(?:panel|admin-panel):srv_toggle_ai:/.test(id)) {
      const scopeId = id.replace(/^(?:panel|admin-panel):srv_toggle_ai:/, "");
      if (!validScopeId(scopeId)) return notice("Nhóm không hợp lệ.");
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_guild_ai", scopeId)) return notice("Bạn không có quyền bật/tắt AI nhóm này.");
      const cur = await env.LLM_USAGE_DB.prepare("SELECT ai_enabled FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId).first<{ ai_enabled: number }>();
      const nextAi = cur?.ai_enabled === 0 ? 1 : 0;
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "srv_toggle_ai", scopeId, { ai_enabled: nextAi });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận ${nextAi ? "BẬT LẠI" : "TẠM DỪNG"} AI cho nhóm \`${scopeId}\`?`,
        components: [row(button("Xác nhận", `${prefix}:act_confirm:${nonce}`, nextAi ? 3 : 4), button("Hủy", `${prefix}:act_cancel:${nonce}`))],
      });
    }
    if (interaction.type === 3 && /^(?:panel|admin-panel):srv_quota:/.test(id)) {
      const scopeId = id.replace(/^(?:panel|admin-panel):srv_quota:/, "");
      if (!validScopeId(scopeId)) return notice("Nhóm không hợp lệ.");
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_quota_policy", scopeId)) return notice("Bạn không có quyền chỉnh quota nhóm này.");
      return response({
        custom_id: `${prefix}:srv_quota_modal:${scopeId}`,
        title: "Đặt giới hạn quota ngày",
        components: [{
          type: 1,
          components: [{
            type: 4,
            custom_id: "quota",
            label: `Số request AI/ngày (1 đến ${DAILY_REQUEST_LIMIT})`,
            style: 1,
            placeholder: String(DAILY_REQUEST_LIMIT),
            required: true,
            max_length: 4,
          }],
        }],
      }, 9);
    }
    if (interaction.type === 5 && /^(?:panel|admin-panel):srv_quota_modal:/.test(id)) {
      const scopeId = id.replace(/^(?:panel|admin-panel):srv_quota_modal:/, "");
      if (!validScopeId(scopeId)) return notice("Nhóm không hợp lệ.");
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_quota_policy", scopeId)) return notice("Bạn không có quyền chỉnh quota nhóm này.");
      const quota = Number(modalField(interaction, "quota"));
      if (!Number.isInteger(quota) || quota < 1 || quota > DAILY_REQUEST_LIMIT) {
        return notice(`Nhập số nguyên hợp lệ từ 1 đến ${DAILY_REQUEST_LIMIT}.`);
      }
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "srv_quota", scopeId, { quota });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận đặt quota cho nhóm \`${scopeId}\` thành **${quota.toLocaleString("vi-VN")}** request/ngày?`,
        components: [row(button("Xác nhận", `${prefix}:act_confirm:${nonce}`, 3), button("Hủy", `${prefix}:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:srv_block:")) {
      const scopeId = id.slice("panel:srv_block:".length);
      if (!validScopeId(scopeId)) return notice("Nhóm không hợp lệ.");
      const cur = await env.LLM_USAGE_DB.prepare("SELECT blocked FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId).first<{ blocked: number }>();
      const nextBlocked = cur?.blocked === 1 ? 0 : 1;
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "srv_block", scopeId, { blocked: nextBlocked });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận ${nextBlocked ? "CHẶN VĨNH VIỄN" : "BỎ CHẶN"} nhóm \`${scopeId}\`?`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, nextBlocked ? 4 : 3), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }

    // --- Audit Pagination ---
    if (interaction.type === 3 && /^(?:panel|admin-panel):audit:(\d{1,5})$/.test(id)) {
      const page = Number(id.split(":")[2]);
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "view_audit_logs")) return notice("Bạn không có quyền xem audit log.");
      return response({ ...await renderAuditTab(env, { page, prefix, allowedTabs, includeOwnerAudit: owner }), flags: 64 });
    }

    // --- Broadcast Flow (Modal -> Preview -> Confirmed 120s) ---
    if (interaction.type === 3 && (id === "panel:broadcast_open" || id === "admin-panel:broadcast_open")) {
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "send_announcement")) return notice("Bạn không có quyền gửi thông báo.");
      return response({
        custom_id: `${prefix}:broadcast_modal`,
        title: "Soạn thông báo hệ thống",
        components: [
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: "target",
              label: owner ? "Đích: 'all' hoặc Guild/TG ID (tg:-100...)" : "Đích: 1 Guild/TG ID thuộc phạm vi của bạn",
              style: 1,
              placeholder: owner ? "all hoặc 1234567890" : "1234567890",
              required: true,
              max_length: 32,
            }],
          },
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: "title",
              label: "Tiêu đề thông báo",
              style: 1,
              required: true,
              max_length: 120,
            }],
          },
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: "body",
              label: "Nội dung thông báo (không ping @everyone)",
              style: 2,
              required: true,
              max_length: 1500,
            }],
          },
        ],
      }, 9);
    }
    if (interaction.type === 5 && (id === "panel:broadcast_modal" || id === "admin-panel:broadcast_modal")) {
      const target = modalField(interaction, "target");
      const title = modalField(interaction, "title");
      const body = modalField(interaction, "body");
      if (!title || !body) return notice("Tiêu đề và nội dung không được để trống.");
      if (target === "all") {
        if (!owner) return notice("Chỉ chủ bot được gửi thông báo tới tất cả nhóm (`all`).");
      } else {
        if (!validScopeId(target)) return notice("Đích không hợp lệ (dùng Guild ID hoặc `tg:-100...`).");
        if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "send_announcement", target)) {
          return notice("Bạn không có quyền gửi thông báo tới nhóm này.");
        }
      }
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "broadcast", target, { target, title, body });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        embeds: [{
          title: `Xem trước Broadcast → ${target === "all" ? "TẤT CẢ nhóm hoạt động 48h" : target}`,
          color: 0xf59e0b,
          fields: [
            { name: title, value: body.slice(0, 1024) },
          ],
        }],
        components: [row(button("Xác nhận gửi (120s)", `${prefix}:act_confirm:${nonce}`, 4), button("Hủy", `${prefix}:act_cancel:${nonce}`))],
      });
    }

    // --- Telegram Manager Grant/Revoke from Discord Owner DM ---
    if (owner && interaction.type === 3 && (id === "panel:tg_grant" || id === "panel:tg_revoke")) {
      return response({
        custom_id: `${id}_modal`,
        title: id === "panel:tg_grant" ? "Cấp Manager Telegram" : "Thu hồi Manager Telegram",
        components: [{
          type: 1,
          components: [{
            type: 4,
            custom_id: "tg_user",
            label: "Telegram User ID (chỉ số, ví dụ 123456789)",
            style: 1,
            required: true,
            max_length: 20,
          }],
        }],
      }, 9);
    }
    if (owner && interaction.type === 5 && (id === "panel:tg_grant_modal" || id === "panel:tg_revoke_modal")) {
      const tgUser = modalField(interaction, "tg_user");
      if (!/^\d{1,20}$/.test(tgUser)) return notice("Telegram User ID không hợp lệ.");
      const targetId = `tg:${tgUser}`;
      const action = id === "panel:tg_grant_modal" ? "tg_grant" : "tg_revoke";
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, action, targetId, {});
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận ${action === "tg_grant" ? "CẤP" : "THU HỒI"} quyền Manager Telegram cho \`${targetId}\`?`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, action === "tg_grant" ? 3 : 4), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }

    // --- Clean Bot Messages (from Manager/Owner Panel) ---
    if (interaction.type === 3 && id === "admin-panel:clean_open") {
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "clean_bot_messages")) return notice("Bạn không có quyền dọn tin nhắn bot.");
      return response({
        custom_id: "admin-panel:clean_modal",
        title: "Dọn tin nhắn gần đây của bot",
        components: [
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: "channel",
              label: "Discord Channel ID cần dọn tin của bot",
              style: 1,
              required: true,
              max_length: 20,
            }],
          },
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: "amount",
              label: "Số lượng tin của bot muốn xóa (1–50)",
              style: 1,
              value: "10",
              required: true,
              max_length: 2,
            }],
          },
        ],
      }, 9);
    }
    if (interaction.type === 5 && id === "admin-panel:clean_modal") {
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "clean_bot_messages")) return notice("Bạn không có quyền dọn tin nhắn bot.");
      const channelId = modalField(interaction, "channel");
      const amount = Number(modalField(interaction, "amount"));
      if (!/^\d{1,20}$/.test(channelId) || !Number.isInteger(amount) || amount < 1 || amount > 50) {
        return notice("Channel ID phải là số hợp lệ và số lượng từ 1 đến 50.");
      }
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "clean_bot", channelId, { channelId, amount });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận xóa tối đa **${amount}** tin nhắn do chính bot gửi trong kênh \`${channelId}\`? (Không xóa tin nhắn của thành viên.)`,
        components: [row(button("Xác nhận xóa", `${prefix}:act_confirm:${nonce}`, 4), button("Hủy", `${prefix}:act_cancel:${nonce}`))],
      });
    }

    return notice("Thao tác panel không hợp lệ hoặc đã cũ. Mở lại /panel.");
  } catch {
    return notice("Panel gặp lỗi database/hiển thị. Chưa xác định được trạng thái thao tác; mở lại /panel để kiểm tra trước khi thử lại. Nhờ chủ bot kiểm tra migration 0005–0012.");
  }
}
