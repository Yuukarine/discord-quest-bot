import {
  CAPABILITY_LABELS,
  DISCORD_CAPABILITIES,
  effectiveManagerCapabilities,
  getManagerPolicyCeiling,
  getManagerProfile,
  hasCapability,
  inferPreset,
  isOwner,
  MANAGER_PRESETS,
  parseAllowedScopes,
  parseCapabilities,
  PRESET_LABELS,
  sanitizeCapabilities,
  scopeAllowed,
  serializeAllowedScopes,
  type ManagerCapability,
  type ManagerPreset,
} from "./permissions";
import { getGlobalDefaults } from "./bot-settings";
import { cleanBotMessages, sendGuildAnnouncement } from "./discord-rest";
import {
  ANNOUNCEMENT_STYLES,
  cleanLabelText,
  loadDirectoryLabels,
  translateAuditAction,
  translateOutcome,
  upsertDirectoryLabel,
  type AnnouncementStyle,
} from "./panel-labels";
import { DAILY_REQUEST_LIMIT, vietnamDate } from "./request-budget";
import type { Env } from "./llm-queue";

type PanelEnv = Pick<
  Env,
  | "BOT_OWNER_IDS"
  | "LLM_USAGE_DB"
  | "LLM_MODEL"
  | "DISCORD_BOT_TOKEN"
>;

const CONFIRMATION_TTL_MS = 120_000;
const GLOBAL_DC = "global_discord";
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
  { label: "🏠 Tổng quan Discord", value: "overview", description: "Tình trạng AI Discord, lượt hỏi hôm nay & phím tắt nhanh" },
  { label: "👥 Quản trị viên & Quyền", value: "managers", description: "Thêm/gỡ quản trị viên Discord, bật/tắt từng quyền & chọn server" },
  { label: "💬 Server Discord", value: "servers", description: "Cài đặt từng server, hạn mức ngày, thông báo lẻ & chặn server" },
  { label: "⚙️ Cài đặt chung Discord", value: "policy", description: "Mặc định cho server mới, giới hạn quyền chung & gỡ câu bị kẹt" },
  { label: "📋 Lịch sử thao tác", value: "audit", description: "Nhật ký quản lý & tình trạng sự cố Discord (không lưu nội dung chat)" },
  { label: "📢 Gửi thông báo", value: "broadcast", description: "Gửi thông báo tới 1 server lẻ, nhiều server hoặc tất cả server" },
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
    placeholder: "Chọn mục quản lý Discord...",
    options,
  });
}

function formatScopesShort(scopes: "*" | string[]): string {
  if (scopes === "*") return "Tất cả server Discord";
  const dcOnly = scopes.filter(validDiscordId);
  return dcOnly.length ? `${dcOnly.length} server` : "Tất cả server Discord";
}

function validDiscordId(value: string): boolean {
  return /^\d{1,20}$/.test(value);
}

function sanitizeDiscordScopes(raw: string): "*" | string[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*") return "*";
  const unique: string[] = [];
  for (const part of trimmed.split(/[\s,]+/).filter(Boolean)) {
    if (validDiscordId(part) && !unique.includes(part)) {
      unique.push(part);
      if (unique.length >= 25) break;
    }
  }
  return unique.length ? unique : "*";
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
  const [labels, batchRes] = await Promise.all([
    loadDirectoryLabels(env.LLM_USAGE_DB, "discord", "manager"),
    env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("SELECT user_id FROM bot_managers WHERE user_id NOT LIKE 'tg:%' ORDER BY created_at DESC, user_id LIMIT 25"),
      env.LLM_USAGE_DB.prepare("SELECT scope_id, ai_enabled FROM bot_ai_settings WHERE scope_id IN ('global', 'global_discord')"),
      env.LLM_USAGE_DB.prepare(
        `SELECT COUNT(*) AS jobs_24h,
          SUM(CASE WHEN outcome IN ('answer_unavailable','delivery_exhausted','stream_interrupted','memory_unavailable') THEN 1 ELSE 0 END) AS errors_24h,
          (SELECT COALESCE(SUM(request_count), 0) FROM daily_ai_requests WHERE day = ? AND guild_id NOT LIKE 'tg:%') AS quota_today
         FROM ai_jobs WHERE created_at >= ? AND guild_id NOT LIKE 'tg:%'`,
      ).bind(today, dayAgo),
    ]),
  ]);
  const [managers, globalAi, stats] = batchRes;
  const managerRows = (managers.results as Array<{ user_id: string }>).filter(x => validDiscordId(x.user_id));
  const aiRows = globalAi.results as Array<{ scope_id: string; ai_enabled: number }>;
  const masterPaused = aiRows.some(r => r.scope_id === "global" && r.ai_enabled === 0);
  const dcPaused = aiRows.some(r => r.scope_id === GLOBAL_DC && r.ai_enabled === 0);
  const dcOn = !masterPaused && !dcPaused;
  const statRow = (stats.results as Array<{ jobs_24h?: number; errors_24h?: number; quota_today?: number }>)[0];

  const mgrDisplayLines = managerRows.map(x => {
    const name = labels.get(x.user_id)?.displayName;
    return name ? `• ${name} (${x.user_id})` : `• ${x.user_id}`;
  });
  // Preserve 1024-char Discord embed field limit even with 25 maximal-length IDs
  const mgrFieldVal = mgrDisplayLines.join("\n").length <= 1024
    ? (mgrDisplayLines.join("\n") || "Chưa thêm quản trị viên Discord nào.")
    : managerRows.map(x => `• ${x.user_id}`).join("\n");

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "🎛️ Yuuka · Discord Control Panel (Chủ bot)",
      color: 0x8b5cf6,
      description: "Bảng quản lý dành riêng cho Discord (tách biệt hoàn toàn với Telegram). Mọi thay đổi đều có bước xác nhận và được ghi vào lịch sử.",
      fields: [
        {
          name: "Quản trị viên Discord (tối đa 25 gần nhất)",
          value: mgrFieldVal,
        },
        {
          name: "Lượt hỏi hôm nay",
          value: `Mặc định ${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")} lượt/ngày/server · làm mới 00:00 Việt Nam. Hôm nay: ${(statRow?.quota_today ?? 0).toLocaleString("vi-VN")} lượt (${statRow?.jobs_24h ?? 0} câu hỏi 24h · ${statRow?.errors_24h ?? 0} sự cố). Chủ bot và quản trị viên được miễn lượt.`,
        },
        {
          name: "Tin nhắn riêng & Quyền riêng tư",
          value: "Nhắn riêng với bot chỉ dành cho Chủ bot và Quản trị viên được chỉ định. Không hiển thị khóa bảo mật hay lưu nội dung chat trong báo cáo.",
        },
        {
          name: "Trạng thái AI Discord",
          value: `AI trên Discord: ${dcOn ? "🟢 Đang hoạt động" : "🔴 ĐANG TẠM DỪNG"}${masterPaused ? " (đang tắt ở công tắc tổng)" : ""} · Mô hình AI: ${env.LLM_MODEL ? "đã sẵn sàng" : "chưa cấu hình"} · Delta Force: tạm ẩn chờ API.`,
        },
      ],
    }],
    components: [
      row(button("Làm mới / Danh sách", "panel:refresh", 1), button("Thêm quản trị viên", "panel:grant", 3), button("Gỡ quản trị viên", "panel:revoke", 4)),
      row(
        button(dcPaused ? "▶️ Bật AI Discord" : "⏸️ Tạm dừng AI Discord", "panel:dc_ai_toggle", dcPaused ? 3 : 4),
        button("Công tắc tổng AI", "ai-control:open", 2),
        button("Báo cáo server", "dashboard:open", 2),
      ),
      tabSelectRow("overview", "panel"),
    ],
  };
}

async function renderManagersTab(env: PanelEnv) {
  const [mgrRes, ceiling, labels] = await Promise.all([
    env.LLM_USAGE_DB.prepare(
      `SELECT m.user_id, p.preset, p.capabilities, p.allowed_scopes, m.created_at
       FROM bot_managers m
       LEFT JOIN bot_manager_profiles p ON p.user_id = m.user_id
       WHERE m.user_id NOT LIKE 'tg:%'
       ORDER BY m.created_at DESC, m.user_id LIMIT 25`,
    ).all<{ user_id: string; preset?: string | null; capabilities?: string | null; allowed_scopes?: string | null; created_at: number }>(),
    getManagerPolicyCeiling(env.LLM_USAGE_DB),
    loadDirectoryLabels(env.LLM_USAGE_DB, "discord", "manager"),
  ]);
  const rows = mgrRes.results.filter(r => validDiscordId(r.user_id));
  const lines = rows.map(r => {
    const preset = (r.preset ?? "moderator") as ManagerPreset;
    const caps = parseCapabilities(r.capabilities, preset);
    const scopes = parseAllowedScopes(r.allowed_scopes);
    const lbl = labels.get(r.user_id);
    const title = lbl?.displayName ? `**${lbl.displayName}** (\`${r.user_id}\`)` : `\`${r.user_id}\``;
    return `• ${title} · **${PRESET_LABELS[inferPreset(caps)]}** (${caps.size}/${DISCORD_CAPABILITIES.length} quyền · ${formatScopesShort(scopes)})${lbl?.note ? ` — *${lbl.note}*` : ""}`;
  });

  const components: Array<Record<string, unknown>> = [
    row(
      button("➕ Thêm quản trị viên", "panel:grant", 3),
      button("🗑️ Gỡ quản trị viên", "panel:revoke", 4),
      button(`🔒 Giới hạn quyền chung (${ceiling.size}/${DISCORD_CAPABILITIES.length})`, "panel:ceiling", 2),
    ),
  ];
  if (rows.length) {
    components.push(row({
      type: 3,
      custom_id: "panel:mgr_select",
      placeholder: "Chọn một Quản trị viên Discord để chỉnh từng quyền & server...",
      options: rows.slice(0, 25).map(r => {
        const preset = (r.preset ?? "moderator") as ManagerPreset;
        const caps = parseCapabilities(r.capabilities, preset);
        const name = labels.get(r.user_id)?.displayName;
        return {
          label: (name ? `${name} (${r.user_id})` : r.user_id).slice(0, 100),
          value: r.user_id,
          description: `${PRESET_LABELS[inferPreset(caps)]} · ${caps.size}/${DISCORD_CAPABILITIES.length} quyền · ${formatScopesShort(parseAllowedScopes(r.allowed_scopes))}`,
        };
      }),
    }));
  }
  components.push(tabSelectRow("managers", "panel"));

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "👥 Quản lý đội ngũ Quản trị viên Discord",
      color: 0x8b5cf6,
      description: "Chọn từng quản trị viên để bật/tắt chi tiết từng quyền, đặt tên gợi nhớ, chọn mức quyền nhanh hoặc giới hạn server Discord họ được phép thao tác.",
      fields: [
        { name: `Danh sách Quản trị viên Discord (${rows.length})`, value: lines.join("\n").slice(0, 1024) || "Chưa có quản trị viên Discord nào." },
        { name: "Giới hạn quyền chung cho mọi Quản trị viên", value: `${ceiling.size}/${DISCORD_CAPABILITIES.length} quyền đang mở. Khóa một quyền ở đây sẽ tắt ngay quyền đó trên tất cả quản trị viên (không ảnh hưởng Chủ bot).` },
      ],
    }],
    components,
  };
}

async function renderManagerDetail(env: PanelEnv, targetId: string) {
  if (!validDiscordId(targetId)) return null;
  const [profile, ceiling, labels] = await Promise.all([
    getManagerProfile(env.LLM_USAGE_DB, targetId),
    getManagerPolicyCeiling(env.LLM_USAGE_DB),
    loadDirectoryLabels(env.LLM_USAGE_DB, "discord"),
  ]);
  if (!profile) return null;
  const activeList = DISCORD_CAPABILITIES.map(c => {
    const has = profile.capabilities.has(c);
    const blockedByCeiling = has && !ceiling.has(c);
    const icon = blockedByCeiling ? "⚠️" : has ? "✅" : "⬜";
    return `${icon} ${CAPABILITY_LABELS[c]}${blockedByCeiling ? " *(đang bị khóa chung)*" : ""}`;
  }).join("\n");

  const lbl = labels.get(profile.userId);
  const titleName = lbl?.displayName ? `${lbl.displayName} (${profile.userId})` : profile.userId;
  const scopeList = profile.allowedScopes === "*"
    ? "Tất cả server Discord"
    : profile.allowedScopes.filter(validDiscordId).map(id => labels.get(id)?.displayName ? `${labels.get(id)!.displayName} (${id})` : id).join(", ") || "Tất cả server Discord";

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: `👤 Phân quyền Quản trị viên: ${titleName}`,
      color: 0x8b5cf6,
      description: [
        ...(lbl?.note ? [`Ghi chú: *${lbl.note}*`] : []),
        `Mức quyền: **${PRESET_LABELS[profile.preset]}** · Server được quản lý: **${scopeList}**`,
      ].join("\n"),
      fields: [
        { name: `Chi tiết quyền (${profile.capabilities.size}/${DISCORD_CAPABILITIES.length})`, value: activeList.slice(0, 1024) },
      ],
    }],
    components: [
      row(
        button("Chỉ xem", `panel:mgr_preset:${profile.userId}:observer`, 2),
        button("Vận hành", `panel:mgr_preset:${profile.userId}:operator`, 2),
        button("Điều hành đầy đủ", `panel:mgr_preset:${profile.userId}:moderator`, 1),
        button("Chọn server quản lý", `panel:mgr_scope:${profile.userId}`, 2),
        button("Đặt tên & ghi chú", `panel:mgr_label:${profile.userId}`, 2),
      ),
      row({
        type: 3,
        custom_id: `panel:mgr_caps:${profile.userId}`,
        placeholder: "Tích chọn chi tiết các quyền muốn mở cho người này...",
        min_values: 0,
        max_values: DISCORD_CAPABILITIES.length,
        options: DISCORD_CAPABILITIES.map(c => ({
          label: CAPABILITY_LABELS[c].slice(0, 100),
          value: c,
          description: ceiling.has(c) ? "Đang được phép mở" : "Đang bị khóa ở Giới hạn quyền chung",
          default: profile.capabilities.has(c),
        })),
      }),
      row(
        button("🗑️ Gỡ tư cách quản trị viên", `panel:mgr_revoke:${profile.userId}`, 4),
        button("◀ Danh sách quản trị viên", "panel:tab_back:managers", 2),
      ),
      tabSelectRow("managers", "panel"),
    ],
  };
}

async function renderCeilingView(env: PanelEnv) {
  const ceiling = await getManagerPolicyCeiling(env.LLM_USAGE_DB);
  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "🔒 Giới hạn quyền chung cho mọi Quản trị viên",
      color: 0xef4444,
      description: "Chọn các quyền ĐƯỢC PHÉP mở cho đội ngũ quản trị viên. Quyền nào bỏ tích sẽ bị khóa ngay trên tất cả quản trị viên (Chủ bot không bị ảnh hưởng).",
      fields: [{
        name: `Đang mở (${ceiling.size}/${DISCORD_CAPABILITIES.length})`,
        value: DISCORD_CAPABILITIES.map(c => `${ceiling.has(c) ? "✅" : "🔒"} ${CAPABILITY_LABELS[c]}`).join("\n").slice(0, 1024),
      }],
    }],
    components: [
      row({
        type: 3,
        custom_id: "panel:ceiling_set",
        placeholder: "Tích chọn các quyền được phép mở chung...",
        min_values: 0,
        max_values: DISCORD_CAPABILITIES.length,
        options: DISCORD_CAPABILITIES.map(c => ({
          label: CAPABILITY_LABELS[c].slice(0, 100),
          value: c,
          default: ceiling.has(c),
        })),
      }),
      tabSelectRow("managers", "panel"),
    ],
  };
}

async function renderServersTab(
  env: PanelEnv,
  options: { filter?: "all" | "active" | "paused"; page?: number; allowedScopes?: "*" | string[]; prefix?: "panel" | "admin-panel"; allowedTabs?: Set<PanelTab> } = {},
) {
  const filter = options.filter ?? "all";
  const page = Math.max(0, options.page ?? 0);
  const prefix = options.prefix ?? "panel";
  const cutoff = Date.now() - 48 * 60 * 60_000;
  const today = vietnamDate();

  const [labels, batchRes] = await Promise.all([
    loadDirectoryLabels(env.LLM_USAGE_DB, "discord", "scope"),
    env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare(
        `SELECT DISTINCT guild_id AS scope_id FROM ai_jobs WHERE created_at >= ? AND guild_id NOT LIKE 'dm:%' AND guild_id NOT LIKE 'tg:%'`,
      ).bind(cutoff),
      env.LLM_USAGE_DB.prepare(
        "SELECT scope_id, ai_enabled, memory_enabled, shared_context_mode, vision_enabled, code_file_enabled, daily_quota_override, blocked FROM bot_ai_settings WHERE scope_id NOT LIKE 'tg:%' AND scope_id NOT LIKE 'global%'",
      ),
    ]),
  ]);
  const [jobScopes, cfgScopes] = batchRes;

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
    if (validDiscordId(r.scope_id)) allSet.add(r.scope_id);
  }
  for (const key of cfgMap.keys()) {
    if (validDiscordId(key)) allSet.add(key);
  }
  for (const key of labels.keys()) {
    if (validDiscordId(key)) allSet.add(key);
  }

  let list = [...allSet].sort();
  if (options.allowedScopes && options.allowedScopes !== "*") {
    list = list.filter(s => scopeAllowed(options.allowedScopes!, s));
  }
  if (filter === "active") {
    list = list.filter(s => {
      const c = cfgMap.get(s);
      return !c || (c.ai_enabled === 1 && c.blocked !== 1);
    });
  } else if (filter === "paused") {
    list = list.filter(s => {
      const c = cfgMap.get(s);
      return Boolean(c && (c.ai_enabled !== 1 || c.blocked === 1));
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
      const status = c?.blocked === 1 ? "⛔ Đã chặn" : c?.ai_enabled === 0 ? "⏸️ AI Tắt" : "🟢 AI Bật";
      const name = labels.get(s)?.displayName;
      const title = name ? `**${name}** (\`${s}\`)` : `\`${s}\``;
      lines.push(`• ${title} · ${status} · ${used}/${limit.toLocaleString("vi-VN")} lượt · Trí nhớ: ${c?.memory_enabled ? "Bật" : "Tắt"} · Nhiều người: ${c?.shared_context_mode === "reply_and_thread" ? "Bật" : "Tắt"}`);
    }
  }

  const components: Array<Record<string, unknown>> = [
    row(
      button("Tất cả", `${prefix}:srv_filter:all:0`, filter === "all" ? 1 : 2),
      button("Đang bật AI", `${prefix}:srv_filter:active:0`, filter === "active" ? 1 : 2),
      button("Đang tắt / Chặn", `${prefix}:srv_filter:paused:0`, filter === "paused" ? 1 : 2),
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
      placeholder: "Chọn một Server Discord để xem & chỉnh chi tiết...",
      options: slice.map(s => {
        const lbl = labels.get(s);
        return {
          label: (lbl?.displayName ? `${lbl.displayName} (${s})` : `Server ${s}`).slice(0, 100),
          value: s,
          description: lbl?.note ? lbl.note.slice(0, 100) : "Bấm để chỉnh AI, trí nhớ, hạn mức hoặc gửi thông báo lẻ",
        };
      }),
    }));
  }
  components.push(tabSelectRow("servers", prefix, options.allowedTabs));

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: `💬 Danh sách Server Discord · Trang ${page + 1} (${list.length} server)`,
      color: 0x8b5cf6,
      description: lines.join("\n") || "Chưa có server Discord nào khớp bộ lọc.",
    }],
    components,
  };
}

async function renderServerDetail(
  env: PanelEnv,
  scopeId: string,
  opts: {
    isOwnerActor: boolean;
    canAi: boolean;
    canMemory: boolean;
    canFeatures: boolean;
    canQuota: boolean;
    canAnnounce: boolean;
    prefix: "panel" | "admin-panel";
    allowedTabs?: Set<PanelTab>;
  },
) {
  const today = vietnamDate();
  const cutoff = Date.now() - 48 * 60 * 60_000;
  const [labels, batchRes] = await Promise.all([
    loadDirectoryLabels(env.LLM_USAGE_DB, "discord", "scope"),
    env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("SELECT * FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId),
      env.LLM_USAGE_DB.prepare("SELECT request_count FROM daily_ai_requests WHERE guild_id = ? AND day = ?").bind(scopeId, today),
      env.LLM_USAGE_DB.prepare(
        `SELECT COUNT(*) AS total,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
          SUM(CASE WHEN outcome IN ('answer_unavailable','delivery_exhausted','stream_interrupted') THEN 1 ELSE 0 END) AS failed
         FROM ai_jobs WHERE guild_id = ? AND created_at >= ?`,
      ).bind(scopeId, cutoff),
    ]),
  ]);
  const [cfgRes, quotaRes, statsRes] = batchRes;
  const cfg = (cfgRes.results[0] as Record<string, unknown> | undefined);
  const used = (quotaRes.results[0] as { request_count?: number } | undefined)?.request_count ?? 0;
  const st = (statsRes.results[0] as { total?: number; completed?: number; failed?: number } | undefined);
  const aiOn = !cfg || cfg.ai_enabled !== 0;
  const memOn = cfg?.memory_enabled === 1;
  const sharedOn = cfg?.shared_context_mode === "reply_and_thread";
  const visionOn = cfg?.vision_enabled !== 0;
  const codeOn = cfg?.code_file_enabled !== 0;
  const nlModOn = cfg?.nl_moderation_enabled === 1;
  const antispamOn = cfg?.antispam_enabled === 1;
  const blocked = cfg?.blocked === 1;
  const limit = typeof cfg?.daily_quota_override === "number" ? cfg.daily_quota_override : DAILY_REQUEST_LIMIT;
  const lbl = labels.get(scopeId);
  const titleName = lbl?.displayName ? `${lbl.displayName} (${scopeId})` : scopeId;

  const row1 = [
    button(aiOn ? "⏸️ Tắt AI server" : "▶️ Bật AI server", `${opts.prefix}:srv_toggle_ai:${scopeId}`, aiOn ? 4 : 3, !opts.canAi),
    button("Đổi hạn mức ngày", `${opts.prefix}:srv_quota:${scopeId}`, 2, !opts.canQuota),
    button("Đặt tên & ghi chú", `${opts.prefix}:srv_label:${scopeId}`, 2, !opts.canAi),
  ];
  if (opts.isOwnerActor) {
    row1.push(button(blocked ? "🔓 Bỏ chặn server" : "⛔ Chặn server", `${opts.prefix}:srv_block:${scopeId}`, blocked ? 3 : 4));
  }

  const row2 = [
    button(`Trí nhớ: ${memOn ? "Bật" : "Tắt"}`, `${opts.prefix}:srv_feat:mem:${scopeId}`, memOn ? 3 : 2, !opts.canMemory),
    button(`Nhiều người: ${sharedOn ? "Bật" : "Tắt"}`, `${opts.prefix}:srv_feat:shared:${scopeId}`, sharedOn ? 3 : 2, !opts.canMemory),
    button(`Đọc ảnh: ${visionOn ? "Bật" : "Tắt"}`, `${opts.prefix}:srv_feat:vision:${scopeId}`, visionOn ? 3 : 2, !opts.canFeatures),
    button(`Tệp code: ${codeOn ? "Bật" : "Tắt"}`, `${opts.prefix}:srv_feat:code:${scopeId}`, codeOn ? 3 : 2, !opts.canFeatures),
    button("📢 Thông báo riêng", `${opts.prefix}:srv_announce:${scopeId}`, 1, !opts.canAnnounce),
  ];
  const row3 = [
    button(`AI Quản trị: ${nlModOn ? "Bật" : "Tắt"}`, `${opts.prefix}:srv_feat:nlmod:${scopeId}`, nlModOn ? 3 : 2, !(opts.canFeatures || opts.canAi)),
    button(`Anti-Spam: ${antispamOn ? "Bật" : "Tắt"}`, `${opts.prefix}:srv_feat:antispam:${scopeId}`, antispamOn ? 3 : 2, !(opts.canFeatures || opts.canAi)),
  ];

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: `💬 Chi tiết Server Discord: ${titleName}`,
      color: blocked ? 0xef4444 : 0x8b5cf6,
      ...(lbl?.note ? { description: `Ghi chú: *${lbl.note}*` } : {}),
      fields: [
        { name: "Trạng thái", value: blocked ? "⛔ ĐÃ CHẶN" : aiOn ? "🟢 Đang bật AI" : "⏸️ Đang tắt AI", inline: true },
        { name: "Lượt hỏi hôm nay", value: `${used}/${limit.toLocaleString("vi-VN")} (tối đa ${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")})`, inline: true },
        { name: "Hoạt động 48 giờ", value: `${st?.total ?? 0} câu · ${st?.completed ?? 0} xong · ${st?.failed ?? 0} sự cố`, inline: true },
        {
          name: "Tính năng đang bật",
          value: `Trí nhớ 24h: **${memOn ? "Bật" : "Tắt"}** · Hiểu nhiều người chat: **${sharedOn ? "Bật" : "Tắt"}** · Đọc hình ảnh: **${visionOn ? "Bật" : "Tắt"}** · Tự gửi tệp code: **${codeOn ? "Bật" : "Tắt"}** · AI Quản trị: **${nlModOn ? "Bật" : "Tắt"}** · Anti-Spam: **${antispamOn ? "Bật" : "Tắt"}**`,
        },
      ],
    }],
    components: [
      row(...row1),
      row(...row2),
      row(...row3),
      tabSelectRow("servers", opts.prefix, opts.allowedTabs),
    ],
  };
}

async function renderPolicyTab(env: PanelEnv) {
  const [defaults, ceiling, stuck] = await Promise.all([
    getGlobalDefaults(env.LLM_USAGE_DB),
    getManagerPolicyCeiling(env.LLM_USAGE_DB),
    env.LLM_USAGE_DB.prepare(
      "SELECT COUNT(*) AS count FROM ai_jobs WHERE guild_id NOT LIKE 'tg:%' AND status IN ('generating','delivering') AND lease_until > 0 AND lease_until < ?",
    ).bind(Date.now()).first<{ count: number }>(),
  ]);
  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "⚙️ Cài đặt chung Discord (Chủ bot)",
      color: 0x8b5cf6,
      description: "Áp dụng mặc định cho các server Discord mới tham gia chưa cài đặt riêng và kiểm soát giới hạn quyền chung cho đội ngũ quản trị viên.",
      fields: [
        { name: "Mặc định hiểu nhiều người chat", value: defaults.sharedContextMode === "reply_and_thread" ? "Đang bật" : "Đang tắt (1-1)", inline: true },
        { name: "Mặc định đọc hình ảnh", value: defaults.visionEnabled ? "Đang bật" : "Đang tắt", inline: true },
        { name: "Mặc định gửi code thành tệp", value: defaults.codeFileEnabled ? "Đang bật" : "Đang tắt", inline: true },
        { name: "Giới hạn quyền chung", value: `${ceiling.size}/${DISCORD_CAPABILITIES.length} quyền đang mở`, inline: true },
        { name: "Câu hỏi bị kẹt trên Discord", value: `${stuck?.count ?? 0} câu`, inline: true },
      ],
    }],
    components: [
      row(
        button("Đổi Nhiều người chat", "panel:pol_toggle:default_shared_context_mode", 2),
        button("Đổi Đọc hình ảnh", "panel:pol_toggle:default_vision_enabled", 2),
        button("Đổi Gửi tệp code", "panel:pol_toggle:default_code_file_enabled", 2),
      ),
      row(
        button("🔒 Giới hạn quyền chung", "panel:ceiling", 2),
        button("🧹 Gỡ câu hỏi bị kẹt", "panel:cleanup_stuck", 4),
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

  const [labels, batchRes] = await Promise.all([
    loadDirectoryLabels(env.LLM_USAGE_DB, "discord"),
    env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare(
        `SELECT actor_id, action, target_id, detail, created_at FROM (
           SELECT actor_id, action, target_id, '' AS detail, created_at FROM bot_admin_audit
           UNION ALL
           SELECT actor_id, action, target_id, detail, created_at FROM bot_panel_audit
           UNION ALL
           SELECT actor_id, 'settings_v' || version AS action, scope_id AS target_id, '' AS detail, created_at FROM bot_settings_audit
           UNION ALL
           SELECT actor_id, action, guild_id AS target_id, status AS detail, created_at FROM bot_guild_audit
         )
         WHERE actor_id NOT LIKE 'tg:%' AND target_id NOT LIKE 'tg:%' AND target_id != 'global_telegram'
         ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      ).bind(pageSize + 1, page * pageSize),
      env.LLM_USAGE_DB.prepare(
        `SELECT outcome, COUNT(*) AS n FROM ai_jobs WHERE created_at >= ? AND guild_id NOT LIKE 'tg:%' AND outcome IS NOT NULL AND outcome != 'answered' GROUP BY outcome ORDER BY n DESC LIMIT 8`,
      ).bind(dayAgo),
    ]),
  ]);
  const [auditRes, errRes] = batchRes;

  const rows = (auditRes.results as Array<{ actor_id: string; action: string; target_id: string; detail: string; created_at: number }>);
  const hasNext = rows.length > pageSize;
  const visible = rows.slice(0, pageSize).filter(r => options.includeOwnerAudit !== false || !["grant_manager", "revoke_manager", "update_ceiling"].includes(r.action));
  const lines = visible.map(r => {
    const ts = new Date(r.created_at).toISOString().slice(5, 16).replace("T", " ");
    const actorLbl = labels.get(r.actor_id)?.displayName || r.actor_id;
    const targetLbl = r.target_id === GLOBAL_DC || r.target_id === "global"
      ? "Toàn Discord"
      : (labels.get(r.target_id)?.displayName || r.target_id);
    return `• \`${ts}\` · ${actorLbl} → **${translateAuditAction(r.action)}** (${targetLbl})${r.detail ? ` · ${r.detail.slice(0, 40)}` : ""}`;
  });
  const errLines = (errRes.results as Array<{ outcome: string; n: number }>).map(e => `**${translateOutcome(e.outcome)}**: ${e.n}`).join(" · ") || "Không có sự cố trong 24 giờ qua.";

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: `📋 Lịch sử thao tác & Sự cố Discord · Trang ${page + 1}`,
      color: 0x8b5cf6,
      description: lines.join("\n").slice(0, 3500) || "Chưa có lịch sử thao tác nào trên Discord.",
      fields: [
        { name: "Tình trạng sự cố 24 giờ qua (không lưu nội dung chat)", value: errLines },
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
      title: "📢 Gửi thông báo tới Server Discord",
      color: 0x8b5cf6,
      description: isOwnerActor
        ? "Gửi thông báo bảo trì hoặc cập nhật tới **1 server lẻ**, **nhiều server cụ thể** (cách nhau dấu phẩy) hoặc **tất cả server Discord hoạt động (`all`)**.\nLuôn có bước xem trước + xác nhận, tuyệt đối không tag `@everyone/@here`."
        : "Bạn có thể gửi thông báo tới **1 hoặc nhiều server Discord cụ thể** nằm trong phạm vi Chủ bot giao (không hỗ trợ `all`). Luôn cần xem trước + xác nhận.",
    }],
    components: [
      row(button("✍️ Soạn thông báo Discord", `${prefix}:broadcast_open`, 1)),
      tabSelectRow("broadcast", prefix, allowedTabs),
    ],
  };
}

export async function adminPanelView(env: PanelEnv, actorId: string) {
  if (isOwner(env, actorId)) return panelView(env);
  const res = await effectiveManagerCapabilities(env.LLM_USAGE_DB, actorId);
  if (!res) return null;
  const { profile, effective } = res;
  const allowedTabs = new Set<PanelTab>(["overview"]);
  if (
    effective.has("view_servers")
    || effective.has("manage_guild_ai")
    || effective.has("manage_guild_memory")
    || effective.has("manage_ai_features")
    || effective.has("manage_quota_policy")
  ) allowedTabs.add("servers");
  if (effective.has("view_audit_logs")) allowedTabs.add("audit");
  if (effective.has("send_announcement")) allowedTabs.add("broadcast");

  const actionButtons: Array<Record<string, unknown>> = [
    button("Làm mới", "admin-panel:refresh", 1),
  ];
  if (effective.has("emergency_pause_global")) {
    actionButtons.push(button("⏸️ Dừng khẩn cấp AI Discord", "ai-control:open", 4));
  }
  if (effective.has("clean_bot_messages")) {
    actionButtons.push(button("🧹 Dọn tin của bot", "admin-panel:clean_open", 2));
  }

  return {
    allowed_mentions: mentions,
    embeds: [{
      title: "🛡️ Yuuka · Bảng Quản Trị Viên Discord",
      color: 0x6366f1,
      description: `Mức quyền: **${PRESET_LABELS[profile.preset]}** · Phạm vi: **${formatScopesShort(profile.allowedScopes)}** · Quyền hiệu lực: **${effective.size}/${DISCORD_CAPABILITIES.length}**`,
      fields: [
        {
          name: "Các quyền Chủ bot đã mở cho bạn",
          value: [...effective].map(c => `✅ ${CAPABILITY_LABELS[c]}`).join("\n").slice(0, 1024) || "Quyền cơ bản (nhắn riêng, miễn lượt hỏi, xem trạng thái).",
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

  if (pending.action === "dc_ai_toggle") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được bật/tắt AI Discord.");
    const nextAi = data.ai_enabled === 0 ? 0 : 1;
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(GLOBAL_DC),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET ai_enabled = ?, version = version + 1 WHERE scope_id = ?").bind(nextAi, GLOBAL_DC),
    ]);
    await audit("global_ai_toggle", GLOBAL_DC, nextAi ? "Bật AI Discord" : "Tạm dừng AI Discord");
    return response({ ...await panelView(env), content: `Đã ${nextAi ? "BẬT LẠI" : "TẠM DỪNG"} AI trên toàn bộ Discord (Telegram không bị ảnh hưởng).`, flags: 64 });
  }

  if (pending.action === "update_manager_perms") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được sửa quyền quản trị viên.");
    if (!validDiscordId(pending.target_id)) return notice("Chỉ chỉnh được quản trị viên Discord tại đây.");
    const existing = await getManagerProfile(env.LLM_USAGE_DB, pending.target_id);
    if (!existing) return notice(`Quản trị viên \`${pending.target_id}\` đã bị gỡ trước đó.`);
    const caps = sanitizeCapabilities(data.capabilities);
    const preset = inferPreset(new Set(caps));
    const scopes = data.allowedScopes !== undefined
      ? (data.allowedScopes === "*" ? "*" : (Array.isArray(data.allowedScopes) ? data.allowedScopes.filter((x): x is string => typeof x === "string" && validDiscordId(x)) : "*"))
      : existing.allowedScopes;
    const cleanScopes = scopes === "*" || scopes.length ? scopes : "*";
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_manager_profiles(user_id, preset, capabilities, allowed_scopes, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         preset = excluded.preset,
         capabilities = excluded.capabilities,
         allowed_scopes = excluded.allowed_scopes,
         updated_at = excluded.updated_at`,
    ).bind(pending.target_id, preset, JSON.stringify(caps), serializeAllowedScopes(cleanScopes), now).run();
    await audit("update_manager_perms", pending.target_id, `${PRESET_LABELS[preset]} (${caps.length}/${DISCORD_CAPABILITIES.length})`);
    const detail = await renderManagerDetail(env, pending.target_id);
    return response({ ...(detail ?? await renderManagersTab(env)), content: `Đã lưu quyền cho quản trị viên \`${pending.target_id}\` (**${PRESET_LABELS[preset]}**, ${caps.length}/${DISCORD_CAPABILITIES.length} quyền).`, flags: 64 });
  }

  if (pending.action === "update_ceiling") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được sửa giới hạn quyền chung.");
    const caps = sanitizeCapabilities(data.capabilities);
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_global_policy(key, value, updated_by, updated_at) VALUES ('manager_policy_ceiling', ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).bind(JSON.stringify(caps), actor, now).run();
    await audit("update_ceiling", GLOBAL_DC, `${caps.length}/${DISCORD_CAPABILITIES.length} quyền mở`);
    return response({ ...await renderCeilingView(env), content: `Đã cập nhật giới hạn quyền chung cho mọi quản trị viên (${caps.length}/${DISCORD_CAPABILITIES.length} quyền đang mở).`, flags: 64 });
  }

  if (pending.action === "update_global_default") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được sửa cài đặt mặc định.");
    const key = String(data.key ?? "");
    const value = String(data.value ?? "");
    if (!["default_shared_context_mode", "default_vision_enabled", "default_code_file_enabled"].includes(key)) {
      return notice("Cài đặt không hợp lệ.");
    }
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_global_policy(key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).bind(key, value, actor, now).run();
    await audit("update_global_default", GLOBAL_DC, `${key}=${value}`);
    return response({ ...await renderPolicyTab(env), content: "Đã lưu cài đặt mặc định mới cho các server Discord mới.", flags: 64 });
  }

  if (pending.action === "cleanup_stuck") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được gỡ câu hỏi bị kẹt.");
    const res = await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare(
        "UPDATE ai_jobs SET status = 'completed', outcome = 'delivery_exhausted', content = NULL, lease_until = 0, finished_at = ? WHERE guild_id NOT LIKE 'tg:%' AND status IN ('generating','delivering') AND lease_until > 0 AND lease_until < ?",
      ).bind(now, now),
      env.LLM_USAGE_DB.prepare("DELETE FROM ai_conversation_locks WHERE lease_until < ?").bind(now),
    ]);
    await audit("cleanup_stuck", GLOBAL_DC, `Đã gỡ ${res[0].meta.changes} câu hỏi`);
    return response({ ...await renderPolicyTab(env), content: `Đã gỡ ${res[0].meta.changes} câu hỏi bị kẹt trên Discord.`, flags: 64 });
  }

  if (pending.action === "srv_toggle_ai") {
    if (!validDiscordId(pending.target_id)) return notice("Chỉ chỉnh được server Discord tại đây.");
    if (!isOwnerActor && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_guild_ai", pending.target_id)) {
      return notice("Bạn không có quyền bật/tắt AI cho server này.");
    }
    const nextAi = data.ai_enabled === 0 ? 0 : 1;
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET ai_enabled = ?, version = version + 1 WHERE scope_id = ?").bind(nextAi, pending.target_id),
    ]);
    await audit("srv_toggle_ai", pending.target_id, nextAi ? "Bật" : "Tắt");
    return notice(`Đã ${nextAi ? "BẬT" : "TẠM DỪNG"} AI cho server \`${pending.target_id}\`.`);
  }

  if (pending.action === "srv_features") {
    if (!validDiscordId(pending.target_id)) return notice("Chỉ chỉnh được server Discord tại đây.");
    const feat = String(data.feat ?? "");
    const needCap: ManagerCapability = (feat === "mem" || feat === "shared") ? "manage_guild_memory" : "manage_ai_features";
    const allowed = isOwnerActor
      || await hasCapability(env, env.LLM_USAGE_DB, actor, needCap, pending.target_id)
      || ((feat === "nlmod" || feat === "antispam") && await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_guild_ai", pending.target_id));
    if (!allowed) {
      return notice("Bạn chưa được cấp quyền chỉnh tính năng này cho server.");
    }
    const colMap: Record<string, [string, unknown, string]> = {
      mem: ["memory_enabled", data.value === 1 ? 1 : 0, data.value === 1 ? "Trí nhớ:Bật" : "Trí nhớ:Tắt"],
      shared: ["shared_context_mode", data.value === "reply_and_thread" ? "reply_and_thread" : "off", data.value === "reply_and_thread" ? "Nhiều người:Bật" : "Nhiều người:Tắt"],
      vision: ["vision_enabled", data.value === 0 ? 0 : 1, data.value === 0 ? "Đọc ảnh:Tắt" : "Đọc ảnh:Bật"],
      code: ["code_file_enabled", data.value === 0 ? 0 : 1, data.value === 0 ? "Tệp code:Tắt" : "Tệp code:Bật"],
      nlmod: ["nl_moderation_enabled", data.value === 1 ? 1 : 0, data.value === 1 ? "AI Quản trị:Bật" : "AI Quản trị:Tắt"],
      antispam: ["antispam_enabled", data.value === 1 ? 1 : 0, data.value === 1 ? "Anti-Spam:Bật" : "Anti-Spam:Tắt"],
    };
    const entry = colMap[feat];
    if (!entry) return notice("Tính năng không hợp lệ.");
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare(`UPDATE bot_ai_settings SET ${entry[0]} = ?, version = version + 1 WHERE scope_id = ?`).bind(entry[1], pending.target_id),
    ]);
    await audit("srv_features", pending.target_id, entry[2]);
    return notice(`Đã cập nhật server \`${pending.target_id}\`: **${entry[2]}**.`);
  }

  if (pending.action === "srv_quota") {
    if (!validDiscordId(pending.target_id)) return notice("Chỉ chỉnh được server Discord tại đây.");
    if (!isOwnerActor && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_quota_policy", pending.target_id)) {
      return notice("Bạn không có quyền đổi hạn mức ngày cho server này.");
    }
    const quota = Number(data.quota);
    if (!Number.isInteger(quota) || quota < 1 || quota > DAILY_REQUEST_LIMIT) {
      return notice(`Hạn mức phải là số nguyên từ 1 đến ${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")}.`);
    }
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET daily_quota_override = ?, version = version + 1 WHERE scope_id = ?").bind(quota, pending.target_id),
    ]);
    await audit("srv_quota", pending.target_id, `${quota} lượt/ngày`);
    return notice(`Đã đặt giới hạn cho server \`${pending.target_id}\` thành **${quota.toLocaleString("vi-VN")}** lượt hỏi/ngày.`);
  }

  if (pending.action === "srv_block") {
    if (!isOwnerActor) return notice("Chỉ chủ bot được chặn hoặc bỏ chặn server.");
    if (!validDiscordId(pending.target_id)) return notice("Chỉ chỉnh được server Discord tại đây.");
    const nextBlocked = data.blocked === 1 ? 1 : 0;
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET blocked = ?, version = version + 1 WHERE scope_id = ?").bind(nextBlocked, pending.target_id),
    ]);
    await audit(nextBlocked ? "block_guild" : "unblock_guild", pending.target_id);
    return notice(`Đã ${nextBlocked ? "CHẶN" : "BỎ CHẶN"} server \`${pending.target_id}\`.`);
  }

  if (pending.action === "broadcast") {
    const mode = data.mode === "all" ? "all" : "selected";
    const styleKey = (typeof data.style === "string" && data.style in ANNOUNCEMENT_STYLES ? data.style : "info") as AnnouncementStyle;
    const rawTitle = String(data.title ?? "").trim().slice(0, 160);
    const title = rawTitle ? `${ANNOUNCEMENT_STYLES[styleKey].prefix} · ${rawTitle}` : ANNOUNCEMENT_STYLES[styleKey].prefix;
    const body = String(data.body ?? "").slice(0, 2000);
    if (!body) return notice("Nội dung thông báo trống.");

    let targets: string[] = [];
    if (mode === "all") {
      if (!isOwnerActor) return notice("Chỉ chủ bot được gửi thông báo tới tất cả server Discord.");
      const cutoff = now - 48 * 60 * 60_000;
      const rows = await env.LLM_USAGE_DB.prepare(
        "SELECT DISTINCT guild_id FROM ai_jobs WHERE created_at >= ? AND guild_id NOT LIKE 'dm:%' AND guild_id NOT LIKE 'tg:%' LIMIT 30",
      ).bind(cutoff).all<{ guild_id: string }>();
      targets = rows.results.map(r => r.guild_id).filter(validDiscordId);
    } else {
      const rawTargets = Array.isArray(data.targets) ? data.targets : [String(data.target ?? "")];
      targets = rawTargets.filter((x): x is string => typeof x === "string" && validDiscordId(x)).slice(0, 25);
      if (!targets.length) return notice("Chưa có server Discord hợp lệ để gửi.");
      for (const t of targets) {
        if (!isOwnerActor && !await hasCapability(env, env.LLM_USAGE_DB, actor, "send_announcement", t)) {
          return notice(`Bạn không có quyền gửi thông báo tới server \`${t}\`.`);
        }
      }
    }

    let sent = 0, failed = 0;
    for (const dest of targets) {
      const r = await sendGuildAnnouncement(dest, title, body, env.DISCORD_BOT_TOKEN, fetcher);
      if (r.sent) sent += 1;
      else failed += 1;
    }
    const auditTarget = mode === "all" ? "all" : (targets.length === 1 ? targets[0] : `multi:${targets.length}`);
    await audit("broadcast", auditTarget, `Thành công ${sent}/${targets.length}`);
    return notice(`Đã gửi thông báo tới **${sent}/${targets.length}** server Discord${failed ? ` (lỗi: ${failed})` : ""}. Không tag @everyone.`);
  }

  if (pending.action === "clean_bot") {
    const channelId = String(data.channelId ?? "");
    const amount = Number(data.amount ?? 10);
    if (!validDiscordId(channelId)) return notice("ID kênh Discord không hợp lệ.");
    if (!isOwnerActor && !await hasCapability(env, env.LLM_USAGE_DB, actor, "clean_bot_messages")) {
      return notice("Bạn không có quyền dọn tin nhắn của bot.");
    }
    const result = await cleanBotMessages(channelId, amount, env.DISCORD_BOT_TOKEN, fetcher);
    await audit("clean_bot_messages", channelId, `Đã xóa ${result.deleted} tin`);
    return notice(`Đã xóa **${result.deleted}** tin nhắn của bot trong kênh \`${channelId}\` (quét ${result.scanned} tin gần nhất).`);
  }

  return notice("Thao tác không được hỗ trợ.");
}

function buildBroadcastModal(prefix: "panel" | "admin-panel", owner: boolean, prefillTarget = "") {
  return {
    custom_id: `${prefix}:broadcast_modal`,
    title: "Soạn thông báo tới Server Discord",
    components: [
      {
        type: 1,
        components: [{
          type: 4,
          custom_id: "target",
          label: owner ? "Server nhận: 'all' hoặc 1/nhiều Server ID" : "Server nhận: 1 hoặc nhiều Server ID được giao",
          style: 1,
          ...(prefillTarget ? { value: prefillTarget } : {}),
          placeholder: owner ? "all hoặc 1234567890, 9876543210" : "1234567890",
          required: true,
          max_length: 250,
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
          label: "Nội dung thông báo (không tự tag @everyone)",
          style: 2,
          required: true,
          max_length: 1500,
        }],
      },
    ],
  };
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

  if (!isDM || interaction.member || !validDiscordId(actor)) {
    return notice("Control panel chỉ dành cho chủ bot, trong DM. Quản trị viên không được tự cấp/thu hồi quyền.");
  }

  const owner = isOwner(env, actor);
  if (!isAdminPanel && !owner) {
    return notice("Control panel chỉ dành cho chủ bot, trong DM. Quản trị viên không được tự cấp/thu hồi quyền.");
  }

  let managerInfo: { profile: Awaited<ReturnType<typeof getManagerProfile>> & {}; effective: Set<ManagerCapability> } | null = null;
  let allowedTabs: Set<PanelTab> | undefined;
  if (!owner) {
    const res = await effectiveManagerCapabilities(env.LLM_USAGE_DB, actor);
    if (!res) return notice("Bảng quản lý chỉ dành cho chủ bot và quản trị viên được chủ bot chỉ định.");
    managerInfo = res;
    allowedTabs = new Set<PanelTab>(["overview"]);
    if (
      res.effective.has("view_servers")
      || res.effective.has("manage_guild_ai")
      || res.effective.has("manage_guild_memory")
      || res.effective.has("manage_ai_features")
      || res.effective.has("manage_quota_policy")
    ) allowedTabs.add("servers");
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
      return view ? response({ ...view, flags: 64 }) : notice("Bạn chưa được cấp quyền quản trị viên.");
    }

    // --- Independent Discord AI Pause/Resume (Owner-only) ---
    if (owner && interaction.type === 3 && id === "panel:dc_ai_toggle") {
      const cur = await env.LLM_USAGE_DB.prepare("SELECT ai_enabled FROM bot_ai_settings WHERE scope_id = ?").bind(GLOBAL_DC).first<{ ai_enabled: number }>();
      const nextAi = cur?.ai_enabled === 0 ? 1 : 0;
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "dc_ai_toggle", GLOBAL_DC, { ai_enabled: nextAi });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận ${nextAi ? "BẬT LẠI" : "TẠM DỪNG"} AI trên toàn bộ **Discord**? (Telegram không bị ảnh hưởng.)`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, nextAi ? 3 : 4), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }

    // --- Tab Selector & Back shortcut ---
    if (interaction.type === 3 && id === "panel:tab_back:managers" && owner) {
      return response({ ...await renderManagersTab(env), flags: 64 });
    }
    if (interaction.type === 3 && (id === "panel:tab" || id === "admin-panel:tab")) {
      const tab = interaction.data?.values?.[0] as PanelTab | undefined;
      if (!tab || (allowedTabs && !allowedTabs.has(tab))) return notice("Chủ bot chưa mở quyền truy cập mục này cho bạn.");
      if (tab === "overview") return response({ ...(owner ? await panelView(env) : await adminPanelView(env, actor)), flags: 64 });
      if (tab === "managers") return owner ? response({ ...await renderManagersTab(env), flags: 64 }) : notice("Chỉ chủ bot được quản lý đội ngũ quản trị viên.");
      if (tab === "servers") {
        return response({
          ...await renderServersTab(env, { prefix, allowedScopes: managerInfo?.profile.allowedScopes, allowedTabs }),
          flags: 64,
        });
      }
      if (tab === "policy") return owner ? response({ ...await renderPolicyTab(env), flags: 64 }) : notice("Chỉ chủ bot được sửa cài đặt chung.");
      if (tab === "audit") {
        return response({
          ...await renderAuditTab(env, { prefix, allowedTabs, includeOwnerAudit: owner }),
          flags: 64,
        });
      }
      if (tab === "broadcast") return response({ ...renderBroadcastTab(owner, prefix, allowedTabs), flags: 64 });
      return notice("Mục không hợp lệ.");
    }

    // --- Original Grant / Revoke flow (strictly Owner-only, backward-compatible custom_ids) ---
    if (interaction.type === 3 && (id === "panel:grant" || id === "panel:revoke")) {
      return response({
        custom_id: `${id}-modal`,
        title: id === "panel:grant" ? "Thêm quản trị viên Discord" : "Gỡ quản trị viên Discord",
        components: [{
          type: 1,
          components: [{
            type: 4,
            custom_id: "target",
            label: "Discord User ID (chỉ số, không phải tên role)",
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
      if (!target || !validDiscordId(target) || isOwner(env, target)) return notice("ID không hợp lệ hoặc là chủ bot. Không thể thay quyền chủ bot từ panel.");
      const action = id === "panel:grant-modal" ? "grant" : "revoke";
      const nonce = pendingNonce(), now = Date.now();
      await env.LLM_USAGE_DB.batch([
        env.LLM_USAGE_DB.prepare("DELETE FROM bot_panel_confirmations WHERE expires_at <= ?").bind(now),
        env.LLM_USAGE_DB.prepare("INSERT INTO bot_panel_confirmations(nonce, actor_id, action, target_id, expires_at) VALUES (?, ?, ?, ?, ?)")
          .bind(nonce, actor, action, target, now + CONFIRMATION_TTL_MS),
      ]);
      return response({
        content: `Xác nhận ${action === "grant" ? "THÊM" : "GỠ"} quyền quản trị viên Discord cho user ID ${target}? Sau khi thêm, bạn có thể chọn chi tiết từng quyền và server cho người này ở mục Quản trị viên.`,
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

    // --- Manager Detail, Friendly Label & Granular Permission Editing (Owner-only, Discord-only) ---
    if (owner && interaction.type === 3 && id === "panel:mgr_select") {
      const targetId = interaction.data?.values?.[0] ?? "";
      if (!validDiscordId(targetId)) return notice("Chỉ xem được quản trị viên Discord tại đây.");
      const detail = await renderManagerDetail(env, targetId);
      return detail ? response({ ...detail, flags: 64 }) : notice("Không tìm thấy quản trị viên này.");
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:mgr_label:")) {
      const targetId = id.slice("panel:mgr_label:".length);
      if (!validDiscordId(targetId)) return notice("ID không hợp lệ.");
      const labels = await loadDirectoryLabels(env.LLM_USAGE_DB, "discord", "manager");
      const cur = labels.get(targetId);
      return response({
        custom_id: `panel:mgr_label_modal:${targetId}`,
        title: "Đặt tên gợi nhớ & ghi chú",
        components: [
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: "display_name",
              label: "Tên gợi nhớ (ví dụ: Minh - Phụ trách hỗ trợ)",
              style: 1,
              value: cur?.displayName ?? "",
              required: false,
              max_length: 60,
            }],
          },
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: "note",
              label: "Ghi chú thêm (tuỳ chọn)",
              style: 2,
              value: cur?.note ?? "",
              required: false,
              max_length: 160,
            }],
          },
        ],
      }, 9);
    }
    if (owner && interaction.type === 5 && id.startsWith("panel:mgr_label_modal:")) {
      const targetId = id.slice("panel:mgr_label_modal:".length);
      if (!validDiscordId(targetId)) return notice("ID không hợp lệ.");
      const displayName = cleanLabelText(modalField(interaction, "display_name"), 60);
      const note = cleanLabelText(modalField(interaction, "note"), 160);
      await upsertDirectoryLabel(env.LLM_USAGE_DB, {
        entityId: targetId,
        platform: "discord",
        kind: "manager",
        displayName,
        note,
      });
      await env.LLM_USAGE_DB.prepare(
        "INSERT INTO bot_panel_audit(actor_id, action, target_id, detail, created_at) VALUES (?, 'update_directory_label', ?, ?, ?)",
      ).bind(actor, targetId, displayName.slice(0, 60), Date.now()).run();
      const detail = await renderManagerDetail(env, targetId);
      return response({ ...(detail ?? await renderManagersTab(env)), content: "Đã lưu tên gợi nhớ và ghi chú.", flags: 64 });
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:mgr_preset:")) {
      const match = id.match(/^panel:mgr_preset:(\d{1,20}):(observer|operator|moderator)$/);
      if (!match) return notice("Mức quyền không hợp lệ.");
      const [, targetId, preset] = match;
      const caps = [...MANAGER_PRESETS[preset as Exclude<ManagerPreset, "custom">]];
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "update_manager_perms", targetId, { capabilities: caps });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận đổi mức quyền cho quản trị viên \`${targetId}\` sang **${PRESET_LABELS[preset as Exclude<ManagerPreset, "custom">]}** (${caps.length}/${DISCORD_CAPABILITIES.length} quyền)?`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, 3), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:mgr_caps:")) {
      const targetId = id.slice("panel:mgr_caps:".length);
      if (!validDiscordId(targetId)) return notice("ID không hợp lệ.");
      const caps = sanitizeCapabilities(interaction.data?.values ?? []);
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "update_manager_perms", targetId, { capabilities: caps });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận cập nhật **${caps.length}/${DISCORD_CAPABILITIES.length} quyền** cho quản trị viên \`${targetId}\`?\nQuyền đã chọn: ${caps.map(c => CAPABILITY_LABELS[c]).join(" · ") || "(chỉ nhắn riêng & miễn lượt hỏi)"}`,
        components: [row(button("Xác nhận lưu", `panel:act_confirm:${nonce}`, 3), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:mgr_scope:")) {
      const targetId = id.slice("panel:mgr_scope:".length);
      if (!validDiscordId(targetId)) return notice("ID không hợp lệ.");
      const profile = await getManagerProfile(env.LLM_USAGE_DB, targetId);
      const currentVal = !profile || profile.allowedScopes === "*"
        ? "*"
        : profile.allowedScopes.filter(validDiscordId).join(", ") || "*";
      return response({
        custom_id: `panel:mgr_scope_modal:${targetId}`,
        title: "Server Discord được quản lý",
        components: [{
          type: 1,
          components: [{
            type: 4,
            custom_id: "scopes",
            label: "* = tất cả server Discord, hoặc nhập Server ID",
            style: 2,
            value: currentVal,
            placeholder: "* hoặc 1234567890, 9876543210",
            required: true,
            max_length: 550,
          }],
        }],
      }, 9);
    }
    if (owner && interaction.type === 5 && id.startsWith("panel:mgr_scope_modal:")) {
      const targetId = id.slice("panel:mgr_scope_modal:".length);
      const profile = await getManagerProfile(env.LLM_USAGE_DB, targetId);
      if (!profile) return notice("Không tìm thấy quản trị viên.");
      const scopes = sanitizeDiscordScopes(modalField(interaction, "scopes"));
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "update_manager_perms", targetId, {
        capabilities: [...profile.capabilities],
        allowedScopes: scopes,
      });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận đặt server được quản lý cho \`${targetId}\` thành **${scopes === "*" ? "Tất cả server Discord (*)" : scopes.join(", ")}**?`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, 3), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:mgr_revoke:")) {
      const targetId = id.slice("panel:mgr_revoke:".length);
      if (!validDiscordId(targetId)) return notice("ID không hợp lệ.");
      const nonce = pendingNonce(), now = Date.now();
      await env.LLM_USAGE_DB.prepare(
        "INSERT INTO bot_panel_confirmations(nonce, actor_id, action, target_id, expires_at) VALUES (?, ?, 'revoke', ?, ?)",
      ).bind(nonce, actor, targetId, now + CONFIRMATION_TTL_MS).run();
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận GỠ toàn bộ quyền quản trị viên Discord cho \`${targetId}\`?`,
        components: [row(button("Xác nhận gỡ", `panel:confirm:${nonce}`, 4), button("Hủy", `panel:cancel:${nonce}`))],
      });
    }

    // --- Policy Ceiling & Global Defaults (Owner-only) ---
    if (owner && interaction.type === 3 && id === "panel:ceiling") {
      return response({ ...await renderCeilingView(env), flags: 64 });
    }
    if (owner && interaction.type === 3 && id === "panel:ceiling_set") {
      const caps = sanitizeCapabilities(interaction.data?.values ?? []);
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "update_ceiling", GLOBAL_DC, { capabilities: caps });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận đặt giới hạn quyền chung cho mọi quản trị viên: mở **${caps.length}/${DISCORD_CAPABILITIES.length}** quyền?`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, 4), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:pol_toggle:")) {
      const key = id.slice("panel:pol_toggle:".length);
      const defaults = await getGlobalDefaults(env.LLM_USAGE_DB);
      const map: Record<string, [string, string]> = {
        default_shared_context_mode: [defaults.sharedContextMode === "reply_and_thread" ? "off" : "reply_and_thread", "Mặc định hiểu nhiều người chat"],
        default_vision_enabled: [defaults.visionEnabled ? "0" : "1", "Mặc định đọc hình ảnh"],
        default_code_file_enabled: [defaults.codeFileEnabled ? "0" : "1", "Mặc định gửi code thành tệp"],
      };
      const entry = map[key];
      if (!entry) return notice("Cài đặt không hợp lệ.");
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "update_global_default", key, { key, value: entry[0] });
      const nextText = entry[0] === "1" || entry[0] === "reply_and_thread" ? "BẬT" : "TẮT";
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận đổi **${entry[1]}** sang **${nextText}**?`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, 3), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id === "panel:cleanup_stuck") {
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "cleanup_stuck", GLOBAL_DC, {});
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: "Xác nhận gỡ các câu hỏi bị kẹt trên Discord? Không ảnh hưởng hạn mức hay lịch sử.",
        components: [row(button("Xác nhận gỡ", `panel:act_confirm:${nonce}`, 4), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }

    // --- Discord Servers Inventory & Deep Per-Server Actions (Owner + Scoped Managers) ---
    if (interaction.type === 3 && /^(?:panel|admin-panel):srv_filter:(all|active|paused):(\d{1,5})$/.test(id)) {
      const [, , filter, pageStr] = id.match(/^(panel|admin-panel):srv_filter:(all|active|paused):(\d{1,5})$/)!;
      if (!owner && !allowedTabs?.has("servers")) return notice("Bạn chưa được cấp quyền xem danh sách server.");
      return response({
        ...await renderServersTab(env, {
          filter: filter as "all" | "active" | "paused",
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
      if (!validDiscordId(scopeId)) return notice("Server Discord không hợp lệ.");
      if (!owner && !scopeAllowed(managerInfo!.profile.allowedScopes, scopeId)) return notice("Server này không nằm trong phạm vi quản lý của bạn.");
      const [canAi, canMemory, canFeatures, canQuota, canAnnounce] = await Promise.all([
        hasCapability(env, env.LLM_USAGE_DB, actor, "manage_guild_ai", scopeId),
        hasCapability(env, env.LLM_USAGE_DB, actor, "manage_guild_memory", scopeId),
        hasCapability(env, env.LLM_USAGE_DB, actor, "manage_ai_features", scopeId),
        hasCapability(env, env.LLM_USAGE_DB, actor, "manage_quota_policy", scopeId),
        hasCapability(env, env.LLM_USAGE_DB, actor, "send_announcement", scopeId),
      ]);
      return response({
        ...await renderServerDetail(env, scopeId, { isOwnerActor: owner, canAi, canMemory, canFeatures, canQuota, canAnnounce, prefix, allowedTabs }),
        flags: 64,
      });
    }
    if (interaction.type === 3 && /^(?:panel|admin-panel):srv_label:/.test(id)) {
      const scopeId = id.replace(/^(?:panel|admin-panel):srv_label:/, "");
      if (!validDiscordId(scopeId)) return notice("Server không hợp lệ.");
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_guild_ai", scopeId)) return notice("Bạn không có quyền đổi tên gợi nhớ server này.");
      const labels = await loadDirectoryLabels(env.LLM_USAGE_DB, "discord", "scope");
      const cur = labels.get(scopeId);
      return response({
        custom_id: `${prefix}:srv_label_modal:${scopeId}`,
        title: "Đặt tên gợi nhớ & ghi chú server",
        components: [
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: "display_name",
              label: "Tên server gợi nhớ",
              style: 1,
              value: cur?.displayName ?? "",
              required: false,
              max_length: 60,
            }],
          },
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: "note",
              label: "Ghi chú thêm (tuỳ chọn)",
              style: 2,
              value: cur?.note ?? "",
              required: false,
              max_length: 160,
            }],
          },
        ],
      }, 9);
    }
    if (interaction.type === 5 && /^(?:panel|admin-panel):srv_label_modal:/.test(id)) {
      const scopeId = id.replace(/^(?:panel|admin-panel):srv_label_modal:/, "");
      if (!validDiscordId(scopeId)) return notice("Server không hợp lệ.");
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_guild_ai", scopeId)) return notice("Bạn không có quyền đổi tên gợi nhớ server này.");
      const displayName = cleanLabelText(modalField(interaction, "display_name"), 60);
      const note = cleanLabelText(modalField(interaction, "note"), 160);
      await upsertDirectoryLabel(env.LLM_USAGE_DB, {
        entityId: scopeId,
        platform: "discord",
        kind: "scope",
        displayName,
        note,
      });
      await env.LLM_USAGE_DB.prepare(
        "INSERT INTO bot_panel_audit(actor_id, action, target_id, detail, created_at) VALUES (?, 'update_directory_label', ?, ?, ?)",
      ).bind(actor, scopeId, displayName.slice(0, 60), Date.now()).run();
      return notice(`Đã lưu tên gợi nhớ cho server \`${scopeId}\`.`);
    }
    if (interaction.type === 3 && /^(?:panel|admin-panel):srv_toggle_ai:/.test(id)) {
      const scopeId = id.replace(/^(?:panel|admin-panel):srv_toggle_ai:/, "");
      if (!validDiscordId(scopeId)) return notice("Server không hợp lệ.");
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_guild_ai", scopeId)) return notice("Bạn không có quyền bật/tắt AI server này.");
      const cur = await env.LLM_USAGE_DB.prepare("SELECT ai_enabled FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId).first<{ ai_enabled: number }>();
      const nextAi = cur?.ai_enabled === 0 ? 1 : 0;
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "srv_toggle_ai", scopeId, { ai_enabled: nextAi });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận ${nextAi ? "BẬT LẠI" : "TẠM DỪNG"} AI cho server \`${scopeId}\`?`,
        components: [row(button("Xác nhận", `${prefix}:act_confirm:${nonce}`, nextAi ? 3 : 4), button("Hủy", `${prefix}:act_cancel:${nonce}`))],
      });
    }
    if (interaction.type === 3 && /^(?:panel|admin-panel):srv_feat:(mem|shared|vision|code|nlmod|antispam):(\d{1,20})$/.test(id)) {
      const m = id.match(/^(?:panel|admin-panel):srv_feat:(mem|shared|vision|code|nlmod|antispam):(\d{1,20})$/)!;
      const [, feat, scopeId] = m;
      const needCap: ManagerCapability = (feat === "mem" || feat === "shared") ? "manage_guild_memory" : "manage_ai_features";
      const allowed = owner
        || await hasCapability(env, env.LLM_USAGE_DB, actor, needCap, scopeId)
        || ((feat === "nlmod" || feat === "antispam") && await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_guild_ai", scopeId));
      if (!allowed) {
        return notice("Bạn chưa được cấp quyền chỉnh tính năng này cho server.");
      }
      const cur = await env.LLM_USAGE_DB.prepare(
        "SELECT memory_enabled, shared_context_mode, vision_enabled, code_file_enabled, nl_moderation_enabled, antispam_enabled FROM bot_ai_settings WHERE scope_id = ?",
      ).bind(scopeId).first<{ memory_enabled?: number; shared_context_mode?: string; vision_enabled?: number; code_file_enabled?: number; nl_moderation_enabled?: number; antispam_enabled?: number }>();
      let nextVal: unknown;
      let label: string;
      if (feat === "mem") { nextVal = cur?.memory_enabled === 1 ? 0 : 1; label = nextVal ? "BẬT trí nhớ 24h" : "TẮT trí nhớ 24h"; }
      else if (feat === "shared") { nextVal = cur?.shared_context_mode === "reply_and_thread" ? "off" : "reply_and_thread"; label = nextVal === "reply_and_thread" ? "BẬT hiểu nhiều người chat" : "TẮT hiểu nhiều người chat"; }
      else if (feat === "vision") { nextVal = cur?.vision_enabled === 0 ? 1 : 0; label = nextVal ? "BẬT đọc hình ảnh" : "TẮT đọc hình ảnh"; }
      else if (feat === "code") { nextVal = cur?.code_file_enabled === 0 ? 1 : 0; label = nextVal ? "BẬT tự gửi tệp code" : "TẮT tự gửi tệp code"; }
      else if (feat === "nlmod") { nextVal = cur?.nl_moderation_enabled === 1 ? 0 : 1; label = nextVal ? "BẬT AI Quản trị (ngôn ngữ tự nhiên)" : "TẮT AI Quản trị (ngôn ngữ tự nhiên)"; }
      else { nextVal = cur?.antispam_enabled === 1 ? 0 : 1; label = nextVal ? "BẬT Anti-Spam tự động" : "TẮT Anti-Spam tự động"; }
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "srv_features", scopeId, { feat, value: nextVal });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận **${label}** cho server \`${scopeId}\`?`,
        components: [row(button("Xác nhận", `${prefix}:act_confirm:${nonce}`, 3), button("Hủy", `${prefix}:act_cancel:${nonce}`))],
      });
    }
    if (interaction.type === 3 && /^(?:panel|admin-panel):srv_announce:(\d{1,20})$/.test(id)) {
      const scopeId = id.split(":")[2];
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "send_announcement", scopeId)) {
        return notice("Bạn không có quyền gửi thông báo tới server này.");
      }
      return response(buildBroadcastModal(prefix, owner, scopeId), 9);
    }
    if (interaction.type === 3 && /^(?:panel|admin-panel):srv_quota:/.test(id)) {
      const scopeId = id.replace(/^(?:panel|admin-panel):srv_quota:/, "");
      if (!validDiscordId(scopeId)) return notice("Server không hợp lệ.");
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_quota_policy", scopeId)) return notice("Bạn không có quyền đổi hạn mức ngày cho server này.");
      return response({
        custom_id: `${prefix}:srv_quota_modal:${scopeId}`,
        title: "Đặt giới hạn lượt hỏi mỗi ngày",
        components: [{
          type: 1,
          components: [{
            type: 4,
            custom_id: "quota",
            label: `Số lượt hỏi/ngày (1 đến ${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")})`,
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
      if (!validDiscordId(scopeId)) return notice("Server không hợp lệ.");
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "manage_quota_policy", scopeId)) return notice("Bạn không có quyền đổi hạn mức ngày cho server này.");
      const quota = Number(modalField(interaction, "quota"));
      if (!Number.isInteger(quota) || quota < 1 || quota > DAILY_REQUEST_LIMIT) {
        return notice(`Nhập số nguyên hợp lệ từ 1 đến ${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")}.`);
      }
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "srv_quota", scopeId, { quota });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận đặt giới hạn cho server \`${scopeId}\` thành **${quota.toLocaleString("vi-VN")}** lượt hỏi/ngày?`,
        components: [row(button("Xác nhận", `${prefix}:act_confirm:${nonce}`, 3), button("Hủy", `${prefix}:act_cancel:${nonce}`))],
      });
    }
    if (owner && interaction.type === 3 && id.startsWith("panel:srv_block:")) {
      const scopeId = id.slice("panel:srv_block:".length);
      if (!validDiscordId(scopeId)) return notice("Server không hợp lệ.");
      const cur = await env.LLM_USAGE_DB.prepare("SELECT blocked FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId).first<{ blocked: number }>();
      const nextBlocked = cur?.blocked === 1 ? 0 : 1;
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "srv_block", scopeId, { blocked: nextBlocked });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận ${nextBlocked ? "CHẶN HOÀN TOÀN" : "BỎ CHẶN"} server \`${scopeId}\`?`,
        components: [row(button("Xác nhận", `panel:act_confirm:${nonce}`, nextBlocked ? 4 : 3), button("Hủy", `panel:act_cancel:${nonce}`))],
      });
    }

    // --- Audit Pagination ---
    if (interaction.type === 3 && /^(?:panel|admin-panel):audit:(\d{1,5})$/.test(id)) {
      const page = Number(id.split(":")[2]);
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "view_audit_logs")) return notice("Bạn không có quyền xem lịch sử.");
      return response({ ...await renderAuditTab(env, { page, prefix, allowedTabs, includeOwnerAudit: owner }), flags: 64 });
    }

    // --- Discord-Only Broadcast Flow (Single Server, Multi-Server, or All Active Discord Servers) ---
    if (interaction.type === 3 && (id === "panel:broadcast_open" || id === "admin-panel:broadcast_open")) {
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "send_announcement")) return notice("Bạn không có quyền gửi thông báo.");
      return response(buildBroadcastModal(prefix, owner), 9);
    }
    if (interaction.type === 5 && (id === "panel:broadcast_modal" || id === "admin-panel:broadcast_modal")) {
      const rawTarget = modalField(interaction, "target");
      const title = modalField(interaction, "title");
      const body = modalField(interaction, "body");
      if (!title || !body) return notice("Tiêu đề và nội dung không được để trống.");

      if (rawTarget.toLowerCase() === "all") {
        if (!owner) return notice("Chỉ chủ bot được gửi thông báo tới tất cả server (`all`).");
        const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "broadcast", "all", { mode: "all", target: "all", title, body });
        return response({
          flags: 64,
          allowed_mentions: mentions,
          embeds: [{
            title: "📢 Xem trước thông báo → TẤT CẢ server Discord hoạt động 48 giờ",
            color: 0xf59e0b,
            fields: [{ name: title, value: body.slice(0, 1024) }],
          }],
          components: [row(button("Xác nhận gửi (2 phút)", `${prefix}:act_confirm:${nonce}`, 4), button("Hủy", `${prefix}:act_cancel:${nonce}`))],
        });
      }

      const targets = [...new Set(rawTarget.split(/[\s,]+/).filter(Boolean))];
      if (!targets.length || targets.length > 25 || !targets.every(validDiscordId)) {
        return notice("Đích không hợp lệ. Chỉ nhập Server ID Discord (chỉ gồm số, cách nhau dấu phẩy) hoặc `all`.");
      }
      for (const t of targets) {
        if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "send_announcement", t)) {
          return notice(`Bạn không có quyền gửi thông báo tới server \`${t}\`.`);
        }
      }
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "broadcast", targets.length === 1 ? targets[0] : `multi:${targets.length}`, {
        mode: "selected",
        targets,
        title,
        body,
      });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        embeds: [{
          title: `📢 Xem trước thông báo → ${targets.length === 1 ? `Server ${targets[0]}` : `${targets.length} server Discord đã chọn`}`,
          color: 0xf59e0b,
          fields: [{ name: title, value: body.slice(0, 1024) }],
        }],
        components: [row(button("Xác nhận gửi (2 phút)", `${prefix}:act_confirm:${nonce}`, 4), button("Hủy", `${prefix}:act_cancel:${nonce}`))],
      });
    }

    // --- Clean Bot Messages (from Manager/Owner Panel) ---
    if (interaction.type === 3 && id === "admin-panel:clean_open") {
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "clean_bot_messages")) return notice("Bạn không có quyền dọn tin nhắn của bot.");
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
      if (!owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "clean_bot_messages")) return notice("Bạn không có quyền dọn tin nhắn của bot.");
      const channelId = modalField(interaction, "channel");
      const amount = Number(modalField(interaction, "amount"));
      if (!validDiscordId(channelId) || !Number.isInteger(amount) || amount < 1 || amount > 50) {
        return notice("ID kênh phải là số hợp lệ và số lượng từ 1 đến 50.");
      }
      const nonce = await createPanelAction(env.LLM_USAGE_DB, actor, "clean_bot", channelId, { channelId, amount });
      return response({
        flags: 64,
        allowed_mentions: mentions,
        content: `Xác nhận xóa tối đa **${amount}** tin nhắn do chính bot gửi trong kênh \`${channelId}\`? (Không chạm tới tin nhắn của thành viên.)`,
        components: [row(button("Xác nhận xóa", `${prefix}:act_confirm:${nonce}`, 4), button("Hủy", `${prefix}:act_cancel:${nonce}`))],
      });
    }

    return notice("Thao tác panel không hợp lệ hoặc đã cũ. Mở lại /panel.");
  } catch {
    return notice("Panel gặp lỗi cơ sở dữ liệu/hiển thị. Chưa xác định được trạng thái thao tác; mở lại /panel để kiểm tra trước khi thử lại.");
  }
}
