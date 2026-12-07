import { getGlobalDefaults, type SharedContextMode } from "./bot-settings";
import { Conversations } from "./conversations";
import { sendGuildAnnouncement } from "./discord-rest";
import type { Env } from "./llm-queue";
import {
  CAPABILITY_LABELS,
  effectiveManagerCapabilities,
  getManagerPolicyCeiling,
  getManagerProfile,
  inferPreset,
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
import { DAILY_REQUEST_LIMIT, vietnamDate } from "./request-budget";
import { sendTelegramChunk, telegramOwnerIds } from "./telegram";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const CONFIRM_TTL_MS = 120_000;
const SETTINGS_DRAFT_TTL_MS = 15 * 60_000;
const GLOBAL = "global";

type TgTab = "ov" | "mg" | "sv" | "po" | "au" | "bc" | "dc";
type TgButton = { text: string; callback_data: string };
export interface TgRenderedView {
  text: string;
  replyMarkup?: { inline_keyboard: TgButton[][] };
}

const tgManagerKey = (userId: string): string => `tg:${userId}`;
const validScopeId = (s: string): boolean => /^(?:\d{1,20}|tg:-?\d{1,20})$/.test(s);
const validManagerId = (s: string): boolean => /^(?:tg:)?\d{1,20}$/.test(s);
const tgUserId = (s: string): boolean => /^\d{1,20}$/.test(s);
const nonceHex = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");

const PRESET_CODES: Record<string, Exclude<ManagerPreset, "custom">> = {
  o: "observer",
  p: "operator",
  m: "moderator",
};

const CAP_SHORT_LABELS: Record<ManagerCapability, string> = {
  view_dashboard: "Dashboard",
  view_servers: "Ds Nhóm",
  view_audit_logs: "Audit",
  manage_guild_ai: "AI Nhóm",
  manage_guild_memory: "Memory",
  manage_ai_features: "Vision/File",
  manage_quota_policy: "Quota",
  use_moderation: "Moderate",
  use_automod: "AutoMod",
  clean_bot_messages: "Clean Bot",
  send_announcement: "Broadcast",
  emergency_pause_global: "Pause Global",
};

export async function telegramApiJson<T = Record<string, unknown>>(
  token: string,
  method: string,
  payload: Record<string, unknown>,
  fetcher: typeof fetch,
): Promise<{ ok: boolean; result?: T; description?: string; status: number }> {
  const res = await fetcher(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  try {
    const data = await res.json() as { ok?: boolean; result?: T; description?: string };
    return { ok: Boolean(res.ok && data?.ok), result: data?.result, description: data?.description, status: res.status };
  } catch {
    return { ok: false, status: res.status };
  }
}

export async function renderOrEditTelegram(
  token: string,
  chatId: string,
  view: TgRenderedView,
  fetcher: typeof fetch,
  options: { editMessageId?: number; replyToMessageId?: string; threadId?: string } = {},
): Promise<void> {
  if (options.editMessageId) {
    const edited = await telegramApiJson(token, "editMessageText", {
      chat_id: chatId,
      message_id: options.editMessageId,
      text: view.text.slice(0, 4096),
      disable_web_page_preview: true,
      ...(view.replyMarkup ? { reply_markup: view.replyMarkup } : {}),
    }, fetcher);
    if (edited.ok || (edited.description && /message is not modified/i.test(edited.description))) return;
  }
  await sendTelegramChunk(chatId, view.text, token, fetcher, {
    seq: 0,
    replyToMessageId: options.replyToMessageId,
    threadId: options.threadId,
    replyMarkup: view.replyMarkup,
  });
}

function isTgOwner(env: Env, tgActorId: string): boolean {
  return telegramOwnerIds(env).has(tgActorId);
}

async function tgActorHasCapability(
  env: Env,
  tgActorId: string,
  cap: ManagerCapability,
  scopeId?: string | null,
): Promise<boolean> {
  if (isTgOwner(env, tgActorId)) return true;
  const info = await effectiveManagerCapabilities(env.LLM_USAGE_DB, tgManagerKey(tgActorId));
  if (!info) return false;
  if (!info.effective.has(cap)) return false;
  return scopeAllowed(info.profile.allowedScopes, scopeId);
}

function tgTabRows(active: TgTab, prefix: "tgp" | "tga", allowed?: Set<TgTab>): TgButton[][] {
  const all: Array<[TgTab, string]> = [
    ["ov", "📊 Tổng quan"],
    ["mg", "👥 Quản lí"],
    ["sv", "🖥️ Nhóm"],
    ["po", "⚙️ Chính sách"],
    ["au", "📜 Audit"],
    ["bc", "📢 Thông báo"],
    ["dc", "🔗 Discord"],
  ];
  const visible = all.filter(([key]) => !allowed || allowed.has(key));
  const buttons = visible.map(([key, label]) => ({
    text: key === active ? `• ${label}` : label,
    callback_data: `${prefix}:tab:${key}`,
  }));
  const rows: TgButton[][] = [];
  for (let i = 0; i < buttons.length; i += 4) rows.push(buttons.slice(i, i + 4));
  return rows;
}

async function createTgPanelAction(
  db: D1Database,
  actorKey: string,
  action: string,
  targetId: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const nonce = nonceHex();
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM bot_panel_actions WHERE expires_at <= ?").bind(now),
    db.prepare(
      "INSERT INTO bot_panel_actions(nonce, actor_id, action, target_id, payload, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(nonce, actorKey, action, targetId, JSON.stringify(payload), now + CONFIRM_TTL_MS),
  ]);
  return nonce;
}

function confirmView(prefix: "tgp" | "tga", nonce: string, text: string, confirmLabel = "✅ Xác nhận"): TgRenderedView {
  return {
    text: `${text}\n\n⏳ Hiệu lực xác nhận: 120 giây.`,
    replyMarkup: {
      inline_keyboard: [[
        { text: confirmLabel, callback_data: `${prefix}:ac:${nonce}` },
        { text: "❌ Hủy", callback_data: `${prefix}:ax:${nonce}` },
      ]],
    },
  };
}

// --- 7-TAB OWNER DM PANEL & DELEGATED MANAGER PANEL ---

export async function renderTgOwnerOverview(env: Env): Promise<TgRenderedView> {
  const today = vietnamDate();
  const cutoff = Date.now() - 48 * 60 * 60_000;
  const [mgrs, globalRow, ceiling, activeScopes, todayUsage, pendingJobs] = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare("SELECT user_id FROM bot_managers ORDER BY created_at DESC LIMIT 25"),
    env.LLM_USAGE_DB.prepare("SELECT ai_enabled FROM bot_ai_settings WHERE scope_id = 'global'"),
    env.LLM_USAGE_DB.prepare("SELECT value FROM bot_global_policy WHERE key = 'manager_policy_ceiling'"),
    env.LLM_USAGE_DB.prepare("SELECT COUNT(DISTINCT guild_id) AS n FROM ai_jobs WHERE created_at >= ?").bind(cutoff),
    env.LLM_USAGE_DB.prepare("SELECT COALESCE(SUM(request_count), 0) AS n FROM daily_ai_requests WHERE day = ?").bind(today),
    env.LLM_USAGE_DB.prepare("SELECT COUNT(*) AS n FROM ai_jobs WHERE status != 'completed'"),
  ]);
  const aiOn = (globalRow.results[0] as { ai_enabled?: number } | undefined)?.ai_enabled !== 0;
  let ceilingCount: number = MANAGER_CAPABILITIES.length;
  const rawCeiling = (ceiling.results[0] as { value?: string } | undefined)?.value;
  if (rawCeiling) {
    try { ceilingCount = sanitizeCapabilities(JSON.parse(rawCeiling)).length; } catch { /* default */ }
  }
  const mgrList = mgrs.results as Array<{ user_id: string }>;
  const tgCount = mgrList.filter(r => r.user_id.startsWith("tg:")).length;
  const dcCount = mgrList.length - tgCount;
  const activeCount = (activeScopes.results[0] as { n?: number } | undefined)?.n ?? 0;
  const todayCount = (todayUsage.results[0] as { n?: number } | undefined)?.n ?? 0;
  const pendingCount = (pendingJobs.results[0] as { n?: number } | undefined)?.n ?? 0;

  const text = [
    "🎛️ Yuuka · Control Panel (Telegram Owner DM)",
    "────────────────────────",
    `• AI toàn hệ thống: ${aiOn ? "🟢 Đang bật" : "🔴 Đang TẠM DỪNG"}`,
    `• Người quản lí: ${mgrList.length} (Telegram: ${tgCount} · Discord: ${dcCount})`,
    `• Trần quyền Manager: ${ceilingCount}/${MANAGER_CAPABILITIES.length} quyền đang mở`,
    `• Nhóm/Server hoạt động (48h): ${activeCount}`,
    `• Lượt AI hôm nay (${today}): ${todayCount.toLocaleString("vi-VN")} (mặc định ${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")}/nhóm)`,
    `• Tác vụ đang chờ/xử lý: ${pendingCount}`,
    `• Delta Force: dormant (chờ API)`,
    "",
    "Lệnh nhanh Owner DM:",
    "• /grant <tg_id> · /revoke <tg_id> — Cấp/thu hồi Manager Telegram",
    "• /setscope <id> <*|scope1,scope2> — Giới hạn phạm vi nhóm",
    "• /setquota <scope> <1..2000> — Đặt quota riêng cho nhóm",
    "• /broadcast <all|scope> <nội dung> — Gửi thông báo có xác nhận",
    "• /ai_control — Tạm dừng/bật lại AI toàn bot · /dashboard — Thống kê 48h",
  ].join("\n");

  return {
    text,
    replyMarkup: {
      inline_keyboard: [
        [
          { text: aiOn ? "⛔ Tạm dừng AI toàn bot" : "▶️ Bật lại AI toàn bot", callback_data: aiOn ? "tgai:p" : "tgai:r" },
          { text: "🔄 Làm mới", callback_data: "tgp:tab:ov" },
        ],
        ...tgTabRows("ov", "tgp"),
      ],
    },
  };
}

export async function renderTgManagerOverview(env: Env, tgActorId: string): Promise<TgRenderedView | null> {
  const info = await effectiveManagerCapabilities(env.LLM_USAGE_DB, tgManagerKey(tgActorId));
  if (!info) return null;
  const allowedTabs = managerAllowedTabs(info.effective);
  const scopesText = info.profile.allowedScopes === "*" ? "Toàn hệ thống (*)" : info.profile.allowedScopes.join(", ");
  const capLines = [...info.effective].map(c => `✅ ${CAPABILITY_LABELS[c]}`).join("\n") || "(Chưa được mở quyền thao tác; vẫn được DM & miễn quota)";
  const actionRow: TgButton[] = [{ text: "🔄 Làm mới", callback_data: "tga:tab:ov" }];
  if (info.effective.has("emergency_pause_global")) {
    actionRow.unshift({ text: "⛔ Tạm dừng AI khẩn cấp", callback_data: "tgai:p" });
  }
  return {
    text: [
      "🛡️ Yuuka · Manager Panel (Telegram DM)",
      "────────────────────────",
      `• Preset: ${info.profile.preset}`,
      `• Quyền hiệu lực: ${info.effective.size}/${MANAGER_CAPABILITIES.length}`,
      `• Phạm vi nhóm: ${scopesText}`,
      "",
      "Quyền được chủ bot cấp:",
      capLines,
      "",
      "Lưu ý: Chỉ chủ bot mới được cấp/thu hồi Manager, chặn nhóm, broadcast toàn hệ thống hoặc bật lại AI toàn bot.",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        actionRow,
        ...tgTabRows("ov", "tga", allowedTabs),
      ],
    },
  };
}

function managerAllowedTabs(effective: Set<ManagerCapability>): Set<TgTab> {
  const tabs = new Set<TgTab>(["ov"]);
  if (effective.has("view_servers") || effective.has("manage_guild_ai") || effective.has("manage_quota_policy")) tabs.add("sv");
  if (effective.has("view_audit_logs")) tabs.add("au");
  if (effective.has("send_announcement")) tabs.add("bc");
  return tabs;
}

async function renderTgManagersTab(env: Env): Promise<TgRenderedView> {
  const [mgrRes, ceiling] = await Promise.all([
    env.LLM_USAGE_DB.prepare(
      `SELECT m.user_id, p.preset, p.capabilities, p.allowed_scopes
       FROM bot_managers m
       LEFT JOIN bot_manager_profiles p ON p.user_id = m.user_id
       ORDER BY m.created_at DESC, m.user_id LIMIT 16`,
    ).all<{ user_id: string; preset?: string | null; capabilities?: string | null; allowed_scopes?: string | null }>(),
    getManagerPolicyCeiling(env.LLM_USAGE_DB),
  ]);
  const rows = mgrRes.results;
  const lines = rows.map(r => {
    const preset = (r.preset ?? "moderator") as ManagerPreset;
    const caps = parseCapabilities(r.capabilities, preset);
    const scopes = parseAllowedScopes(r.allowed_scopes);
    const tag = r.user_id.startsWith("tg:") ? "TG" : "DC";
    const sc = scopes === "*" ? "Mọi nhóm" : `${scopes.length} nhóm`;
    return `• [${tag}] ${r.user_id} · ${preset} (${caps.size}/12 quyền · ${sc})`;
  });

  const mgrButtons: TgButton[][] = [];
  for (let i = 0; i < rows.length; i += 2) {
    mgrButtons.push(rows.slice(i, i + 2).map(r => ({
      text: `⚙️ ${r.user_id}`,
      callback_data: `tgp:mg:${r.user_id}`,
    })));
  }

  return {
    text: [
      `👥 Quản lí phân quyền Manager (${rows.length})`,
      `Trần quyền toàn cục đang mở: ${ceiling.size}/${MANAGER_CAPABILITIES.length}`,
      "────────────────────────",
      lines.join("\n") || "Chưa có Manager nào.",
      "",
      "Chọn một Manager bên dưới để bật/tắt từng quyền trong 12 quyền hoặc đổi Preset.",
      "Cấp mới/thu hồi nhanh: /grant <tg_id> · /revoke <tg_id>",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [{ text: `🔒 Trần quyền toàn cục (${ceiling.size}/12)`, callback_data: "tgp:cl" }],
        ...mgrButtons,
        ...tgTabRows("mg", "tgp"),
      ],
    },
  };
}

async function renderTgManagerDetail(env: Env, targetId: string): Promise<TgRenderedView | null> {
  const [profile, ceiling] = await Promise.all([
    getManagerProfile(env.LLM_USAGE_DB, targetId),
    getManagerPolicyCeiling(env.LLM_USAGE_DB),
  ]);
  if (!profile) return null;
  const capButtons: TgButton[][] = [];
  for (let i = 0; i < MANAGER_CAPABILITIES.length; i += 2) {
    const pair = MANAGER_CAPABILITIES.slice(i, i + 2);
    capButtons.push(pair.map((cap, offset) => {
      const idx = i + offset;
      const on = profile.capabilities.has(cap);
      const blocked = !ceiling.has(cap);
      const icon = on ? (blocked ? "⚠️" : "✅") : "⬜";
      return { text: `${icon} ${CAP_SHORT_LABELS[cap]}`, callback_data: `tgp:mc:${targetId}:${idx}` };
    }));
  }
  const scopesText = profile.allowedScopes === "*" ? "Toàn hệ thống (*)" : profile.allowedScopes.join(", ");
  return {
    text: [
      `🛡️ Chi tiết Manager: ${targetId}`,
      "────────────────────────",
      `• Preset: ${profile.preset} (${profile.capabilities.size}/12 quyền)`,
      `• Phạm vi nhóm: ${scopesText}`,
      `• Ghi chú: ⚠️ = bị Trần quyền toàn cục tạm khóa`,
      "",
      `Đổi phạm vi bằng lệnh: /setscope ${targetId} <* hoặc danh sách ID>`,
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "Observer", callback_data: `tgp:mp:${targetId}:o` },
          { text: "Operator", callback_data: `tgp:mp:${targetId}:p` },
          { text: "Moderator", callback_data: `tgp:mp:${targetId}:m` },
        ],
        ...capButtons,
        [
          { text: "🗑️ Thu hồi Manager", callback_data: `tgp:mr:${targetId}` },
          { text: "◀ Quay lại", callback_data: "tgp:tab:mg" },
        ],
      ],
    },
  };
}

async function renderTgCeilingView(env: Env): Promise<TgRenderedView> {
  const ceiling = await getManagerPolicyCeiling(env.LLM_USAGE_DB);
  const rows: TgButton[][] = [];
  for (let i = 0; i < MANAGER_CAPABILITIES.length; i += 2) {
    const pair = MANAGER_CAPABILITIES.slice(i, i + 2);
    rows.push(pair.map((cap, offset) => {
      const idx = i + offset;
      const open = ceiling.has(cap);
      return { text: `${open ? "✅" : "🔒"} ${CAP_SHORT_LABELS[cap]}`, callback_data: `tgp:cs:${idx}` };
    }));
  }
  return {
    text: [
      `🔒 Trần quyền toàn cục Manager (${ceiling.size}/${MANAGER_CAPABILITIES.length} mở)`,
      "────────────────────────",
      "Khóa một quyền ở đây sẽ vô hiệu ngay lập tức quyền đó trên TẤT CẢ Manager (Chủ bot không bị ảnh hưởng).",
      "Bấm từng quyền bên dưới để bật/tắt (có xác nhận 120s):",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        ...rows,
        [{ text: "◀ Quay lại Quản lí", callback_data: "tgp:tab:mg" }],
      ],
    },
  };
}

async function renderTgServersTab(
  env: Env,
  options: { filter?: "a" | "d" | "t" | "p"; page?: number; prefix: "tgp" | "tga"; allowedScopes?: "*" | string[]; allowedTabs?: Set<TgTab> },
): Promise<TgRenderedView> {
  const filter = options.filter ?? "a";
  const page = Math.max(0, options.page ?? 0);
  const cutoff = Date.now() - 48 * 60 * 60_000;
  const today = vietnamDate();
  const [settingsRes, activeRes, usageRes] = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare(
      "SELECT scope_id, ai_enabled, memory_enabled, shared_context_mode, daily_quota_override, blocked FROM bot_ai_settings WHERE scope_id != 'global'",
    ),
    env.LLM_USAGE_DB.prepare(
      "SELECT guild_id, COUNT(*) AS jobs FROM ai_jobs WHERE created_at >= ? AND guild_id NOT LIKE 'dm:%' AND guild_id NOT LIKE 'tg:dm:%' GROUP BY guild_id",
    ).bind(cutoff),
    env.LLM_USAGE_DB.prepare("SELECT guild_id, request_count FROM daily_ai_requests WHERE day = ?").bind(today),
  ]);
  const map = new Map<string, { scope: string; ai: boolean; blocked: boolean; shared: boolean; quota: number; used: number; jobs: number }>();
  for (const r of settingsRes.results as Array<{ scope_id: string; ai_enabled: number; shared_context_mode?: string; daily_quota_override?: number | null; blocked?: number }>) {
    if (!validScopeId(r.scope_id)) continue;
    map.set(r.scope_id, {
      scope: r.scope_id,
      ai: r.ai_enabled === 1,
      blocked: r.blocked === 1,
      shared: r.shared_context_mode === "reply_and_thread",
      quota: typeof r.daily_quota_override === "number" ? r.daily_quota_override : DAILY_REQUEST_LIMIT,
      used: 0,
      jobs: 0,
    });
  }
  for (const r of activeRes.results as Array<{ guild_id: string; jobs: number }>) {
    if (!validScopeId(r.guild_id)) continue;
    const item = map.get(r.guild_id) ?? { scope: r.guild_id, ai: true, blocked: false, shared: false, quota: DAILY_REQUEST_LIMIT, used: 0, jobs: 0 };
    item.jobs = r.jobs;
    map.set(r.guild_id, item);
  }
  for (const r of usageRes.results as Array<{ guild_id: string; request_count: number }>) {
    const item = map.get(r.guild_id);
    if (item) item.used = r.request_count;
  }
  let list = [...map.values()];
  if (options.allowedScopes && options.allowedScopes !== "*") {
    list = list.filter(x => options.allowedScopes === "*" || options.allowedScopes!.includes(x.scope));
  }
  if (filter === "d") list = list.filter(x => !x.scope.startsWith("tg:"));
  if (filter === "t") list = list.filter(x => x.scope.startsWith("tg:"));
  if (filter === "p") list = list.filter(x => !x.ai || x.blocked);
  list.sort((a, b) => b.jobs - a.jobs || a.scope.localeCompare(b.scope));

  const pageSize = 6;
  const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
  const curPage = Math.min(page, totalPages - 1);
  const slice = list.slice(curPage * pageSize, (curPage + 1) * pageSize);

  const lines = slice.map(x => {
    const icon = x.blocked ? "⛔" : x.ai ? "🟢" : "⏸️";
    const kind = x.scope.startsWith("tg:") ? "TG" : "DC";
    return `${icon} [${kind}] ${x.scope} · ${x.used}/${x.quota} · ${x.shared ? "Shared" : "1-1"} · ${x.jobs} jobs/48h`;
  });

  const itemRows: TgButton[][] = [];
  for (let i = 0; i < slice.length; i += 2) {
    itemRows.push(slice.slice(i, i + 2).map(x => ({
      text: `⚙️ ${x.scope}`,
      callback_data: `${options.prefix}:sv:${x.scope}`,
    })));
  }

  return {
    text: [
      `🖥️ Danh sách Nhóm & Server (${list.length}) · Trang ${curPage + 1}/${totalPages}`,
      "────────────────────────",
      lines.join("\n") || "Chưa có nhóm/server nào khớp bộ lọc.",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: filter === "a" ? "• Tất cả" : "Tất cả", callback_data: `${options.prefix}:sf:a:0` },
          { text: filter === "t" ? "• Telegram" : "Telegram", callback_data: `${options.prefix}:sf:t:0` },
          { text: filter === "d" ? "• Discord" : "Discord", callback_data: `${options.prefix}:sf:d:0` },
          { text: filter === "p" ? "• Dừng/Chặn" : "Dừng/Chặn", callback_data: `${options.prefix}:sf:p:0` },
        ],
        ...itemRows,
        [
          { text: "◀ Trước", callback_data: `${options.prefix}:sf:${filter}:${Math.max(0, curPage - 1)}` },
          { text: "Sau ▶", callback_data: `${options.prefix}:sf:${filter}:${Math.min(totalPages - 1, curPage + 1)}` },
        ],
        ...tgTabRows("sv", options.prefix, options.allowedTabs),
      ],
    },
  };
}

async function renderTgServerDetail(
  env: Env,
  scopeId: string,
  opts: { owner: boolean; canAi: boolean; canQuota: boolean; prefix: "tgp" | "tga"; allowedTabs?: Set<TgTab> },
): Promise<TgRenderedView> {
  const today = vietnamDate();
  const [rowRes, usageRes] = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare("SELECT * FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId),
    env.LLM_USAGE_DB.prepare("SELECT request_count FROM daily_ai_requests WHERE guild_id = ? AND day = ?").bind(scopeId, today),
  ]);
  const row = rowRes.results[0] as {
    ai_enabled?: number; memory_enabled?: number; shared_context_mode?: string;
    vision_enabled?: number; code_file_enabled?: number; daily_quota_override?: number | null; blocked?: number;
  } | undefined;
  const aiOn = row ? row.ai_enabled === 1 : true;
  const blocked = row?.blocked === 1;
  const quota = typeof row?.daily_quota_override === "number" ? row.daily_quota_override : DAILY_REQUEST_LIMIT;
  const used = (usageRes.results[0] as { request_count?: number } | undefined)?.request_count ?? 0;

  const buttons: TgButton[] = [];
  if (opts.canAi) {
    buttons.push({ text: aiOn ? "⏸️ Tắt AI nhóm" : "▶️ Bật AI nhóm", callback_data: `${opts.prefix}:sa:${scopeId}` });
  }
  if (opts.owner) {
    buttons.push({ text: blocked ? "🔓 Bỏ chặn nhóm" : "⛔ Chặn nhóm", callback_data: `tgp:sb:${scopeId}` });
  }
  return {
    text: [
      `🖥️ Chi tiết nhóm: ${scopeId}`,
      "────────────────────────",
      `• AI: ${aiOn ? "🟢 Bật" : "⏸️ Tắt"} · Chặn: ${blocked ? "⛔ Bị chặn" : "Không"}`,
      `• Memory: ${row?.memory_enabled === 1 ? "Bật" : "Tắt"} · Ngữ cảnh chung: ${row?.shared_context_mode === "reply_and_thread" ? "Bật (Reply & Topic)" : "Tắt (1-1)"}`,
      `• Vision (ảnh): ${row?.vision_enabled === 0 ? "Tắt" : "Bật"} · File Code: ${row?.code_file_enabled === 0 ? "Tắt" : "Bật"}`,
      `• Quota hôm nay: ${used}/${quota.toLocaleString("vi-VN")}`,
      ...(opts.canQuota ? ["", `Đổi quota nhanh: /setquota ${scopeId} <1..${DAILY_REQUEST_LIMIT}>`] : []),
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        ...(buttons.length ? [buttons] : []),
        [{ text: "◀ Danh sách nhóm", callback_data: `${opts.prefix}:tab:sv` }],
        ...tgTabRows("sv", opts.prefix, opts.allowedTabs),
      ],
    },
  };
}

async function renderTgPolicyTab(env: Env): Promise<TgRenderedView> {
  const [defaults, ceiling, stuck] = await Promise.all([
    getGlobalDefaults(env.LLM_USAGE_DB),
    getManagerPolicyCeiling(env.LLM_USAGE_DB),
    env.LLM_USAGE_DB.prepare(
      "SELECT COUNT(*) AS count FROM ai_jobs WHERE status IN ('generating','delivering') AND lease_until > 0 AND lease_until < ?",
    ).bind(Date.now()).first<{ count: number }>(),
  ]);
  return {
    text: [
      "⚙️ Chính sách & Mặc định toàn cục (Owner)",
      "────────────────────────",
      `• Mặc định Shared Context: ${defaults.sharedContextMode === "reply_and_thread" ? "Bật (Reply & Thread/Topic)" : "Tắt (1-1)"}`,
      `• Mặc định Vision (ảnh): ${defaults.visionEnabled ? "Bật" : "Tắt"}`,
      `• Mặc định Code-as-File: ${defaults.codeFileEnabled ? "Bật" : "Tắt"}`,
      `• Trần quyền Manager: ${ceiling.size}/${MANAGER_CAPABILITIES.length} quyền đang mở`,
      `• Job kẹt quá lease: ${stuck?.count ?? 0}`,
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "Đổi Shared Context", callback_data: "tgp:pt:s" },
          { text: "Đổi Vision", callback_data: "tgp:pt:v" },
          { text: "Đổi File Code", callback_data: "tgp:pt:c" },
        ],
        [
          { text: "🔒 Trần quyền Manager", callback_data: "tgp:cl" },
          { text: "🧹 Dọn job kẹt", callback_data: "tgp:st" },
        ],
        ...tgTabRows("po", "tgp"),
      ],
    },
  };
}

async function renderTgAuditTab(
  env: Env,
  opts: { page?: number; prefix: "tgp" | "tga"; allowedTabs?: Set<TgTab>; includeOwnerAudit: boolean },
): Promise<TgRenderedView> {
  const page = Math.max(0, opts.page ?? 0);
  const pageSize = 8;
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
      "SELECT outcome, COUNT(*) AS n FROM ai_jobs WHERE created_at >= ? AND outcome IS NOT NULL AND outcome != 'answered' GROUP BY outcome ORDER BY n DESC LIMIT 6",
    ).bind(dayAgo),
  ]);
  const rows = auditRes.results as Array<{ actor_id: string; action: string; target_id: string; detail: string; created_at: number }>;
  const hasNext = rows.length > pageSize;
  const visible = rows.slice(0, pageSize).filter(r => opts.includeOwnerAudit || !["grant_manager", "revoke_manager", "update_ceiling"].includes(r.action));
  const lines = visible.map(r => {
    const ts = new Date(r.created_at).toISOString().slice(5, 16).replace("T", " ");
    return `• ${ts} · ${r.actor_id} → ${r.action} (${r.target_id})${r.detail ? ` [${r.detail.slice(0, 30)}]` : ""}`;
  });
  const errs = (errRes.results as Array<{ outcome: string; n: number }>).map(e => `${e.outcome}: ${e.n}`).join(" · ") || "Không có lỗi 24h qua.";

  return {
    text: [
      `📜 Nhật ký Audit & Lỗi (metadata-only) · Trang ${page + 1}`,
      "────────────────────────",
      lines.join("\n") || "Chưa có bản ghi audit nào.",
      "",
      `Lỗi/dừng 24h: ${errs}`,
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "◀ Trước", callback_data: `${opts.prefix}:au:${Math.max(0, page - 1)}` },
          { text: "🔄 Làm mới", callback_data: `${opts.prefix}:au:${page}` },
          ...(hasNext ? [{ text: "Sau ▶", callback_data: `${opts.prefix}:au:${page + 1}` }] : []),
        ],
        ...tgTabRows("au", opts.prefix, opts.allowedTabs),
      ],
    },
  };
}

function renderTgBroadcastTab(owner: boolean, prefix: "tgp" | "tga", allowedTabs?: Set<TgTab>): TgRenderedView {
  return {
    text: [
      "📢 Thông báo hệ thống (Broadcast)",
      "────────────────────────",
      owner
        ? "• Cú pháp Owner: /broadcast all <nội dung> (gửi tất cả nhóm hoạt động 48h) hoặc /broadcast <scope_id> <nội dung>."
        : "• Cú pháp Manager: /broadcast <scope_id> <nội dung> (chỉ 1 nhóm trong phạm vi được cấp; không hỗ trợ 'all').",
      "• Mọi thông báo đều qua màn hình xem trước + xác nhận 120s, tắt preview link & không ping @everyone.",
      "• Ví dụ scope: tg:-1001234567890 (nhóm Telegram) hoặc 123456789012345678 (server Discord).",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: tgTabRows("bc", prefix, allowedTabs),
    },
  };
}

async function renderTgDiscordBridgeTab(env: Env): Promise<TgRenderedView> {
  const cutoff = Date.now() - 48 * 60 * 60_000;
  const [dcMgrs, dcGuilds] = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare(
      `SELECT m.user_id, p.preset FROM bot_managers m
       LEFT JOIN bot_manager_profiles p ON p.user_id = m.user_id
       WHERE m.user_id NOT LIKE 'tg:%' ORDER BY m.created_at DESC LIMIT 15`,
    ),
    env.LLM_USAGE_DB.prepare(
      "SELECT DISTINCT guild_id FROM ai_jobs WHERE created_at >= ? AND guild_id NOT LIKE 'tg:%' AND guild_id NOT LIKE 'dm:%' LIMIT 15",
    ).bind(cutoff),
  ]);
  const mgrList = (dcMgrs.results as Array<{ user_id: string; preset?: string | null }>).map(m => `• ${m.user_id} (${m.preset ?? "moderator"})`).join("\n") || "Chưa có Manager Discord.";
  const guildList = (dcGuilds.results as Array<{ guild_id: string }>).map(g => `• ${g.guild_id}`).join("\n") || "Chưa có server Discord hoạt động 48h.";
  return {
    text: [
      "🔗 Discord Bridge (quản lí chung trên cùng D1)",
      "────────────────────────",
      `• Discord Bot Token: ${env.DISCORD_BOT_TOKEN ? "✅ Đã cấu hình" : "⚠️ Chưa cấu hình"}`,
      "",
      "Manager Discord:",
      mgrList,
      "",
      "Server Discord hoạt động 48h:",
      guildList,
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: tgTabRows("dc", "tgp"),
    },
  };
}

// --- EXECUTOR FOR CONFIRMED 120s PANEL ACTIONS ---

async function executeTgPanelAction(
  env: Env,
  tgActorId: string,
  nonce: string,
  owner: boolean,
  fetcher: typeof fetch,
): Promise<TgRenderedView> {
  const actorKey = tgManagerKey(tgActorId);
  const now = Date.now();
  const pending = await env.LLM_USAGE_DB.prepare(
    "SELECT action, target_id, payload FROM bot_panel_actions WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?",
  ).bind(nonce, actorKey, now).first<{ action: string; target_id: string; payload: string }>();
  if (!pending) return { text: "Xác nhận đã hết hạn, đã dùng hoặc không thuộc bạn." };

  const claim = await env.LLM_USAGE_DB.prepare(
    "UPDATE bot_panel_actions SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?",
  ).bind(now, nonce, actorKey, now).run();
  if (claim.meta.changes !== 1) return { text: "Xác nhận đã hết hạn hoặc đã dùng." };

  let data: Record<string, unknown> = {};
  try { data = JSON.parse(pending.payload) as Record<string, unknown>; } catch { /* empty */ }

  const audit = (action: string, target: string, detail = "") => env.LLM_USAGE_DB.prepare(
    "INSERT INTO bot_panel_audit(actor_id, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(actorKey, action, target, detail.slice(0, 120), now).run();

  if (pending.action === "update_manager_perms") {
    if (!owner) return { text: "Chỉ chủ bot được sửa quyền Manager." };
    const existing = await getManagerProfile(env.LLM_USAGE_DB, pending.target_id);
    if (!existing) return { text: `Manager ${pending.target_id} không còn tồn tại.` };
    const caps = sanitizeCapabilities(data.capabilities);
    const preset = inferPreset(new Set(caps));
    const scopes = data.allowedScopes !== undefined ? sanitizeAllowedScopes(data.allowedScopes) : existing.allowedScopes;
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_manager_profiles(user_id, preset, capabilities, allowed_scopes, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET preset = excluded.preset, capabilities = excluded.capabilities, allowed_scopes = excluded.allowed_scopes, updated_at = excluded.updated_at`,
    ).bind(pending.target_id, preset, JSON.stringify(caps), serializeAllowedScopes(scopes), now).run();
    await audit("update_manager_perms", pending.target_id, `${preset}:${caps.length}`);
    const detail = await renderTgManagerDetail(env, pending.target_id);
    return detail
      ? { ...detail, text: `✅ Đã cập nhật phân quyền cho ${pending.target_id} (${preset}, ${caps.length}/12 quyền).\n\n${detail.text}` }
      : { text: `✅ Đã cập nhật phân quyền cho ${pending.target_id}.` };
  }

  if (pending.action === "revoke_manager") {
    if (!owner) return { text: "Chỉ chủ bot được thu hồi Manager." };
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_managers WHERE user_id = ?").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("INSERT INTO bot_admin_audit(actor_id, action, target_id, created_at) VALUES (?, 'revoke_manager', ?, ?)")
        .bind(actorKey, pending.target_id, now),
    ]);
    const tab = await renderTgManagersTab(env);
    return { ...tab, text: `✅ Đã thu hồi quyền Manager cho ${pending.target_id}.\n\n${tab.text}` };
  }

  if (pending.action === "update_ceiling") {
    if (!owner) return { text: "Chỉ chủ bot được sửa trần quyền Manager." };
    const caps = sanitizeCapabilities(data.capabilities);
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_global_policy(key, value, updated_by, updated_at) VALUES ('manager_policy_ceiling', ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).bind(JSON.stringify(caps), actorKey, now).run();
    await audit("update_ceiling", "global", `${caps.length}/12`);
    const view = await renderTgCeilingView(env);
    return { ...view, text: `✅ Đã cập nhật trần quyền toàn cục (${caps.length}/12 mở).\n\n${view.text}` };
  }

  if (pending.action === "update_global_default") {
    if (!owner) return { text: "Chỉ chủ bot được sửa mặc định toàn cục." };
    const key = String(data.key ?? "");
    const value = String(data.value ?? "");
    if (!["default_shared_context_mode", "default_vision_enabled", "default_code_file_enabled"].includes(key)) {
      return { text: "Chính sách không hợp lệ." };
    }
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_global_policy(key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).bind(key, value, actorKey, now).run();
    await audit("update_global_default", key, value);
    const view = await renderTgPolicyTab(env);
    return { ...view, text: `✅ Đã cập nhật ${key} = ${value}.\n\n${view.text}` };
  }

  if (pending.action === "cleanup_stuck") {
    if (!owner) return { text: "Chỉ chủ bot được dọn job kẹt." };
    const res = await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare(
        "UPDATE ai_jobs SET status = 'completed', outcome = 'owner_cleanup', lease_until = 0, finished_at = ? WHERE status IN ('generating','delivering') AND lease_until > 0 AND lease_until < ?",
      ).bind(now, now),
      env.LLM_USAGE_DB.prepare("DELETE FROM ai_conversation_locks WHERE lease_until < ?").bind(now),
    ]);
    await audit("cleanup_stuck", "global", `jobs=${res[0].meta.changes},locks=${res[1].meta.changes}`);
    const view = await renderTgPolicyTab(env);
    return { ...view, text: `✅ Đã dọn ${res[0].meta.changes} job kẹt và ${res[1].meta.changes} lock hết hạn.\n\n${view.text}` };
  }

  if (pending.action === "srv_toggle_ai") {
    if (!await tgActorHasCapability(env, tgActorId, "manage_guild_ai", pending.target_id)) {
      return { text: "Bạn không còn quyền bật/tắt AI cho nhóm này." };
    }
    const nextAi = data.ai_enabled === 1 ? 1 : 0;
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET ai_enabled = ?, version = version + 1 WHERE scope_id = ?").bind(nextAi, pending.target_id),
    ]);
    await audit("srv_toggle_ai", pending.target_id, nextAi ? "on" : "off");
    return { text: `✅ Đã ${nextAi ? "BẬT" : "TẮT"} AI cho nhóm ${pending.target_id}.` };
  }

  if (pending.action === "srv_block") {
    if (!owner) return { text: "Chỉ chủ bot mới được chặn/bỏ chặn nhóm." };
    const nextBlocked = data.blocked === 1 ? 1 : 0;
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET blocked = ?, version = version + 1 WHERE scope_id = ?").bind(nextBlocked, pending.target_id),
    ]);
    await audit("srv_block", pending.target_id, nextBlocked ? "blocked" : "unblocked");
    return { text: `✅ Đã ${nextBlocked ? "CHẶN" : "BỎ CHẶN"} nhóm ${pending.target_id}.` };
  }

  if (pending.action === "srv_quota") {
    if (!await tgActorHasCapability(env, tgActorId, "manage_quota_policy", pending.target_id)) {
      return { text: "Bạn không còn quyền chỉnh quota nhóm này." };
    }
    const quota = Math.max(1, Math.min(DAILY_REQUEST_LIMIT, Math.trunc(Number(data.quota))));
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET daily_quota_override = ?, version = version + 1 WHERE scope_id = ?").bind(quota, pending.target_id),
    ]);
    await audit("srv_quota", pending.target_id, String(quota));
    return { text: `✅ Đã đặt quota nhóm ${pending.target_id} thành ${quota.toLocaleString("vi-VN")} request/ngày.` };
  }

  if (pending.action === "broadcast") {
    const target = String(data.target ?? "");
    const bodyText = String(data.body ?? "").slice(0, 1500);
    if (target === "all" && !owner) return { text: "Chỉ chủ bot mới được gửi thông báo toàn bộ." };
    if (target !== "all" && !await tgActorHasCapability(env, tgActorId, "send_announcement", target)) {
      return { text: "Bạn không còn quyền gửi thông báo tới nhóm này." };
    }
    let targets: string[] = [];
    if (target === "all") {
      const cutoff = now - 48 * 60 * 60_000;
      const rows = await env.LLM_USAGE_DB.prepare(
        "SELECT DISTINCT guild_id FROM ai_jobs WHERE created_at >= ? AND guild_id NOT LIKE 'dm:%' AND guild_id NOT LIKE 'tg:dm:%' LIMIT 30",
      ).bind(cutoff).all<{ guild_id: string }>();
      targets = rows.results.map(r => r.guild_id).filter(validScopeId);
    } else if (validScopeId(target)) {
      targets = [target];
    }
    let sent = 0;
    for (const scope of targets) {
      try {
        if (scope.startsWith("tg:")) {
          await sendTelegramChunk(scope.slice(3), `📢 Thông báo từ Yuuka:\n\n${bodyText}`, env.TELEGRAM_BOT_TOKEN, fetcher, { seq: 0 });
          sent += 1;
        } else if (env.DISCORD_BOT_TOKEN) {
          const ok = await sendGuildAnnouncement(scope, "Thông báo hệ thống", bodyText, env.DISCORD_BOT_TOKEN, fetcher);
          if (ok) sent += 1;
        }
      } catch { /* best-effort per target */ }
    }
    await audit("broadcast", target, `sent=${sent}/${targets.length}`);
    return { text: `✅ Đã gửi thông báo thành công tới ${sent}/${targets.length} đích (đích: ${target}).` };
  }

  return { text: "Thao tác không được hỗ trợ." };
}

// --- INTERACTIVE GROUP /SETTINGS PANEL ---

interface TgSettingsDraft {
  nonce: string;
  actor_id: string;
  scope_id: string;
  expected_version: number;
  ai_enabled: number;
  memory_enabled: number;
  shared_context_mode?: string;
  vision_enabled?: number;
  code_file_enabled?: number;
  revision: number;
  expires_at: number;
  consumed_at: number | null;
}

async function tgSettingsCaps(env: Env, tgActorId: string, scopeId: string) {
  if (isTgOwner(env, tgActorId)) return { ai: true, memory: true, features: true, any: true };
  const info = await effectiveManagerCapabilities(env.LLM_USAGE_DB, tgManagerKey(tgActorId));
  if (!info || !scopeAllowed(info.profile.allowedScopes, scopeId)) return { ai: false, memory: false, features: false, any: false };
  const ai = info.effective.has("manage_guild_ai");
  const memory = info.effective.has("manage_guild_memory");
  const features = info.effective.has("manage_ai_features");
  return { ai, memory, features, any: ai || memory || features };
}

function renderTgSettingsDraft(d: TgSettingsDraft, caps: { ai: boolean; memory: boolean; features: boolean }): TgRenderedView {
  const sharedOn = d.shared_context_mode === "reply_and_thread";
  const visionOn = d.vision_enabled !== 0;
  const codeFileOn = d.code_file_enabled !== 0;
  const suffix = `${d.nonce}:${d.revision}`;

  const row1: TgButton[] = [];
  if (caps.ai) row1.push({ text: `AI: ${d.ai_enabled ? "🟢 Bật" : "🔴 Tắt"}`, callback_data: `tgset:a:${suffix}` });
  if (caps.memory) {
    row1.push({ text: `Memory: ${d.memory_enabled ? "🟢 Bật" : "⬜ Tắt"}`, callback_data: `tgset:m:${suffix}` });
  }
  const row2: TgButton[] = [];
  if (caps.memory) row2.push({ text: `Ngữ cảnh chung: ${sharedOn ? "🟢 Bật" : "⬜ Tắt"}`, callback_data: `tgset:h:${suffix}` });
  if (caps.features) {
    row2.push({ text: `Vision: ${visionOn ? "🟢 Bật" : "⬜ Tắt"}`, callback_data: `tgset:v:${suffix}` });
    row2.push({ text: `File Code: ${codeFileOn ? "🟢 Bật" : "⬜ Tắt"}`, callback_data: `tgset:f:${suffix}` });
  }

  return {
    text: [
      `⚙️ Yuuka · Cấu hình AI nhóm (${d.scope_id})`,
      "────────────────────────",
      `• AI: ${d.ai_enabled ? "Bật" : "Tắt"}`,
      `• Memory nhóm (cần user /memory on): ${d.memory_enabled ? "Bật" : "Tắt"}`,
      `• Ngữ cảnh chung đa người dùng (Reply & Topic): ${sharedOn ? "Bật" : "Tắt (1-1)"}`,
      `• Vision (đọc ảnh): ${visionOn ? "Bật" : "Tắt"} · Code-as-File: ${codeFileOn ? "Bật" : "Tắt"}`,
      "",
      "Bản nháp riêng (hết hạn 15 phút) — chỉ áp dụng sau khi bấm ✅ Lưu.",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        ...(row1.length ? [row1] : []),
        ...(row2.length ? [row2] : []),
        [
          { text: "✅ Lưu (Save)", callback_data: `tgset:s:${suffix}` },
          { text: "🔄 Tải lại", callback_data: `tgset:r:${suffix}` },
          { text: "❌ Hủy", callback_data: `tgset:x:${suffix}` },
        ],
      ],
    },
  };
}

async function openTgSettingsDraft(env: Env, tgActorId: string, scopeId: string): Promise<TgRenderedView> {
  const caps = await tgSettingsCaps(env, tgActorId, scopeId);
  if (!caps.any) {
    return { text: "Chỉ chủ bot hoặc người quản lí do chủ bot cấp quyền cấu hình nhóm này mới được dùng /settings. Admin nhóm Telegram không tự có quyền này." };
  }
  const actorKey = tgManagerKey(tgActorId);
  const now = Date.now();
  await env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(scopeId).run();
  const cur = await env.LLM_USAGE_DB.prepare("SELECT * FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId).first<{
    ai_enabled: number; memory_enabled: number; allowed_channels: string;
    shared_context_mode?: string; vision_enabled?: number; code_file_enabled?: number; version: number;
  }>();
  if (!cur) return { text: "Không đọc được cấu hình nhóm." };
  const key = nonceHex();
  const shared: SharedContextMode = cur.shared_context_mode === "reply_and_thread" ? "reply_and_thread" : "off";
  const vision = cur.vision_enabled === 0 ? 0 : 1;
  const codeFile = cur.code_file_enabled === 0 ? 0 : 1;
  await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare("DELETE FROM bot_settings_drafts WHERE expires_at <= ? OR consumed_at IS NOT NULL").bind(now),
    env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_settings_drafts(
         nonce, actor_id, scope_id, expected_version, ai_enabled, memory_enabled, allowed_channels,
         shared_context_mode, vision_enabled, code_file_enabled, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(key, actorKey, scopeId, cur.version, cur.ai_enabled, cur.memory_enabled, cur.allowed_channels, shared, vision, codeFile, now + SETTINGS_DRAFT_TTL_MS),
  ]);
  return renderTgSettingsDraft({
    nonce: key,
    actor_id: actorKey,
    scope_id: scopeId,
    expected_version: cur.version,
    ai_enabled: cur.ai_enabled,
    memory_enabled: cur.memory_enabled,
    shared_context_mode: shared,
    vision_enabled: vision,
    code_file_enabled: codeFile,
    revision: 0,
    expires_at: now + SETTINGS_DRAFT_TTL_MS,
    consumed_at: null,
  }, caps);
}

// --- GLOBAL EMERGENCY /AI_CONTROL ---

export async function renderTgAiControl(env: Env, tgActorId: string): Promise<TgRenderedView> {
  const owner = isTgOwner(env, tgActorId);
  const canPause = owner || await tgActorHasCapability(env, tgActorId, "emergency_pause_global");
  if (!canPause) {
    return { text: "Chỉ chủ bot (hoặc Manager được cấp quyền emergency_pause_global) mới được dùng /ai_control trong DM." };
  }
  await env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES ('global')").run();
  const cur = await env.LLM_USAGE_DB.prepare("SELECT ai_enabled FROM bot_ai_settings WHERE scope_id = 'global'").first<{ ai_enabled: number }>();
  const on = cur?.ai_enabled !== 0;
  const buttons: TgButton[] = on
    ? [{ text: "⛔ Tạm dừng AI toàn bot", callback_data: "tgai:p" }]
    : owner
      ? [{ text: "▶️ Bật lại AI toàn bot", callback_data: "tgai:r" }]
      : [];
  return {
    text: `🛑 Điều khiển AI toàn hệ thống\nTrạng thái hiện tại: ${on ? "🟢 Đang bật" : "🔴 Đang TẠM DỪNG"}.\nTạm dừng áp dụng mọi nhóm/server và DM (kể cả chủ bot); panel & quản trị vẫn hoạt động.${!on && !owner ? "\nChỉ chủ bot mới được bật lại AI toàn bot." : ""}`,
    ...(buttons.length ? { replyMarkup: { inline_keyboard: [buttons] } } : {}),
  };
}

// --- OPERATIONAL /DASHBOARD (METADATA ONLY) ---

export async function renderTgDashboard(env: Env, tgActorId: string, scopeId: string | null, page = 0): Promise<TgRenderedView> {
  const owner = isTgOwner(env, tgActorId);
  if (!scopeId && !owner) {
    return { text: "Dashboard tổng quan trong DM chỉ dành cho chủ bot." };
  }
  if (scopeId && !await tgActorHasCapability(env, tgActorId, "view_dashboard", scopeId)) {
    return { text: "Dashboard chỉ dành cho chủ bot và người quản lí được cấp quyền xem dashboard tại nhóm này." };
  }
  const cutoff = Date.now() - 48 * 60 * 60_000;
  const today = vietnamDate();
  if (scopeId) {
    const [usage, stats, outcomes] = await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("SELECT request_count FROM daily_ai_requests WHERE guild_id = ? AND day = ?").bind(scopeId, today),
      env.LLM_USAGE_DB.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status != 'completed' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done,
                AVG(CASE WHEN finished_at IS NOT NULL THEN finished_at - created_at END) AS avg_ms
         FROM ai_jobs WHERE guild_id = ? AND created_at >= ?`,
      ).bind(scopeId, cutoff),
      env.LLM_USAGE_DB.prepare(
        "SELECT outcome, COUNT(*) AS n FROM ai_jobs WHERE guild_id = ? AND created_at >= ? AND outcome IS NOT NULL AND outcome != 'answered' GROUP BY outcome ORDER BY n DESC LIMIT 5",
      ).bind(scopeId, cutoff),
    ]);
    const st = (stats.results[0] ?? {}) as { total?: number; pending?: number; done?: number; avg_ms?: number | null };
    const used = (usage.results[0] as { request_count?: number } | undefined)?.request_count ?? 0;
    const errs = (outcomes.results as Array<{ outcome: string; n: number }>).map(o => `${o.outcome}: ${o.n}`).join(" · ") || "Không có";
    const avgSec = typeof st.avg_ms === "number" ? `${(st.avg_ms / 1000).toFixed(1)}s` : "n/a";
    return {
      text: [
        `📊 Dashboard 48h · ${scopeId}`,
        "────────────────────────",
        `• Quota hôm nay (${today}): ${used}/${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")}`,
        `• Jobs 48h: ${st.total ?? 0} (hoàn tất: ${st.done ?? 0} · đang chờ: ${st.pending ?? 0})`,
        `• Độ trễ trung bình: ${avgSec}`,
        `• Lỗi/dừng: ${errs}`,
        "Chỉ hiển thị metadata vận hành; không chứa nội dung chat.",
      ].join("\n"),
    };
  }
  const pageSize = 8;
  const curPage = Math.max(0, page);
  const [globalStats, listRes] = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status != 'completed' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done,
              AVG(CASE WHEN finished_at IS NOT NULL THEN finished_at - created_at END) AS avg_ms
       FROM ai_jobs WHERE created_at >= ?`,
    ).bind(cutoff),
    env.LLM_USAGE_DB.prepare(
      `SELECT guild_id, COUNT(*) AS total,
              SUM(CASE WHEN outcome = 'answered' THEN 1 ELSE 0 END) AS ok
       FROM ai_jobs WHERE created_at >= ? GROUP BY guild_id ORDER BY total DESC LIMIT ? OFFSET ?`,
    ).bind(cutoff, pageSize + 1, curPage * pageSize),
  ]);
  const st = (globalStats.results[0] ?? {}) as { total?: number; pending?: number; done?: number; avg_ms?: number | null };
  const rows = listRes.results as Array<{ guild_id: string; total: number; ok: number }>;
  const hasNext = rows.length > pageSize;
  const lines = rows.slice(0, pageSize).map(r => `• ${r.guild_id}: ${r.total} jobs (trả lời: ${r.ok ?? 0})`);
  const avgSec = typeof st.avg_ms === "number" ? `${(st.avg_ms / 1000).toFixed(1)}s` : "n/a";
  return {
    text: [
      `📊 Dashboard Toàn Hệ Thống 48h · Trang ${curPage + 1}`,
      "────────────────────────",
      `• Tổng jobs 48h: ${st.total ?? 0} (xong: ${st.done ?? 0} · chờ: ${st.pending ?? 0} · TB: ${avgSec})`,
      "",
      lines.join("\n") || "Chưa có hoạt động trong 48h qua.",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [[
        { text: "◀ Trước", callback_data: `tgdash:${Math.max(0, curPage - 1)}` },
        { text: "🔄 Làm mới", callback_data: `tgdash:${curPage}` },
        ...(hasNext ? [{ text: "Sau ▶", callback_data: `tgdash:${curPage + 1}` }] : []),
      ]],
    },
  };
}

// --- BOT-ONLY MESSAGE CLEANUP (/clean <1..50>) ---

export async function prepareTgClean(env: Env, tgActorId: string, chatId: string, scopeId: string, rawArg: string): Promise<TgRenderedView> {
  if (!await tgActorHasCapability(env, tgActorId, "clean_bot_messages", scopeId)) {
    return { text: "Chỉ chủ bot hoặc Manager được cấp quyền clean_bot_messages tại nhóm này mới được dùng /clean." };
  }
  const amount = rawArg ? Number(rawArg) : 10;
  if (!Number.isInteger(amount) || amount < 1 || amount > 50) {
    return { text: "Dùng /clean <1..50> (mặc định 10). Chỉ xóa tin nhắn do chính bot gửi." };
  }
  const nonce = await createTgPanelAction(env.LLM_USAGE_DB, tgManagerKey(tgActorId), "tg_clean_bot", chatId, { chatId, scopeId, amount });
  return {
    text: `🧹 Xác nhận xóa tối đa ${amount} tin nhắn gần nhất do chính bot gửi trong chat này?\n(Không chạm tới tin nhắn của thành viên · Hiệu lực 120 giây)`,
    replyMarkup: {
      inline_keyboard: [[
        { text: "✅ Xác nhận xóa", callback_data: `tgclean:c:${nonce}` },
        { text: "❌ Hủy", callback_data: `tgclean:x:${nonce}` },
      ]],
    },
  };
}

// --- CONFIRMED TELEGRAM GROUP MODERATION (/moderate) ---

type TgModAction = "mute" | "unmute" | "kick" | "ban" | "delete";

interface TgChatMemberInfo {
  status?: string;
  can_restrict_members?: boolean;
  can_delete_messages?: boolean;
}

async function authorizeTgModeration(
  env: Env,
  tgActorId: string,
  chatId: string,
  scopeId: string,
  action: TgModAction,
  targetUserId: string | undefined,
  fetcher: typeof fetch,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!await tgActorHasCapability(env, tgActorId, "use_moderation", scopeId)) {
    return { ok: false, reason: "Chỉ chủ bot hoặc người quản lí do chủ bot cấp quyền use_moderation tại nhóm này mới được dùng /moderate." };
  }
  const token = env.TELEGRAM_BOT_TOKEN!;
  const me = await telegramApiJson<{ id?: number }>(token, "getMe", {}, fetcher);
  const botId = me.result?.id ? String(me.result.id) : "";
  if (!botId) return { ok: false, reason: "Không xác minh được danh tính bot trên Telegram." };

  const [actorMem, botMem] = await Promise.all([
    telegramApiJson<TgChatMemberInfo>(token, "getChatMember", { chat_id: chatId, user_id: Number(tgActorId) }, fetcher),
    telegramApiJson<TgChatMemberInfo>(token, "getChatMember", { chat_id: chatId, user_id: Number(botId) }, fetcher),
  ]);
  const hasPrivilege = (m: TgChatMemberInfo | undefined): boolean => {
    if (!m) return false;
    if (m.status === "creator") return true;
    if (m.status !== "administrator") return false;
    return action === "delete" ? m.can_delete_messages === true : m.can_restrict_members === true;
  };
  if (!hasPrivilege(actorMem.result)) {
    return { ok: false, reason: "Bạn thiếu quyền quản trị viên Telegram tương ứng trong nhóm này." };
  }
  if (!hasPrivilege(botMem.result)) {
    return { ok: false, reason: "Bot chưa được cấp quyền quản trị viên Telegram tương ứng trong nhóm này." };
  }
  if (action !== "delete") {
    if (!targetUserId || !tgUserId(targetUserId)) return { ok: false, reason: "Cần reply tin nhắn của thành viên đích hoặc nhập Telegram user ID hợp lệ." };
    if (targetUserId === botId || targetUserId === tgActorId || telegramOwnerIds(env).has(targetUserId)) {
      return { ok: false, reason: "Không thể áp dụng thao tác quản trị lên chính bạn, bot hoặc chủ bot." };
    }
    const targetMem = await telegramApiJson<TgChatMemberInfo>(token, "getChatMember", { chat_id: chatId, user_id: Number(targetUserId) }, fetcher);
    if (targetMem.result?.status === "creator" || targetMem.result?.status === "administrator") {
      return { ok: false, reason: "Không thể thao tác quản trị lên chủ nhóm hoặc quản trị viên nhóm." };
    }
  }
  return { ok: true };
}

export async function prepareTgModeration(
  env: Env,
  tgActorId: string,
  chatId: string,
  scopeId: string,
  rawArg: string,
  replyMsg: { message_id?: number; from?: { id?: number } } | undefined,
  fetcher: typeof fetch,
): Promise<TgRenderedView> {
  const parts = rawArg.trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] ?? "").toLowerCase() as TgModAction;
  if (!["mute", "unmute", "kick", "ban", "delete"].includes(sub)) {
    return {
      text: [
        "🛡️ /moderate (xác nhận thủ công · cần quyền Manager + Admin nhóm Telegram):",
        "• /moderate mute [user_id] <phút 1..40320> (hoặc reply tin + /moderate mute <phút>)",
        "• /moderate unmute [user_id] (hoặc reply tin)",
        "• /moderate kick [user_id] (hoặc reply tin)",
        "• /moderate ban [user_id] (hoặc reply tin)",
        "• /moderate delete (reply đúng tin nhắn cần xóa)",
      ].join("\n"),
    };
  }

  let targetUserId: string | undefined;
  let minutes: number | undefined;
  let targetMessageId: string | undefined;

  if (sub === "delete") {
    if (!replyMsg?.message_id) return { text: "Hãy reply trực tiếp vào tin nhắn cần xóa rồi gửi /moderate delete." };
    targetMessageId = String(replyMsg.message_id);
  } else if (sub === "mute") {
    if (replyMsg?.from?.id && parts.length === 2) {
      targetUserId = String(replyMsg.from.id);
      minutes = Number(parts[1]);
    } else if (parts.length >= 3) {
      targetUserId = parts[1];
      minutes = Number(parts[2]);
    } else {
      return { text: "Cú pháp: /moderate mute <user_id> <phút 1..40320> (hoặc reply tin + /moderate mute <phút>)." };
    }
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 40320) {
      return { text: "Thời hạn mute phải là số nguyên từ 1 đến 40320 phút (tối đa 28 ngày)." };
    }
  } else {
    targetUserId = parts[1] ?? (replyMsg?.from?.id ? String(replyMsg.from.id) : undefined);
  }

  const auth = await authorizeTgModeration(env, tgActorId, chatId, scopeId, sub, targetUserId, fetcher);
  if (!auth.ok) return { text: `${auth.reason} Chưa thực hiện thay đổi nào trên Telegram.` };

  const id = crypto.randomUUID();
  const now = Date.now();
  const actorKey = tgManagerKey(tgActorId);
  const payload = { sub, chatId, targetUserId, targetMessageId, minutes };
  await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare(
      "INSERT INTO bot_admin_actions(id, actor_id, guild_id, kind, payload, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
    ).bind(id, actorKey, scopeId, `tg_mod_${sub}`, JSON.stringify(payload), now + CONFIRM_TTL_MS, now),
    env.LLM_USAGE_DB.prepare(
      "INSERT INTO bot_guild_audit(id, actor_id, guild_id, action, target_id, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
    ).bind(id, actorKey, scopeId, `tg_mod_${sub}`, targetUserId ?? targetMessageId ?? null, now),
  ]);

  const desc = sub === "delete"
    ? `XÓA tin nhắn #${targetMessageId}`
    : sub === "mute"
      ? `MUTE user ${targetUserId} trong ${minutes} phút`
      : `${sub.toUpperCase()} user ${targetUserId}`;
  return {
    text: `🛡️ Xem trước quản trị nhóm (${scopeId})\n• Thao tác: ${desc}\n• Kiểm tra quyền: đã xác minh Manager + Admin nhóm.\n\n⏳ Bấm Xác nhận trong 120 giây để thực thi.`,
    replyMarkup: {
      inline_keyboard: [[
        { text: "✅ Xác nhận thực thi", callback_data: `tgmod:c:${id}` },
        { text: "❌ Hủy", callback_data: `tgmod:x:${id}` },
      ]],
    },
  };
}

// --- COMMAND & CALLBACK ROUTER ---

export async function handleTgExtendedCommand(
  command: string,
  commandArg: string,
  context: {
    env: Env;
    userId: string;
    chatId: string;
    scope: string;
    isDM: boolean;
    replyMsg?: { message_id?: number; from?: { id?: number } };
    fetcher: typeof fetch;
  },
): Promise<TgRenderedView | null> {
  const { env, userId, chatId, scope, isDM, replyMsg, fetcher } = context;
  const owner = isTgOwner(env, userId);

  if (command === "panel" && isDM) {
    if (owner) return renderTgOwnerOverview(env);
    return (await renderTgManagerOverview(env, userId)) ?? { text: "Chỉ chủ bot hoặc Manager được cấp quyền mới được mở panel." };
  }
  if ((command === "admin_panel" || command === "admin-panel") && isDM) {
    if (owner) return renderTgOwnerOverview(env);
    return (await renderTgManagerOverview(env, userId)) ?? { text: "Bạn chưa có quyền quản lí." };
  }
  if (command === "settings") {
    if (isDM) return { text: "/settings chỉ dùng trong nhóm Telegram. Trong DM hãy dùng /panel hoặc /ai_control." };
    return openTgSettingsDraft(env, userId, scope);
  }
  if (command === "ai_control" || command === "ai-control") {
    if (!isDM) return { text: "/ai_control chỉ dùng trong DM với bot." };
    return renderTgAiControl(env, userId);
  }
  if (command === "dashboard") {
    return renderTgDashboard(env, userId, isDM ? null : scope, 0);
  }
  if (command === "clean") {
    if (isDM) return { text: "/clean dùng trong nhóm để dọn tin nhắn của chính bot." };
    return prepareTgClean(env, userId, chatId, scope, commandArg);
  }
  if (command === "moderate") {
    if (isDM) return { text: "/moderate chỉ dùng trong nhóm Telegram." };
    return prepareTgModeration(env, userId, chatId, scope, commandArg, replyMsg, fetcher);
  }
  if (command === "setscope" && isDM) {
    if (!owner) return { text: "Chỉ chủ bot mới được chỉnh phạm vi của Manager." };
    const [rawTarget, ...rest] = commandArg.trim().split(/\s+/).filter(Boolean);
    if (!rawTarget || !rest.length) {
      return { text: "Cú pháp: /setscope <manager_id hoặc tg:id> <* hoặc danh sách scope cách nhau dấu phẩy>" };
    }
    const targetId = rawTarget.startsWith("tg:") ? rawTarget : (await getManagerProfile(env.LLM_USAGE_DB, rawTarget)) ? rawTarget : `tg:${rawTarget}`;
    const profile = await getManagerProfile(env.LLM_USAGE_DB, targetId);
    if (!profile) return { text: `Không tìm thấy Manager ${targetId}.` };
    const scopes = sanitizeAllowedScopes(rest.join(" "));
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, tgManagerKey(userId), "update_manager_perms", targetId, {
      capabilities: [...profile.capabilities],
      allowedScopes: scopes,
    });
    return confirmView("tgp", nonce, `Xác nhận đặt phạm vi Manager ${targetId} thành: ${scopes === "*" ? "Toàn hệ thống (*)" : scopes.join(", ")}?`);
  }
  if (command === "setquota" && isDM) {
    const [targetScope, rawQuota] = commandArg.trim().split(/\s+/).filter(Boolean);
    const quota = Number(rawQuota);
    if (!targetScope || !validScopeId(targetScope) || !Number.isInteger(quota) || quota < 1 || quota > DAILY_REQUEST_LIMIT) {
      return { text: `Cú pháp: /setquota <scope_id> <1..${DAILY_REQUEST_LIMIT}> (ví dụ /setquota tg:-100123456789 500)` };
    }
    if (!await tgActorHasCapability(env, userId, "manage_quota_policy", targetScope)) {
      return { text: "Bạn không có quyền chỉnh quota cho nhóm này." };
    }
    const prefix: "tgp" | "tga" = owner ? "tgp" : "tga";
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, tgManagerKey(userId), "srv_quota", targetScope, { quota });
    return confirmView(prefix, nonce, `Xác nhận đặt quota nhóm ${targetScope} thành ${quota.toLocaleString("vi-VN")} request/ngày?`);
  }
  if (command === "broadcast" && isDM) {
    const match = commandArg.match(/^(\S+)\s+([\s\S]+)$/);
    if (!match) return { text: "Cú pháp: /broadcast <all|scope_id> <nội dung thông báo>" };
    const [, target, body] = match;
    if (target === "all") {
      if (!owner) return { text: "Chỉ chủ bot mới được broadcast tới tất cả nhóm (all)." };
    } else {
      if (!validScopeId(target)) return { text: "Đích không hợp lệ (dùng Guild ID hoặc tg:-100...)." };
      if (!await tgActorHasCapability(env, userId, "send_announcement", target)) {
        return { text: "Bạn không có quyền gửi thông báo tới nhóm này." };
      }
    }
    const prefix: "tgp" | "tga" = owner ? "tgp" : "tga";
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, tgManagerKey(userId), "broadcast", target, { target, body: body.slice(0, 1500) });
    return confirmView(prefix, nonce, `📢 Xem trước Broadcast → ${target === "all" ? "TẤT CẢ nhóm hoạt động 48h" : target}:\n\n${body.slice(0, 800)}`, "✅ Xác nhận gửi");
  }

  return null;
}

export async function handleTgExtendedCallback(
  data: string,
  context: {
    env: Env;
    actorId: string;
    chatId: string;
    messageId?: number;
    isDM: boolean;
    fetcher: typeof fetch;
    answerCb: (text: string) => Promise<void>;
  },
): Promise<TgRenderedView | null> {
  const { env, actorId, chatId, isDM, fetcher, answerCb } = context;
  const owner = isTgOwner(env, actorId);
  const actorKey = tgManagerKey(actorId);
  const scope = isDM ? `tg:dm:${actorId}` : `tg:${chatId}`;

  // 1. Conversation inline forget button (works in DM & Group)
  const chatMatch = data.match(/^tgchat:f:([0-9a-f]{32})$/);
  if (chatMatch) {
    const nonce = chatMatch[1];
    const now = Date.now();
    const btn = await env.LLM_USAGE_DB.prepare(
      "SELECT session_key, epoch FROM ai_conversation_buttons WHERE nonce = ? AND kind = 'button' AND consumed_at IS NULL AND expires_at > ?",
    ).bind(nonce, now).first<{ session_key: string; epoch: number }>();
    if (!btn) {
      await answerCb("Nút đã hết hạn hoặc đã dùng.");
      return null;
    }
    const store = new Conversations(env.LLM_USAGE_DB);
    const st = await store.state(btn.session_key, now);
    if (!st || st.enabled !== 1 || st.epoch !== btn.epoch) {
      await answerCb("Phiên memory đã thay đổi.");
      return null;
    }
    await store.forget(btn.session_key);
    await answerCb("Đã xóa memory phiên này.");
    return { text: "🆕 Đã xóa memory cuộc trò chuyện này. Tin nhắn tiếp theo sẽ bắt đầu chủ đề mới." };
  }

  // 2. Group /settings inline panel callbacks
  const setMatch = data.match(/^tgset:(a|m|h|v|f|s|x|r):([0-9a-f]{32}):(\d{1,6})$/);
  if (setMatch) {
    if (isDM) { await answerCb("/settings chỉ dùng trong nhóm."); return null; }
    const [, act, key, revStr] = setMatch;
    const rev = Number(revStr);
    const now = Date.now();
    const d = await env.LLM_USAGE_DB.prepare(
      "SELECT * FROM bot_settings_drafts WHERE nonce = ? AND actor_id = ? AND scope_id = ? AND revision = ? AND consumed_at IS NULL AND expires_at > ?",
    ).bind(key, actorKey, scope, rev, now).first<TgSettingsDraft>();
    if (!d) { await answerCb("Bản nháp đã cũ hoặc không phải của bạn."); return null; }

    const where = "nonce = ? AND actor_id = ? AND scope_id = ? AND revision = ? AND consumed_at IS NULL AND expires_at > ?";
    const args = [key, actorKey, scope, rev, now];

    if (act === "x") {
      await env.LLM_USAGE_DB.prepare(`UPDATE bot_settings_drafts SET consumed_at = ? WHERE ${where}`).bind(now, ...args).run();
      await answerCb("Đã hủy bản nháp.");
      return { text: "❌ Đã hủy bản nháp /settings. Cấu hình nhóm không thay đổi." };
    }
    const caps = await tgSettingsCaps(env, actorId, scope);
    if (!caps.any) { await answerCb("Quyền cấu hình đã bị thu hồi."); return null; }
    if (act === "r") {
      await env.LLM_USAGE_DB.prepare(`UPDATE bot_settings_drafts SET consumed_at = ? WHERE ${where}`).bind(now, ...args).run();
      await answerCb("Đã tải lại cấu hình mới nhất.");
      return openTgSettingsDraft(env, actorId, scope);
    }
    if (act === "s") {
      const live = await env.LLM_USAGE_DB.prepare("SELECT * FROM bot_ai_settings WHERE scope_id = ?").bind(scope).first<{
        ai_enabled: number; memory_enabled: number; shared_context_mode?: string; vision_enabled?: number; code_file_enabled?: number;
      }>();
      if (live) {
        if (d.ai_enabled !== live.ai_enabled && !caps.ai) { await answerCb("Thiếu quyền AI."); return null; }
        if ((d.memory_enabled !== live.memory_enabled || (d.shared_context_mode ?? "off") !== (live.shared_context_mode ?? "off")) && !caps.memory) {
          await answerCb("Thiếu quyền Memory."); return null;
        }
        if (((d.vision_enabled ?? 1) !== (live.vision_enabled ?? 1) || (d.code_file_enabled ?? 1) !== (live.code_file_enabled ?? 1)) && !caps.features) {
          await answerCb("Thiếu quyền Vision/File."); return null;
        }
      }
      const shared: SharedContextMode = d.shared_context_mode === "reply_and_thread" ? "reply_and_thread" : "off";
      const vision = d.vision_enabled === 0 ? 0 : 1;
      const codeFile = d.code_file_enabled === 0 ? 0 : 1;
      const res = await env.LLM_USAGE_DB.batch([
        env.LLM_USAGE_DB.prepare(
          `UPDATE bot_ai_settings
           SET ai_enabled = ?, memory_enabled = ?, shared_context_mode = ?, vision_enabled = ?, code_file_enabled = ?, version = version + 1, update_nonce = ?
           WHERE scope_id = ? AND version = ? AND (? = 1 OR EXISTS(SELECT 1 FROM bot_managers WHERE user_id = ?)) AND EXISTS(SELECT 1 FROM bot_settings_drafts WHERE ${where})`,
        ).bind(d.ai_enabled, d.memory_enabled, shared, vision, codeFile, d.nonce, scope, d.expected_version, owner ? 1 : 0, actorKey, ...args),
        env.LLM_USAGE_DB.prepare(
          `INSERT INTO bot_settings_audit(actor_id, scope_id, version, created_at)
           SELECT ?, scope_id, version, ? FROM bot_ai_settings WHERE scope_id = ? AND update_nonce = ?
           AND EXISTS(SELECT 1 FROM bot_settings_drafts WHERE ${where})`,
        ).bind(actorKey, now, scope, d.nonce, ...args),
        env.LLM_USAGE_DB.prepare(
          `UPDATE bot_settings_drafts SET consumed_at = ? WHERE ${where}
           AND EXISTS(SELECT 1 FROM bot_ai_settings WHERE scope_id = ? AND update_nonce = ?)`,
        ).bind(now, ...args, scope, d.nonce),
      ]);
      if (res[0].meta.changes !== 1) {
        await answerCb("Chưa lưu: cấu hình đã thay đổi.");
        return { text: "⚠️ Chưa lưu vì cấu hình hoặc bản nháp đã cũ. Mở lại /settings để tải bản mới." };
      }
      await answerCb("Đã lưu cấu hình nhóm.");
      return { text: `✅ Đã lưu cấu hình AI cho nhóm ${scope}. Chính sách mới áp dụng ngay cho các yêu cầu tiếp theo.` };
    }

    const colMap: Record<string, [string, unknown, boolean]> = {
      a: ["ai_enabled", 1 - d.ai_enabled, caps.ai],
      m: ["memory_enabled", 1 - d.memory_enabled, caps.memory],
      h: ["shared_context_mode", d.shared_context_mode === "reply_and_thread" ? "off" : "reply_and_thread", caps.memory],
      v: ["vision_enabled", d.vision_enabled === 0 ? 1 : 0, caps.features],
      f: ["code_file_enabled", d.code_file_enabled === 0 ? 1 : 0, caps.features],
    };
    const [col, val, allowed] = colMap[act];
    if (!allowed) { await answerCb("Chủ bot chưa cấp quyền chỉnh mục này."); return null; }
    const upd = await env.LLM_USAGE_DB.prepare(`UPDATE bot_settings_drafts SET ${col} = ?, revision = revision + 1 WHERE ${where}`)
      .bind(val, ...args).run();
    if (upd.meta.changes !== 1) { await answerCb("Bản nháp đã cũ."); return null; }
    await answerCb("Đã cập nhật bản nháp.");
    return renderTgSettingsDraft({ ...d, [col]: val, revision: d.revision + 1 }, caps);
  }

  // 3. Global Emergency /ai_control callbacks (DM only)
  if (data.startsWith("tgai:")) {
    if (!isDM) { await answerCb("Chỉ dùng trong DM."); return null; }
    const canPause = owner || await tgActorHasCapability(env, actorId, "emergency_pause_global");
    if (!canPause) { await answerCb("Bạn không có quyền điều khiển AI toàn bot."); return null; }
    if (data === "tgai:p" || data === "tgai:r") {
      if (data === "tgai:r" && !owner) { await answerCb("Chỉ chủ bot mới được bật lại AI toàn bot."); return null; }
      const nextAi = data === "tgai:p" ? 0 : 1;
      const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "global_ai_toggle", GLOBAL, { ai_enabled: nextAi });
      await answerCb("Mở xác nhận.");
      return {
        text: `🛑 Xác nhận ${nextAi ? "BẬT LẠI" : "TẠM DỪNG"} AI toàn hệ thống? Áp dụng mọi nhóm/server và DM.\n⏳ Hiệu lực 120 giây.`,
        replyMarkup: {
          inline_keyboard: [[
            { text: "✅ Xác nhận", callback_data: `tgai:c:${nonce}` },
            { text: "❌ Hủy", callback_data: `tgai:x:${nonce}` },
          ]],
        },
      };
    }
    const aiConfirm = data.match(/^tgai:(c|x):([0-9a-f]{32})$/);
    if (aiConfirm) {
      const [, dec, nonce] = aiConfirm;
      const now = Date.now();
      if (dec === "x") {
        await env.LLM_USAGE_DB.prepare("UPDATE bot_panel_actions SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL")
          .bind(now, nonce, actorKey).run();
        await answerCb("Đã hủy.");
        return renderTgAiControl(env, actorId);
      }
      const rec = await env.LLM_USAGE_DB.prepare(
        "SELECT payload FROM bot_panel_actions WHERE nonce = ? AND actor_id = ? AND action = 'global_ai_toggle' AND consumed_at IS NULL AND expires_at > ?",
      ).bind(nonce, actorKey, now).first<{ payload: string }>();
      if (!rec) { await answerCb("Xác nhận đã hết hạn."); return null; }
      const nextAi = (JSON.parse(rec.payload) as { ai_enabled?: number }).ai_enabled === 1 ? 1 : 0;
      if (nextAi === 1 && !owner) { await answerCb("Chỉ chủ bot mới được bật lại AI."); return null; }
      const claim = await env.LLM_USAGE_DB.prepare(
        "UPDATE bot_panel_actions SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?",
      ).bind(now, nonce, actorKey, now).run();
      if (claim.meta.changes !== 1) { await answerCb("Xác nhận đã dùng."); return null; }
      await env.LLM_USAGE_DB.batch([
        env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES ('global')"),
        env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET ai_enabled = ?, version = version + 1 WHERE scope_id = 'global'").bind(nextAi),
        env.LLM_USAGE_DB.prepare("INSERT INTO bot_panel_audit(actor_id, action, target_id, detail, created_at) VALUES (?, 'global_ai_toggle', 'global', ?, ?)")
          .bind(actorKey, nextAi ? "resume" : "pause", now),
      ]);
      await answerCb(nextAi ? "Đã bật lại AI toàn bot." : "Đã tạm dừng AI toàn bot.");
      return renderTgAiControl(env, actorId);
    }
    return null;
  }

  // 4. Dashboard pagination callback
  const dashMatch = data.match(/^tgdash:(\d{1,4})$/);
  if (dashMatch) {
    if (!isDM || !owner) { await answerCb("Chỉ chủ bot xem dashboard tổng quan."); return null; }
    await answerCb("Đã cập nhật.");
    return renderTgDashboard(env, actorId, null, Number(dashMatch[1]));
  }

  // 5. Bot-only cleanup confirm/cancel
  const cleanMatch = data.match(/^tgclean:(c|x):([0-9a-f]{32})$/);
  if (cleanMatch) {
    const [, dec, nonce] = cleanMatch;
    const now = Date.now();
    if (dec === "x") {
      await env.LLM_USAGE_DB.prepare("UPDATE bot_panel_actions SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL")
        .bind(now, nonce, actorKey).run();
      await answerCb("Đã hủy.");
      return { text: "❌ Đã hủy dọn tin nhắn bot." };
    }
    const pending = await env.LLM_USAGE_DB.prepare(
      "SELECT payload FROM bot_panel_actions WHERE nonce = ? AND actor_id = ? AND action = 'tg_clean_bot' AND consumed_at IS NULL AND expires_at > ?",
    ).bind(nonce, actorKey, now).first<{ payload: string }>();
    if (!pending) { await answerCb("Xác nhận đã hết hạn."); return null; }
    const payload = JSON.parse(pending.payload) as { chatId: string; scopeId: string; amount: number };
    if (!await tgActorHasCapability(env, actorId, "clean_bot_messages", payload.scopeId)) {
      await answerCb("Bạn không còn quyền clean_bot_messages.");
      return null;
    }
    const claim = await env.LLM_USAGE_DB.prepare(
      "UPDATE bot_panel_actions SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?",
    ).bind(now, nonce, actorKey, now).run();
    if (claim.meta.changes !== 1) { await answerCb("Xác nhận đã dùng."); return null; }
    const rows = await env.LLM_USAGE_DB.prepare(
      "SELECT message_id FROM ai_message_topics WHERE platform = 'telegram' AND channel_id = ? AND speaker_id = 'bot' ORDER BY created_at DESC LIMIT ?",
    ).bind(payload.chatId, Math.max(1, Math.min(50, payload.amount))).all<{ message_id: string }>();
    let deleted = 0;
    for (const r of rows.results) {
      if (!/^\d{1,20}$/.test(r.message_id)) continue;
      const res = await telegramApiJson(env.TELEGRAM_BOT_TOKEN!, "deleteMessage", {
        chat_id: payload.chatId,
        message_id: Number(r.message_id),
      }, fetcher);
      if (res.ok) deleted += 1;
    }
    await env.LLM_USAGE_DB.prepare(
      "INSERT INTO bot_panel_audit(actor_id, action, target_id, detail, created_at) VALUES (?, 'clean_bot_messages', ?, ?, ?)",
    ).bind(actorKey, payload.scopeId, `deleted=${deleted}/${rows.results.length}`, now).run();
    await answerCb(`Đã xóa ${deleted} tin nhắn của bot.`);
    return { text: `🧹 Đã xóa ${deleted}/${rows.results.length} tin nhắn gần nhất do chính bot gửi (không đụng tin thành viên).` };
  }

  // 6. Group moderation confirm/cancel
  const modMatch = data.match(/^tgmod:(c|x):([a-f0-9-]{36})$/);
  if (modMatch) {
    if (isDM) { await answerCb("Chỉ dùng trong nhóm."); return null; }
    const [, dec, id] = modMatch;
    const now = Date.now();
    const rec = await env.LLM_USAGE_DB.prepare(
      "SELECT id, kind, payload FROM bot_admin_actions WHERE id = ? AND actor_id = ? AND guild_id = ? AND status = 'pending' AND expires_at > ?",
    ).bind(id, actorKey, scope, now).first<{ id: string; kind: string; payload: string }>();
    if (!rec) { await answerCb("Xác nhận đã hết hạn hoặc không thuộc bạn."); return null; }
    if (dec === "x") {
      await env.LLM_USAGE_DB.batch([
        env.LLM_USAGE_DB.prepare("UPDATE bot_admin_actions SET status = 'cancelled' WHERE id = ?").bind(id),
        env.LLM_USAGE_DB.prepare("UPDATE bot_guild_audit SET status = 'cancelled' WHERE id = ?").bind(id),
      ]);
      await answerCb("Đã hủy.");
      return { text: "❌ Đã hủy thao tác quản trị." };
    }
    const p = JSON.parse(rec.payload) as { sub: TgModAction; chatId: string; targetUserId?: string; targetMessageId?: string; minutes?: number };
    const auth = await authorizeTgModeration(env, actorId, p.chatId, scope, p.sub, p.targetUserId, fetcher);
    if (!auth.ok) {
      await answerCb("Quyền đã thay đổi.");
      return { text: `⛔ ${auth.reason}` };
    }
    const claim = await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("UPDATE bot_admin_actions SET status = 'executing' WHERE id = ? AND status = 'pending' AND expires_at > ?").bind(id, now),
      env.LLM_USAGE_DB.prepare("UPDATE bot_guild_audit SET status = 'executing' WHERE id = ? AND status = 'pending'").bind(id),
    ]);
    if (claim[0].meta.changes !== 1) { await answerCb("Thao tác đã được xác nhận."); return null; }

    const token = env.TELEGRAM_BOT_TOKEN!;
    let ok = false;
    if (p.sub === "delete" && p.targetMessageId) {
      ok = (await telegramApiJson(token, "deleteMessage", { chat_id: p.chatId, message_id: Number(p.targetMessageId) }, fetcher)).ok;
    } else if (p.sub === "mute" && p.targetUserId && p.minutes) {
      ok = (await telegramApiJson(token, "restrictChatMember", {
        chat_id: p.chatId,
        user_id: Number(p.targetUserId),
        permissions: { can_send_messages: false },
        until_date: Math.floor(Date.now() / 1000) + p.minutes * 60,
      }, fetcher)).ok;
    } else if (p.sub === "unmute" && p.targetUserId) {
      ok = (await telegramApiJson(token, "restrictChatMember", {
        chat_id: p.chatId,
        user_id: Number(p.targetUserId),
        permissions: {
          can_send_messages: true, can_send_audios: true, can_send_documents: true,
          can_send_photos: true, can_send_videos: true, can_send_other_messages: true,
        },
      }, fetcher)).ok;
    } else if (p.sub === "kick" && p.targetUserId) {
      const banned = await telegramApiJson(token, "banChatMember", { chat_id: p.chatId, user_id: Number(p.targetUserId) }, fetcher);
      if (banned.ok) {
        await telegramApiJson(token, "unbanChatMember", { chat_id: p.chatId, user_id: Number(p.targetUserId), only_if_banned: true }, fetcher);
        ok = true;
      }
    } else if (p.sub === "ban" && p.targetUserId) {
      ok = (await telegramApiJson(token, "banChatMember", { chat_id: p.chatId, user_id: Number(p.targetUserId), revoke_messages: false }, fetcher)).ok;
    }
    const finalStatus = ok ? "completed" : "failed";
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("UPDATE bot_admin_actions SET status = ? WHERE id = ?").bind(finalStatus, id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_guild_audit SET status = ? WHERE id = ?").bind(finalStatus, id),
    ]);
    await answerCb(ok ? "Đã thực thi." : "Telegram từ chối thao tác.");
    return { text: ok ? `✅ Đã thực thi /moderate ${p.sub} (${p.targetUserId ?? `#${p.targetMessageId}`}).` : `⚠️ Telegram trả lỗi khi thực thi /moderate ${p.sub}. Kiểm tra thứ bậc quyền trong nhóm.` };
  }

  // 7. 7-Tab Owner DM Panel & Delegated Manager Panel callbacks (DM only)
  if (!data.startsWith("tgp:") && !data.startsWith("tga:")) return null;
  if (!isDM) { await answerCb("Panel chỉ dùng trong DM."); return null; }
  const isOwnerNamespace = data.startsWith("tgp:");
  if (isOwnerNamespace && !owner) { await answerCb("Chỉ chủ bot được dùng Owner Panel."); return null; }

  let mgrInfo: { profile: NonNullable<Awaited<ReturnType<typeof getManagerProfile>>>; effective: Set<ManagerCapability> } | null = null;
  let allowedTabs: Set<TgTab> | undefined;
  if (!owner) {
    mgrInfo = await effectiveManagerCapabilities(env.LLM_USAGE_DB, actorKey);
    if (!mgrInfo) { await answerCb("Bạn không có quyền quản lí."); return null; }
    allowedTabs = managerAllowedTabs(mgrInfo.effective);
  }
  const prefix: "tgp" | "tga" = owner ? "tgp" : "tga";

  // Confirm / Cancel pending panel action
  const actMatch = data.match(/^(?:tgp|tga):(ac|ax):([0-9a-f]{32})$/);
  if (actMatch) {
    const [, dec, nonce] = actMatch;
    if (dec === "ax") {
      await env.LLM_USAGE_DB.prepare("UPDATE bot_panel_actions SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL")
        .bind(Date.now(), nonce, actorKey).run();
      await answerCb("Đã hủy.");
      return { text: "❌ Đã hủy thao tác chờ xác nhận." };
    }
    await answerCb("Đang xử lý...");
    return executeTgPanelAction(env, actorId, nonce, owner, fetcher);
  }

  // Tab switch
  const tabMatch = data.match(/^(?:tgp|tga):tab:(ov|mg|sv|po|au|bc|dc)$/);
  if (tabMatch) {
    const tab = tabMatch[1] as TgTab;
    if (allowedTabs && !allowedTabs.has(tab)) { await answerCb("Bạn chưa được cấp quyền mục này."); return null; }
    await answerCb("Đã chuyển tab.");
    if (tab === "ov") return owner ? renderTgOwnerOverview(env) : renderTgManagerOverview(env, actorId);
    if (tab === "mg") return owner ? renderTgManagersTab(env) : null;
    if (tab === "sv") return renderTgServersTab(env, { prefix, allowedScopes: mgrInfo?.profile.allowedScopes, allowedTabs });
    if (tab === "po") return owner ? renderTgPolicyTab(env) : null;
    if (tab === "au") return renderTgAuditTab(env, { prefix, allowedTabs, includeOwnerAudit: owner });
    if (tab === "bc") return renderTgBroadcastTab(owner, prefix, allowedTabs);
    if (tab === "dc") return owner ? renderTgDiscordBridgeTab(env) : null;
  }

  // Manager Detail / Preset / Single Capability Toggle / Revoke (Owner only)
  if (owner && data.startsWith("tgp:mg:")) {
    const targetId = data.slice("tgp:mg:".length);
    if (!validManagerId(targetId)) { await answerCb("ID không hợp lệ."); return null; }
    await answerCb("Mở chi tiết Manager.");
    return (await renderTgManagerDetail(env, targetId)) ?? { text: "Không tìm thấy Manager này." };
  }
  if (owner && data.startsWith("tgp:mp:")) {
    const m = data.match(/^tgp:mp:((?:tg:)?\d{1,20}):(o|p|m)$/);
    if (!m) { await answerCb("Preset không hợp lệ."); return null; }
    const [, targetId, code] = m;
    const preset = PRESET_CODES[code];
    const caps = [...MANAGER_PRESETS[preset]];
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "update_manager_perms", targetId, { capabilities: caps });
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, `Xác nhận đổi Preset cho ${targetId} sang ${preset} (${caps.length}/12 quyền)?`);
  }
  if (owner && data.startsWith("tgp:mc:")) {
    const m = data.match(/^tgp:mc:((?:tg:)?\d{1,20}):(\d{1,2})$/);
    if (!m) { await answerCb("Quyền không hợp lệ."); return null; }
    const [, targetId, idxStr] = m;
    const cap = MANAGER_CAPABILITIES[Number(idxStr)];
    if (!cap) { await answerCb("Quyền không hợp lệ."); return null; }
    const profile = await getManagerProfile(env.LLM_USAGE_DB, targetId);
    if (!profile) { await answerCb("Manager không tồn tại."); return null; }
    const next = new Set(profile.capabilities);
    const adding = !next.has(cap);
    if (adding) next.add(cap); else next.delete(cap);
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "update_manager_perms", targetId, { capabilities: [...next] });
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, `Xác nhận ${adding ? "BẬT" : "TẮT"} quyền "${CAPABILITY_LABELS[cap]}" (${cap}) cho ${targetId}?`);
  }
  if (owner && data.startsWith("tgp:mr:")) {
    const targetId = data.slice("tgp:mr:".length);
    if (!validManagerId(targetId)) { await answerCb("ID không hợp lệ."); return null; }
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "revoke_manager", targetId, {});
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, `🗑️ Xác nhận THU HỒI toàn bộ quyền Manager của ${targetId}?`, "🗑️ Xác nhận thu hồi");
  }

  // Global Policy Ceiling & Defaults (Owner only)
  if (owner && data === "tgp:cl") {
    await answerCb("Mở trần quyền Manager.");
    return renderTgCeilingView(env);
  }
  if (owner && data.startsWith("tgp:cs:")) {
    const cap = MANAGER_CAPABILITIES[Number(data.slice("tgp:cs:".length))];
    if (!cap) { await answerCb("Quyền không hợp lệ."); return null; }
    const cur = await getManagerPolicyCeiling(env.LLM_USAGE_DB);
    const opening = !cur.has(cap);
    if (opening) cur.add(cap); else cur.delete(cap);
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "update_ceiling", "global", { capabilities: [...cur] });
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, `🔒 Xác nhận ${opening ? "MỞ" : "KHÓA"} trần quyền toàn cục cho "${CAPABILITY_LABELS[cap]}" (${cap})?`);
  }
  if (owner && data.startsWith("tgp:pt:")) {
    const code = data.slice("tgp:pt:".length);
    const defaults = await getGlobalDefaults(env.LLM_USAGE_DB);
    const map: Record<string, [string, string]> = {
      s: ["default_shared_context_mode", defaults.sharedContextMode === "reply_and_thread" ? "off" : "reply_and_thread"],
      v: ["default_vision_enabled", defaults.visionEnabled ? "0" : "1"],
      c: ["default_code_file_enabled", defaults.codeFileEnabled ? "0" : "1"],
    };
    const entry = map[code];
    if (!entry) { await answerCb("Chính sách không hợp lệ."); return null; }
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "update_global_default", entry[0], { key: entry[0], value: entry[1] });
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, `Xác nhận đổi mặc định toàn cục ${entry[0]} → ${entry[1]}?`);
  }
  if (owner && data === "tgp:st") {
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "cleanup_stuck", "global", {});
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, "🧹 Xác nhận dọn các job bị kẹt quá lease và giải phóng lock hết hạn?");
  }

  // Server/Group inventory filter, detail, AI toggle, block
  const sfMatch = data.match(/^(?:tgp|tga):sf:(a|d|t|p):(\d{1,4})$/);
  if (sfMatch) {
    if (allowedTabs && !allowedTabs.has("sv")) { await answerCb("Thiếu quyền xem nhóm."); return null; }
    await answerCb("Đã lọc.");
    return renderTgServersTab(env, {
      filter: sfMatch[1] as "a" | "d" | "t" | "p",
      page: Number(sfMatch[2]),
      prefix,
      allowedScopes: mgrInfo?.profile.allowedScopes,
      allowedTabs,
    });
  }
  const svMatch = data.match(/^(?:tgp|tga):sv:((?:tg:)?-?\d{1,20})$/);
  if (svMatch) {
    const scopeId = svMatch[1];
    if (!owner && (!allowedTabs?.has("sv") || !scopeAllowed(mgrInfo!.profile.allowedScopes, scopeId))) {
      await answerCb("Nhóm ngoài phạm vi quản lí."); return null;
    }
    const [canAi, canQuota] = await Promise.all([
      tgActorHasCapability(env, actorId, "manage_guild_ai", scopeId),
      tgActorHasCapability(env, actorId, "manage_quota_policy", scopeId),
    ]);
    await answerCb("Mở chi tiết nhóm.");
    return renderTgServerDetail(env, scopeId, { owner, canAi, canQuota, prefix, allowedTabs });
  }
  const saMatch = data.match(/^(?:tgp|tga):sa:((?:tg:)?-?\d{1,20})$/);
  if (saMatch) {
    const scopeId = saMatch[1];
    if (!await tgActorHasCapability(env, actorId, "manage_guild_ai", scopeId)) {
      await answerCb("Bạn không có quyền bật/tắt AI nhóm này."); return null;
    }
    const cur = await env.LLM_USAGE_DB.prepare("SELECT ai_enabled FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId).first<{ ai_enabled: number }>();
    const nextAi = cur?.ai_enabled === 0 ? 1 : 0;
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "srv_toggle_ai", scopeId, { ai_enabled: nextAi });
    await answerCb("Mở xác nhận.");
    return confirmView(prefix, nonce, `Xác nhận ${nextAi ? "BẬT" : "TẮT"} AI cho nhóm ${scopeId}?`);
  }
  if (owner && data.startsWith("tgp:sb:")) {
    const scopeId = data.slice("tgp:sb:".length);
    if (!validScopeId(scopeId)) { await answerCb("Nhóm không hợp lệ."); return null; }
    const cur = await env.LLM_USAGE_DB.prepare("SELECT blocked FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId).first<{ blocked: number }>();
    const nextBlocked = cur?.blocked === 1 ? 0 : 1;
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "srv_block", scopeId, { blocked: nextBlocked });
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, `Xác nhận ${nextBlocked ? "CHẶN VĨNH VIỄN" : "BỎ CHẶN"} nhóm ${scopeId}?`);
  }

  // Audit pagination
  const auMatch = data.match(/^(?:tgp|tga):au:(\d{1,4})$/);
  if (auMatch) {
    if (allowedTabs && !allowedTabs.has("au")) { await answerCb("Thiếu quyền xem audit."); return null; }
    await answerCb("Đã cập nhật.");
    return renderTgAuditTab(env, { page: Number(auMatch[1]), prefix, allowedTabs, includeOwnerAudit: owner });
  }

  return null;
}
