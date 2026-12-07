import { getGlobalDefaults, type SharedContextMode } from "./bot-settings";
import { Conversations } from "./conversations";
import type { Env } from "./llm-queue";
import {
  loadDirectoryLabels,
  translateAuditAction,
  translateOutcome,
} from "./panel-labels";
import {
  CAPABILITY_LABELS,
  effectiveManagerCapabilities,
  getManagerPolicyCeiling,
  getManagerProfile,
  inferPreset,
  MANAGER_PRESETS,
  parseAllowedScopes,
  parseCapabilities,
  PRESET_LABELS,
  sanitizeCapabilities,
  scopeAllowed,
  serializeAllowedScopes,
  TELEGRAM_CAPABILITIES,
  type ManagerCapability,
  type ManagerPreset,
} from "./permissions";
import { DAILY_REQUEST_LIMIT, vietnamDate } from "./request-budget";
import { sendTelegramChunk, telegramOwnerIds } from "./telegram";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const CONFIRM_TTL_MS = 120_000;
const SETTINGS_DRAFT_TTL_MS = 15 * 60_000;
const GLOBAL_TG = "global_telegram";

type TgTab = "ov" | "mg" | "sv" | "po" | "au" | "bc";
type TgButton = { text: string; callback_data: string } | { text: string; web_app: { url: string } };
export interface TgRenderedView {
  text: string;
  replyMarkup?: { inline_keyboard: TgButton[][] };
}

const TG_CAP_SET = new Set<string>(TELEGRAM_CAPABILITIES);
const tgManagerKey = (userId: string): string => `tg:${userId}`;
const validTgScopeId = (s: string): boolean => /^tg:-\d{1,20}$/.test(s);
const validTgManagerId = (s: string): boolean => /^tg:\d{1,20}$/.test(s);
const tgUserId = (s: string): boolean => /^\d{1,20}$/.test(s);
const nonceHex = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");

const PRESET_CODES: Record<string, Exclude<ManagerPreset, "custom">> = {
  o: "observer",
  p: "operator",
  m: "moderator",
};

const CAP_SHORT_LABELS: Record<ManagerCapability, string> = {
  view_dashboard: "Xem báo cáo",
  view_servers: "Xem nhóm",
  view_audit_logs: "Xem lịch sử",
  manage_guild_ai: "Bật/tắt AI",
  manage_guild_memory: "Trí nhớ nhóm",
  manage_ai_features: "Ảnh & Tệp code",
  manage_quota_policy: "Hạn mức ngày",
  use_moderation: "Quản lý TV",
  use_automod: "Bộ lọc tự động",
  clean_bot_messages: "Dọn tin bot",
  send_announcement: "Gửi thông báo",
  emergency_pause_global: "Dừng khẩn cấp",
};

function normalizeTgScopeInput(raw: string): string {
  const trimmed = raw.trim();
  if (/^-\d{1,20}$/.test(trimmed)) return `tg:${trimmed}`;
  return trimmed;
}

function sanitizeTgScopes(input: string): "*" | string[] {
  const t = input.trim();
  if (!t || t === "*") return "*";
  const unique: string[] = [];
  for (const part of t.split(/[\s,]+/).filter(Boolean)) {
    const norm = normalizeTgScopeInput(part);
    if (validTgScopeId(norm) && !unique.includes(norm)) {
      unique.push(norm);
      if (unique.length >= 25) break;
    }
  }
  return unique.length ? unique : "*";
}

function inferTgPreset(caps: Set<ManagerCapability>): ManagerPreset {
  for (const preset of ["observer", "operator", "moderator"] as const) {
    const expected = MANAGER_PRESETS[preset].filter(c => TG_CAP_SET.has(c));
    if (caps.size === expected.length && expected.every(c => caps.has(c))) return preset;
  }
  return inferPreset(caps);
}

function webAppRow(appOrigin?: string): TgButton[][] {
  if (!appOrigin || !/^https:\/\//i.test(appOrigin)) return [];
  return [[{ text: "📱 Mở Ứng dụng Quản lý Yuuka", web_app: { url: `${appOrigin}/telegram/app` } }]];
}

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
    ["ov", "🏠 Tổng quan"],
    ["mg", "👥 Quản trị"],
    ["sv", "💬 Nhóm chat"],
    ["po", "⚙️ Cài đặt"],
    ["au", "📋 Lịch sử"],
    ["bc", "📢 Thông báo"],
  ];
  const visible = all.filter(([key]) => !allowed || allowed.has(key));
  const buttons: TgButton[] = visible.map(([key, label]) => ({
    text: key === active ? `• ${label}` : label,
    callback_data: `${prefix}:tab:${key}`,
  }));
  const rows: TgButton[][] = [];
  for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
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
    text: `${text}\n\n⏳ Xác nhận có hiệu lực trong 2 phút.`,
    replyMarkup: {
      inline_keyboard: [[
        { text: confirmLabel, callback_data: `${prefix}:ac:${nonce}` },
        { text: "❌ Hủy", callback_data: `${prefix}:ax:${nonce}` },
      ]],
    },
  };
}

function managerAllowedTabs(effective: Set<ManagerCapability>): Set<TgTab> {
  const tabs = new Set<TgTab>(["ov"]);
  if (
    effective.has("view_servers")
    || effective.has("manage_guild_ai")
    || effective.has("manage_guild_memory")
    || effective.has("manage_ai_features")
    || effective.has("manage_quota_policy")
  ) tabs.add("sv");
  if (effective.has("view_audit_logs")) tabs.add("au");
  if (effective.has("send_announcement")) tabs.add("bc");
  return tabs;
}

// --- TELEGRAM-ONLY OWNER DM PANEL & DELEGATED MANAGER PANEL ---

export async function renderTgOwnerOverview(env: Env, appOrigin?: string): Promise<TgRenderedView> {
  const today = vietnamDate();
  const cutoff = Date.now() - 48 * 60 * 60_000;
  const [mgrs, globalRows, ceiling, activeScopes, todayUsage, pendingJobs] = await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare("SELECT user_id FROM bot_managers WHERE user_id LIKE 'tg:%' ORDER BY created_at DESC LIMIT 25"),
    env.LLM_USAGE_DB.prepare("SELECT scope_id, ai_enabled FROM bot_ai_settings WHERE scope_id IN ('global', 'global_telegram')"),
    env.LLM_USAGE_DB.prepare("SELECT value FROM bot_global_policy WHERE key = 'manager_policy_ceiling'"),
    env.LLM_USAGE_DB.prepare("SELECT COUNT(DISTINCT guild_id) AS n FROM ai_jobs WHERE created_at >= ? AND guild_id LIKE 'tg:-%'").bind(cutoff),
    env.LLM_USAGE_DB.prepare("SELECT COALESCE(SUM(request_count), 0) AS n FROM daily_ai_requests WHERE day = ? AND guild_id LIKE 'tg:%'").bind(today),
    env.LLM_USAGE_DB.prepare("SELECT COUNT(*) AS n FROM ai_jobs WHERE status != 'completed' AND guild_id LIKE 'tg:%'"),
  ]);
  const gRows = globalRows.results as Array<{ scope_id: string; ai_enabled?: number }>;
  const masterPaused = gRows.some(r => r.scope_id === "global" && r.ai_enabled === 0);
  const tgPaused = gRows.some(r => r.scope_id === GLOBAL_TG && r.ai_enabled === 0);
  const aiOn = !masterPaused && !tgPaused;

  let ceilingCount: number = TELEGRAM_CAPABILITIES.length;
  const rawCeiling = (ceiling.results[0] as { value?: string } | undefined)?.value;
  if (rawCeiling) {
    try { ceilingCount = sanitizeCapabilities(JSON.parse(rawCeiling)).filter(c => TG_CAP_SET.has(c)).length; } catch { /* default */ }
  }
  const tgCount = mgrs.results.length;
  const activeCount = (activeScopes.results[0] as { n?: number } | undefined)?.n ?? 0;
  const todayCount = (todayUsage.results[0] as { n?: number } | undefined)?.n ?? 0;
  const pendingCount = (pendingJobs.results[0] as { n?: number } | undefined)?.n ?? 0;

  const text = [
    "🎛️ Yuuka · Bảng Quản Lý Telegram (Chủ bot)",
    "────────────────────────",
    `• AI trên Telegram: ${aiOn ? "🟢 Đang hoạt động" : "🔴 Đang tạm dừng"}`,
    `• Quản trị viên Telegram: ${tgCount} người`,
    `• Giới hạn quyền chung: ${ceilingCount}/${TELEGRAM_CAPABILITIES.length} quyền đang mở`,
    `• Nhóm Telegram hoạt động (48 giờ): ${activeCount}`,
    `• Lượt hỏi AI hôm nay (${today}): ${todayCount.toLocaleString("vi-VN")} (mặc định ${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")}/nhóm)`,
    `• Câu hỏi đang chờ trả lời: ${pendingCount}`,
    "",
    "💡 Bấm nút \"📱 Mở Ứng dụng Quản lý Yuuka\" bên dưới để quản lý trực quan dạng ứng dụng ngay trong Telegram (phân quyền từng quản trị viên, chỉnh từng nhóm, gửi thông báo riêng từng nhóm lẻ...).",
    "",
    "Lệnh nhanh trong tin nhắn riêng:",
    "• /grant <ID> · /revoke <ID> — Thêm hoặc gỡ quản trị viên Telegram",
    "• /setscope <ID> <* hoặc ID nhóm> — Chọn nhóm quản trị viên được quản lý",
    "• /setquota <ID nhóm> <1..2000> — Đổi giới hạn lượt hỏi mỗi ngày",
    "• /broadcast <all|ID nhóm> <nội dung> — Gửi thông báo tới nhóm",
  ].join("\n");

  return {
    text,
    replyMarkup: {
      inline_keyboard: [
        ...webAppRow(appOrigin),
        [
          { text: aiOn ? "⏸️ Tạm dừng AI Telegram" : "▶️ Bật lại AI Telegram", callback_data: aiOn ? "tgai:p" : "tgai:r" },
          { text: "🔄 Tải lại", callback_data: "tgp:tab:ov" },
        ],
        ...tgTabRows("ov", "tgp"),
      ],
    },
  };
}

export async function renderTgManagerOverview(env: Env, tgActorId: string, appOrigin?: string): Promise<TgRenderedView | null> {
  const info = await effectiveManagerCapabilities(env.LLM_USAGE_DB, tgManagerKey(tgActorId));
  if (!info) return null;
  const tgEffective = new Set<ManagerCapability>([...info.effective].filter(c => TG_CAP_SET.has(c)));
  const allowedTabs = managerAllowedTabs(tgEffective);
  const scopesText = info.profile.allowedScopes === "*"
    ? "Tất cả nhóm Telegram"
    : info.profile.allowedScopes.filter(validTgScopeId).map(s => s.slice(3)).join(", ") || "Chưa gán nhóm";
  const capLines = [...tgEffective].map(c => `✅ ${CAPABILITY_LABELS[c]}`).join("\n")
    || "(Bạn chưa được mở quyền thao tác; vẫn được nhắn riêng & miễn giới hạn lượt hỏi)";
  const actionRow: TgButton[] = [{ text: "🔄 Tải lại", callback_data: "tga:tab:ov" }];
  if (tgEffective.has("emergency_pause_global")) {
    actionRow.unshift({ text: "⏸️ Dừng khẩn cấp AI Telegram", callback_data: "tgai:p" });
  }
  const presetLabel = PRESET_LABELS[inferTgPreset(new Set([...info.profile.capabilities].filter(c => TG_CAP_SET.has(c))))];
  return {
    text: [
      "🛡️ Yuuka · Bảng Quản Trị Viên Telegram",
      "────────────────────────",
      `• Mức quyền: ${presetLabel}`,
      `• Quyền đang có hiệu lực: ${tgEffective.size}/${TELEGRAM_CAPABILITIES.length}`,
      `• Nhóm được phân công: ${scopesText}`,
      "",
      "Các quyền Chủ bot đã mở cho bạn:",
      capLines,
      "",
      "💡 Bấm nút Ứng dụng bên dưới để thao tác nhanh & trực quan hơn.",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        ...webAppRow(appOrigin),
        actionRow,
        ...tgTabRows("ov", "tga", allowedTabs),
      ],
    },
  };
}

async function renderTgManagersTab(env: Env): Promise<TgRenderedView> {
  const [mgrRes, ceiling, labels] = await Promise.all([
    env.LLM_USAGE_DB.prepare(
      `SELECT m.user_id, p.preset, p.capabilities, p.allowed_scopes
       FROM bot_managers m
       LEFT JOIN bot_manager_profiles p ON p.user_id = m.user_id
       WHERE m.user_id LIKE 'tg:%'
       ORDER BY m.created_at DESC, m.user_id LIMIT 16`,
    ).all<{ user_id: string; preset?: string | null; capabilities?: string | null; allowed_scopes?: string | null }>(),
    getManagerPolicyCeiling(env.LLM_USAGE_DB),
    loadDirectoryLabels(env.LLM_USAGE_DB, "telegram", "manager"),
  ]);
  const rows = mgrRes.results;
  const tgCeilingCount = TELEGRAM_CAPABILITIES.filter(c => ceiling.has(c)).length;
  const lines = rows.map(r => {
    const preset = (r.preset ?? "moderator") as ManagerPreset;
    const caps = new Set([...parseCapabilities(r.capabilities, preset)].filter(c => TG_CAP_SET.has(c)));
    const scopes = parseAllowedScopes(r.allowed_scopes);
    const sc = scopes === "*" ? "Tất cả nhóm" : `${scopes.filter(validTgScopeId).length} nhóm`;
    const name = labels.get(r.user_id)?.displayName;
    const rawId = r.user_id.slice(3);
    return `• ${name ? `${name} (${rawId})` : rawId} · ${PRESET_LABELS[inferTgPreset(caps)]} (${caps.size}/${TELEGRAM_CAPABILITIES.length} quyền · ${sc})`;
  });

  const mgrButtons: TgButton[][] = [];
  for (let i = 0; i < rows.length; i += 2) {
    mgrButtons.push(rows.slice(i, i + 2).map(r => {
      const name = labels.get(r.user_id)?.displayName;
      return {
        text: `👤 ${(name || r.user_id.slice(3)).slice(0, 22)}`,
        callback_data: `tgp:mg:${r.user_id}`,
      };
    }));
  }

  return {
    text: [
      `👥 Quản trị viên Telegram (${rows.length} người)`,
      `Giới hạn quyền chung đang mở: ${tgCeilingCount}/${TELEGRAM_CAPABILITIES.length} quyền`,
      "────────────────────────",
      lines.join("\n") || "Chưa có quản trị viên Telegram nào.",
      "",
      "Chọn một quản trị viên bên dưới để bật/tắt từng quyền chi tiết hoặc chọn mức quyền nhanh.",
      "Thêm/gỡ nhanh: /grant <ID Telegram> · /revoke <ID Telegram>",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [{ text: `🔒 Giới hạn quyền chung (${tgCeilingCount}/${TELEGRAM_CAPABILITIES.length})`, callback_data: "tgp:cl" }],
        ...mgrButtons,
        ...tgTabRows("mg", "tgp"),
      ],
    },
  };
}

async function renderTgManagerDetail(env: Env, targetId: string): Promise<TgRenderedView | null> {
  if (!validTgManagerId(targetId)) return null;
  const [profile, ceiling, labels] = await Promise.all([
    getManagerProfile(env.LLM_USAGE_DB, targetId),
    getManagerPolicyCeiling(env.LLM_USAGE_DB),
    loadDirectoryLabels(env.LLM_USAGE_DB, "telegram"),
  ]);
  if (!profile) return null;
  const tgCaps = new Set([...profile.capabilities].filter(c => TG_CAP_SET.has(c)));
  const capButtons: TgButton[][] = [];
  for (let i = 0; i < TELEGRAM_CAPABILITIES.length; i += 2) {
    const pair = TELEGRAM_CAPABILITIES.slice(i, i + 2);
    capButtons.push(pair.map((cap, offset) => {
      const idx = i + offset;
      const on = tgCaps.has(cap);
      const blocked = !ceiling.has(cap);
      const icon = on ? (blocked ? "⚠️" : "✅") : "⬜";
      return { text: `${icon} ${CAP_SHORT_LABELS[cap]}`, callback_data: `tgp:mc:${targetId}:${idx}` };
    }));
  }
  const scopesText = profile.allowedScopes === "*"
    ? "Tất cả nhóm Telegram"
    : profile.allowedScopes.filter(validTgScopeId).map(s => labels.get(s)?.displayName || s.slice(3)).join(", ") || "Chưa gán nhóm";
  const label = labels.get(targetId);
  const titleName = label?.displayName ? `${label.displayName} (${targetId.slice(3)})` : targetId.slice(3);
  return {
    text: [
      `👤 Phân quyền Quản trị viên: ${titleName}`,
      "────────────────────────",
      ...(label?.note ? [`• Ghi chú: ${label.note}`] : []),
      `• Mức quyền: ${PRESET_LABELS[inferTgPreset(tgCaps)]} (${tgCaps.size}/${TELEGRAM_CAPABILITIES.length} quyền)`,
      `• Nhóm được quản lý: ${scopesText}`,
      `• Chú thích: ⚠️ = đang bị khóa ở Giới hạn quyền chung`,
      "",
      `Chọn nhóm quản lý nhanh: /setscope ${targetId.slice(3)} <* hoặc ID nhóm>`,
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "Chỉ xem", callback_data: `tgp:mp:${targetId}:o` },
          { text: "Vận hành", callback_data: `tgp:mp:${targetId}:p` },
          { text: "Điều hành đầy đủ", callback_data: `tgp:mp:${targetId}:m` },
        ],
        ...capButtons,
        [
          { text: "🗑️ Gỡ quản trị viên", callback_data: `tgp:mr:${targetId}` },
          { text: "◀ Quay lại", callback_data: "tgp:tab:mg" },
        ],
      ],
    },
  };
}

async function renderTgCeilingView(env: Env): Promise<TgRenderedView> {
  const ceiling = await getManagerPolicyCeiling(env.LLM_USAGE_DB);
  const openCount = TELEGRAM_CAPABILITIES.filter(c => ceiling.has(c)).length;
  const rows: TgButton[][] = [];
  for (let i = 0; i < TELEGRAM_CAPABILITIES.length; i += 2) {
    const pair = TELEGRAM_CAPABILITIES.slice(i, i + 2);
    rows.push(pair.map((cap, offset) => {
      const idx = i + offset;
      const open = ceiling.has(cap);
      return { text: `${open ? "✅" : "🔒"} ${CAP_SHORT_LABELS[cap]}`, callback_data: `tgp:cs:${idx}` };
    }));
  }
  return {
    text: [
      `🔒 Giới hạn quyền chung cho mọi Quản trị viên (${openCount}/${TELEGRAM_CAPABILITIES.length} mở)`,
      "────────────────────────",
      "Khóa một quyền ở đây sẽ tạm tắt ngay quyền đó trên TẤT CẢ quản trị viên Telegram (Chủ bot không bị ảnh hưởng).",
      "Bấm vào từng mục bên dưới để mở hoặc khóa:",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        ...rows,
        [{ text: "◀ Quay lại Quản trị", callback_data: "tgp:tab:mg" }],
      ],
    },
  };
}

async function renderTgServersTab(
  env: Env,
  options: { filter?: "a" | "o" | "p"; page?: number; prefix: "tgp" | "tga"; allowedScopes?: "*" | string[]; allowedTabs?: Set<TgTab> },
): Promise<TgRenderedView> {
  const filter = options.filter ?? "a";
  const page = Math.max(0, options.page ?? 0);
  const cutoff = Date.now() - 48 * 60 * 60_000;
  const today = vietnamDate();
  const [labels, batchRes] = await Promise.all([
    loadDirectoryLabels(env.LLM_USAGE_DB, "telegram", "scope"),
    env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare(
        "SELECT scope_id, ai_enabled, memory_enabled, shared_context_mode, daily_quota_override, blocked FROM bot_ai_settings WHERE scope_id LIKE 'tg:-%'",
      ),
      env.LLM_USAGE_DB.prepare(
        "SELECT guild_id, COUNT(*) AS jobs FROM ai_jobs WHERE created_at >= ? AND guild_id LIKE 'tg:-%' GROUP BY guild_id",
      ).bind(cutoff),
      env.LLM_USAGE_DB.prepare("SELECT guild_id, request_count FROM daily_ai_requests WHERE day = ? AND guild_id LIKE 'tg:-%'").bind(today),
    ]),
  ]);
  const [settingsRes, activeRes, usageRes] = batchRes;
  const map = new Map<string, { scope: string; name: string; ai: boolean; blocked: boolean; shared: boolean; quota: number; used: number; jobs: number }>();
  for (const r of settingsRes.results as Array<{ scope_id: string; ai_enabled: number; shared_context_mode?: string; daily_quota_override?: number | null; blocked?: number }>) {
    if (!validTgScopeId(r.scope_id)) continue;
    map.set(r.scope_id, {
      scope: r.scope_id,
      name: labels.get(r.scope_id)?.displayName || r.scope_id.slice(3),
      ai: r.ai_enabled === 1,
      blocked: r.blocked === 1,
      shared: r.shared_context_mode === "reply_and_thread",
      quota: typeof r.daily_quota_override === "number" ? r.daily_quota_override : DAILY_REQUEST_LIMIT,
      used: 0,
      jobs: 0,
    });
  }
  for (const r of activeRes.results as Array<{ guild_id: string; jobs: number }>) {
    if (!validTgScopeId(r.guild_id)) continue;
    const item = map.get(r.guild_id) ?? {
      scope: r.guild_id,
      name: labels.get(r.guild_id)?.displayName || r.guild_id.slice(3),
      ai: true,
      blocked: false,
      shared: false,
      quota: DAILY_REQUEST_LIMIT,
      used: 0,
      jobs: 0,
    };
    item.jobs = r.jobs;
    map.set(r.guild_id, item);
  }
  for (const r of usageRes.results as Array<{ guild_id: string; request_count: number }>) {
    const item = map.get(r.guild_id);
    if (item) item.used = r.request_count;
  }
  for (const [scopeId, lbl] of labels) {
    if (validTgScopeId(scopeId) && !map.has(scopeId)) {
      map.set(scopeId, {
        scope: scopeId,
        name: lbl.displayName || scopeId.slice(3),
        ai: true,
        blocked: false,
        shared: false,
        quota: DAILY_REQUEST_LIMIT,
        used: 0,
        jobs: 0,
      });
    }
  }

  let list = [...map.values()];
  if (options.allowedScopes && options.allowedScopes !== "*") {
    list = list.filter(x => scopeAllowed(options.allowedScopes!, x.scope));
  }
  if (filter === "o") list = list.filter(x => x.ai && !x.blocked);
  if (filter === "p") list = list.filter(x => !x.ai || x.blocked);
  list.sort((a, b) => b.jobs - a.jobs || a.scope.localeCompare(b.scope));

  const pageSize = 6;
  const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
  const curPage = Math.min(page, totalPages - 1);
  const slice = list.slice(curPage * pageSize, (curPage + 1) * pageSize);

  const lines = slice.map(x => {
    const icon = x.blocked ? "⛔" : x.ai ? "🟢" : "⏸️";
    return `${icon} ${x.name} · ${x.used}/${x.quota.toLocaleString("vi-VN")} lượt · ${x.shared ? "Nhiều người" : "1-1"} · ${x.jobs} tin/48h`;
  });

  const itemRows: TgButton[][] = [];
  for (let i = 0; i < slice.length; i += 2) {
    itemRows.push(slice.slice(i, i + 2).map(x => ({
      text: `💬 ${x.name.slice(0, 22)}`,
      callback_data: `${options.prefix}:sv:${x.scope}`,
    })));
  }

  return {
    text: [
      `💬 Danh sách Nhóm Telegram (${list.length} nhóm) · Trang ${curPage + 1}/${totalPages}`,
      "────────────────────────",
      lines.join("\n") || "Chưa có nhóm Telegram nào khớp bộ lọc.",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: filter === "a" ? "• Tất cả" : "Tất cả", callback_data: `${options.prefix}:sf:a:0` },
          { text: filter === "o" ? "• Đang bật" : "Đang bật", callback_data: `${options.prefix}:sf:o:0` },
          { text: filter === "p" ? "• Tắt/Chặn" : "Tắt/Chặn", callback_data: `${options.prefix}:sf:p:0` },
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
  opts: { owner: boolean; canAi: boolean; canMemory: boolean; canFeatures: boolean; canQuota: boolean; prefix: "tgp" | "tga"; allowedTabs?: Set<TgTab> },
): Promise<TgRenderedView> {
  const today = vietnamDate();
  const [labels, batchRes] = await Promise.all([
    loadDirectoryLabels(env.LLM_USAGE_DB, "telegram", "scope"),
    env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("SELECT * FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId),
      env.LLM_USAGE_DB.prepare("SELECT request_count FROM daily_ai_requests WHERE guild_id = ? AND day = ?").bind(scopeId, today),
    ]),
  ]);
  const [rowRes, usageRes] = batchRes;
  const row = rowRes.results[0] as {
    ai_enabled?: number; memory_enabled?: number; shared_context_mode?: string;
    vision_enabled?: number; code_file_enabled?: number; daily_quota_override?: number | null; blocked?: number;
  } | undefined;
  const aiOn = row ? row.ai_enabled === 1 : true;
  const memOn = row?.memory_enabled === 1;
  const sharedOn = row?.shared_context_mode === "reply_and_thread";
  const visionOn = row?.vision_enabled !== 0;
  const codeOn = row?.code_file_enabled !== 0;
  const blocked = row?.blocked === 1;
  const quota = typeof row?.daily_quota_override === "number" ? row.daily_quota_override : DAILY_REQUEST_LIMIT;
  const used = (usageRes.results[0] as { request_count?: number } | undefined)?.request_count ?? 0;
  const lbl = labels.get(scopeId);
  const titleName = lbl?.displayName ? `${lbl.displayName} (${scopeId.slice(3)})` : scopeId.slice(3);

  const row1: TgButton[] = [];
  if (opts.canAi) row1.push({ text: aiOn ? "⏸️ Tắt AI nhóm" : "▶️ Bật AI nhóm", callback_data: `${opts.prefix}:sa:${scopeId}` });
  if (opts.owner) row1.push({ text: blocked ? "🔓 Bỏ chặn nhóm" : "⛔ Chặn nhóm", callback_data: `tgp:sb:${scopeId}` });

  const row2: TgButton[] = [];
  if (opts.canMemory) {
    row2.push({ text: memOn ? "🧠 Tắt trí nhớ" : "🧠 Bật trí nhớ", callback_data: `${opts.prefix}:sm:${scopeId}` });
    row2.push({ text: sharedOn ? "👥 Tắt nhiều người" : "👥 Bật nhiều người", callback_data: `${opts.prefix}:sh:${scopeId}` });
  }

  return {
    text: [
      `💬 Chi tiết nhóm Telegram: ${titleName}`,
      "────────────────────────",
      ...(lbl?.note ? [`• Ghi chú: ${lbl.note}`] : []),
      `• Trả lời AI: ${aiOn ? "🟢 Đang bật" : "⏸️ Đang tắt"} · Chặn: ${blocked ? "⛔ Đã chặn" : "Không"}`,
      `• Trí nhớ 24 giờ: ${memOn ? "Đang bật" : "Đang tắt"} · Hiểu nhiều người chat: ${sharedOn ? "Đang bật" : "Chỉ 1-1"}`,
      `• Đọc hình ảnh: ${visionOn ? "Đang bật" : "Đang tắt"} · Tự gửi tệp code: ${codeOn ? "Đang bật" : "Đang tắt"}`,
      `• Lượt hỏi hôm nay: ${used}/${quota.toLocaleString("vi-VN")}`,
      ...(opts.canQuota ? ["", `Đổi hạn mức nhanh: /setquota ${scopeId.slice(3)} <1..${DAILY_REQUEST_LIMIT}>`] : []),
      `Gửi thông báo riêng nhóm này: /broadcast ${scopeId.slice(3)} <nội dung>`,
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        ...(row1.length ? [row1] : []),
        ...(row2.length ? [row2] : []),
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
      "SELECT COUNT(*) AS count FROM ai_jobs WHERE guild_id LIKE 'tg:%' AND status IN ('generating','delivering') AND lease_until > 0 AND lease_until < ?",
    ).bind(Date.now()).first<{ count: number }>(),
  ]);
  const openCount = TELEGRAM_CAPABILITIES.filter(c => ceiling.has(c)).length;
  return {
    text: [
      "⚙️ Cài đặt chung Telegram (Chủ bot)",
      "────────────────────────",
      `• Mặc định hiểu nhiều người chat: ${defaults.sharedContextMode === "reply_and_thread" ? "Đang bật" : "Đang tắt (1-1)"}`,
      `• Mặc định đọc hình ảnh: ${defaults.visionEnabled ? "Đang bật" : "Đang tắt"}`,
      `• Mặc định gửi code dài thành tệp: ${defaults.codeFileEnabled ? "Đang bật" : "Đang tắt"}`,
      `• Giới hạn quyền chung: ${openCount}/${TELEGRAM_CAPABILITIES.length} quyền đang mở`,
      `• Câu hỏi đang bị kẹt trên Telegram: ${stuck?.count ?? 0}`,
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "Đổi Nhiều người chat", callback_data: "tgp:pt:s" },
          { text: "Đổi Đọc ảnh", callback_data: "tgp:pt:v" },
          { text: "Đổi Tệp code", callback_data: "tgp:pt:c" },
        ],
        [
          { text: "🔒 Giới hạn quyền chung", callback_data: "tgp:cl" },
          { text: "🧹 Gỡ câu hỏi kẹt", callback_data: "tgp:st" },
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
  const [labels, batchRes] = await Promise.all([
    loadDirectoryLabels(env.LLM_USAGE_DB, "telegram"),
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
         WHERE actor_id LIKE 'tg:%' OR target_id LIKE 'tg:%' OR target_id = 'global_telegram'
         ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      ).bind(pageSize + 1, page * pageSize),
      env.LLM_USAGE_DB.prepare(
        "SELECT outcome, COUNT(*) AS n FROM ai_jobs WHERE created_at >= ? AND guild_id LIKE 'tg:%' AND outcome IS NOT NULL AND outcome != 'answered' GROUP BY outcome ORDER BY n DESC LIMIT 6",
      ).bind(dayAgo),
    ]),
  ]);
  const [auditRes, errRes] = batchRes;
  const rows = auditRes.results as Array<{ actor_id: string; action: string; target_id: string; detail: string; created_at: number }>;
  const hasNext = rows.length > pageSize;
  const visible = rows.slice(0, pageSize).filter(r => opts.includeOwnerAudit || !["grant_manager", "revoke_manager", "update_ceiling"].includes(r.action));
  const lines = visible.map(r => {
    const ts = new Date(r.created_at).toISOString().slice(5, 16).replace("T", " ");
    const actorLbl = labels.get(r.actor_id)?.displayName || r.actor_id.replace(/^tg:/, "ID ");
    const targetLbl = r.target_id === GLOBAL_TG ? "Toàn Telegram" : (labels.get(r.target_id)?.displayName || r.target_id.replace(/^tg:/, ""));
    return `• ${ts} · ${actorLbl}: ${translateAuditAction(r.action)} (${targetLbl})${r.detail ? ` [${r.detail.slice(0, 28)}]` : ""}`;
  });
  const errs = (errRes.results as Array<{ outcome: string; n: number }>).map(e => `${translateOutcome(e.outcome)}: ${e.n}`).join(" · ") || "Không có sự cố trong 24 giờ qua.";

  return {
    text: [
      `📋 Lịch sử thao tác Telegram · Trang ${page + 1}`,
      "────────────────────────",
      lines.join("\n") || "Chưa có lịch sử thao tác nào trên Telegram.",
      "",
      `Sự cố 24 giờ qua: ${errs}`,
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "◀ Trước", callback_data: `${opts.prefix}:au:${Math.max(0, page - 1)}` },
          { text: "🔄 Tải lại", callback_data: `${opts.prefix}:au:${page}` },
          ...(hasNext ? [{ text: "Sau ▶", callback_data: `${opts.prefix}:au:${page + 1}` }] : []),
        ],
        ...tgTabRows("au", opts.prefix, opts.allowedTabs),
      ],
    },
  };
}

function renderTgBroadcastTab(owner: boolean, prefix: "tgp" | "tga", allowedTabs?: Set<TgTab>, appOrigin?: string): TgRenderedView {
  return {
    text: [
      "📢 Gửi Thông Báo Tới Nhóm Telegram",
      "────────────────────────",
      "💡 Cách dễ nhất: mở Ứng dụng Quản lý bên dưới → mục Thông báo để tích chọn 1 nhóm lẻ, nhiều nhóm cùng lúc hoặc tất cả nhóm, kèm mẫu tiêu đề & xem trước trực tiếp.",
      "",
      "Hoặc dùng lệnh nhanh tại đây:",
      owner
        ? "• /broadcast all <nội dung> — Gửi tới tất cả nhóm Telegram hoạt động 48 giờ qua."
        : "• Bạn chỉ gửi được tới các nhóm Telegram nằm trong phạm vi Chủ bot giao.",
      "• /broadcast <ID nhóm> <nội dung> — Gửi tới đúng 1 nhóm lẻ (ví dụ: /broadcast -1001234567890 Bảo trì lúc 22h).",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        ...webAppRow(appOrigin),
        ...tgTabRows("bc", prefix, allowedTabs),
      ],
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
    if (!owner) return { text: "Chỉ Chủ bot mới được sửa quyền quản trị viên." };
    if (!validTgManagerId(pending.target_id)) return { text: "Chỉ sửa được quản trị viên Telegram tại đây." };
    const existing = await getManagerProfile(env.LLM_USAGE_DB, pending.target_id);
    if (!existing) return { text: `Quản trị viên ${pending.target_id.slice(3)} không còn trong danh sách.` };
    const caps = sanitizeCapabilities(data.capabilities).filter(c => TG_CAP_SET.has(c));
    const preset = inferTgPreset(new Set(caps));
    const scopes = data.allowedScopes !== undefined
      ? (data.allowedScopes === "*" ? "*" : (Array.isArray(data.allowedScopes) ? data.allowedScopes.filter((s): s is string => typeof s === "string" && validTgScopeId(s)) : "*"))
      : existing.allowedScopes;
    const cleanScopes = scopes === "*" || scopes.length ? scopes : "*";
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_manager_profiles(user_id, preset, capabilities, allowed_scopes, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET preset = excluded.preset, capabilities = excluded.capabilities, allowed_scopes = excluded.allowed_scopes, updated_at = excluded.updated_at`,
    ).bind(pending.target_id, preset, JSON.stringify(caps), serializeAllowedScopes(cleanScopes), now).run();
    await audit("update_manager_perms", pending.target_id, `${PRESET_LABELS[preset]} (${caps.length}/${TELEGRAM_CAPABILITIES.length})`);
    const detail = await renderTgManagerDetail(env, pending.target_id);
    return detail
      ? { ...detail, text: `✅ Đã cập nhật quyền cho ${pending.target_id.slice(3)} (${PRESET_LABELS[preset]} · ${caps.length}/${TELEGRAM_CAPABILITIES.length} quyền).\n\n${detail.text}` }
      : { text: `✅ Đã cập nhật quyền cho ${pending.target_id.slice(3)}.` };
  }

  if (pending.action === "revoke_manager") {
    if (!owner) return { text: "Chỉ Chủ bot mới được gỡ quản trị viên." };
    if (!validTgManagerId(pending.target_id)) return { text: "Chỉ gỡ được quản trị viên Telegram tại đây." };
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_managers WHERE user_id = ?").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_manager_profiles WHERE user_id = ?").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("INSERT INTO bot_admin_audit(actor_id, action, target_id, created_at) VALUES (?, 'revoke_manager', ?, ?)")
        .bind(actorKey, pending.target_id, now),
    ]);
    const tab = await renderTgManagersTab(env);
    return { ...tab, text: `✅ Đã gỡ quyền quản trị viên của ${pending.target_id.slice(3)}.\n\n${tab.text}` };
  }

  if (pending.action === "update_ceiling") {
    if (!owner) return { text: "Chỉ Chủ bot mới được sửa giới hạn quyền chung." };
    const tgCaps = sanitizeCapabilities(data.capabilities).filter(c => TG_CAP_SET.has(c));
    const curCeiling = await getManagerPolicyCeiling(env.LLM_USAGE_DB);
    const combined: ManagerCapability[] = [...tgCaps];
    if (curCeiling.has("use_automod")) combined.push("use_automod");
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_global_policy(key, value, updated_by, updated_at) VALUES ('manager_policy_ceiling', ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).bind(JSON.stringify(combined), actorKey, now).run();
    await audit("update_ceiling", GLOBAL_TG, `${tgCaps.length}/${TELEGRAM_CAPABILITIES.length} mở`);
    const view = await renderTgCeilingView(env);
    return { ...view, text: `✅ Đã cập nhật giới hạn quyền chung (${tgCaps.length}/${TELEGRAM_CAPABILITIES.length} quyền đang mở).\n\n${view.text}` };
  }

  if (pending.action === "update_global_default") {
    if (!owner) return { text: "Chỉ Chủ bot mới được sửa cài đặt mặc định." };
    const key = String(data.key ?? "");
    const value = String(data.value ?? "");
    if (!["default_shared_context_mode", "default_vision_enabled", "default_code_file_enabled"].includes(key)) {
      return { text: "Cài đặt không hợp lệ." };
    }
    await env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_global_policy(key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).bind(key, value, actorKey, now).run();
    await audit("update_global_default", GLOBAL_TG, `${key}=${value}`);
    const view = await renderTgPolicyTab(env);
    return { ...view, text: `✅ Đã lưu cài đặt mặc định mới.\n\n${view.text}` };
  }

  if (pending.action === "cleanup_stuck") {
    if (!owner) return { text: "Chỉ Chủ bot mới được gỡ câu hỏi bị kẹt." };
    const res = await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare(
        "UPDATE ai_jobs SET status = 'completed', outcome = 'owner_cleanup', lease_until = 0, finished_at = ? WHERE guild_id LIKE 'tg:%' AND status IN ('generating','delivering') AND lease_until > 0 AND lease_until < ?",
      ).bind(now, now),
      env.LLM_USAGE_DB.prepare("DELETE FROM ai_conversation_locks WHERE lease_until < ?").bind(now),
    ]);
    await audit("cleanup_stuck", GLOBAL_TG, `Đã gỡ ${res[0].meta.changes} câu hỏi`);
    const view = await renderTgPolicyTab(env);
    return { ...view, text: `✅ Đã gỡ ${res[0].meta.changes} câu hỏi bị kẹt trên Telegram.\n\n${view.text}` };
  }

  if (pending.action === "srv_toggle_ai") {
    if (!validTgScopeId(pending.target_id)) return { text: "Chỉ chỉnh được nhóm Telegram tại đây." };
    if (!await tgActorHasCapability(env, tgActorId, "manage_guild_ai", pending.target_id)) {
      return { text: "Bạn không còn quyền bật/tắt AI cho nhóm này." };
    }
    const nextAi = data.ai_enabled === 1 ? 1 : 0;
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET ai_enabled = ?, version = version + 1 WHERE scope_id = ?").bind(nextAi, pending.target_id),
    ]);
    await audit("srv_toggle_ai", pending.target_id, nextAi ? "Bật" : "Tắt");
    return { text: `✅ Đã ${nextAi ? "BẬT" : "TẮT"} AI cho nhóm ${pending.target_id.slice(3)}.` };
  }

  if (pending.action === "srv_toggle_mem" || pending.action === "srv_toggle_shared") {
    if (!validTgScopeId(pending.target_id)) return { text: "Chỉ chỉnh được nhóm Telegram tại đây." };
    if (!await tgActorHasCapability(env, tgActorId, "manage_guild_memory", pending.target_id)) {
      return { text: "Bạn không còn quyền chỉnh trí nhớ cho nhóm này." };
    }
    if (pending.action === "srv_toggle_mem") {
      const next = data.memory_enabled === 1 ? 1 : 0;
      await env.LLM_USAGE_DB.batch([
        env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
        env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET memory_enabled = ?, version = version + 1 WHERE scope_id = ?").bind(next, pending.target_id),
      ]);
      await audit("update_group_settings", pending.target_id, next ? "Trí nhớ:Bật" : "Trí nhớ:Tắt");
      return { text: `✅ Đã ${next ? "BẬT" : "TẮT"} trí nhớ 24 giờ cho nhóm ${pending.target_id.slice(3)}.` };
    }
    const nextShared = data.shared_context_mode === "reply_and_thread" ? "reply_and_thread" : "off";
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET shared_context_mode = ?, version = version + 1 WHERE scope_id = ?").bind(nextShared, pending.target_id),
    ]);
    await audit("update_group_settings", pending.target_id, nextShared === "reply_and_thread" ? "Nhiều người:Bật" : "Nhiều người:Tắt");
    return { text: `✅ Đã ${nextShared === "reply_and_thread" ? "BẬT" : "TẮT"} chế độ hiểu nhiều người chat cho nhóm ${pending.target_id.slice(3)}.` };
  }

  if (pending.action === "srv_block") {
    if (!owner) return { text: "Chỉ Chủ bot mới được chặn hoặc bỏ chặn nhóm." };
    if (!validTgScopeId(pending.target_id)) return { text: "Chỉ chỉnh được nhóm Telegram tại đây." };
    const nextBlocked = data.blocked === 1 ? 1 : 0;
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET blocked = ?, version = version + 1 WHERE scope_id = ?").bind(nextBlocked, pending.target_id),
    ]);
    await audit("srv_block", pending.target_id, nextBlocked ? "Đã chặn" : "Đã bỏ chặn");
    return { text: `✅ Đã ${nextBlocked ? "CHẶN" : "BỎ CHẶN"} nhóm ${pending.target_id.slice(3)}.` };
  }

  if (pending.action === "srv_quota") {
    if (!validTgScopeId(pending.target_id)) return { text: "Chỉ chỉnh được nhóm Telegram tại đây." };
    if (!await tgActorHasCapability(env, tgActorId, "manage_quota_policy", pending.target_id)) {
      return { text: "Bạn không còn quyền đổi giới hạn lượt hỏi của nhóm này." };
    }
    const quota = Math.max(1, Math.min(DAILY_REQUEST_LIMIT, Math.trunc(Number(data.quota))));
    await env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(pending.target_id),
      env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET daily_quota_override = ?, version = version + 1 WHERE scope_id = ?").bind(quota, pending.target_id),
    ]);
    await audit("srv_quota", pending.target_id, `${quota} lượt/ngày`);
    return { text: `✅ Đã đặt giới hạn nhóm ${pending.target_id.slice(3)} thành ${quota.toLocaleString("vi-VN")} lượt hỏi/ngày.` };
  }

  if (pending.action === "broadcast") {
    const target = String(data.target ?? "");
    const bodyText = String(data.body ?? "").slice(0, 1500);
    if (target === "all" && !owner) return { text: "Chỉ Chủ bot mới được gửi thông báo tới tất cả nhóm." };
    if (target !== "all" && (!validTgScopeId(target) || !await tgActorHasCapability(env, tgActorId, "send_announcement", target))) {
      return { text: "Bạn không có quyền gửi thông báo tới nhóm Telegram này." };
    }
    let targets: string[] = [];
    if (target === "all") {
      const cutoff = now - 48 * 60 * 60_000;
      const rows = await env.LLM_USAGE_DB.prepare(
        "SELECT DISTINCT guild_id FROM ai_jobs WHERE created_at >= ? AND guild_id LIKE 'tg:-%' LIMIT 30",
      ).bind(cutoff).all<{ guild_id: string }>();
      targets = rows.results.map(r => r.guild_id).filter(validTgScopeId);
    } else if (validTgScopeId(target)) {
      targets = [target];
    }
    let sent = 0;
    for (const scope of targets) {
      try {
        await sendTelegramChunk(scope.slice(3), `📢 Thông báo từ Yuuka:\n\n${bodyText}`, env.TELEGRAM_BOT_TOKEN, fetcher, { seq: 0 });
        sent += 1;
      } catch { /* best-effort per target */ }
    }
    await audit("broadcast", target, `Thành công ${sent}/${targets.length}`);
    return { text: `✅ Đã gửi thông báo thành công tới ${sent}/${targets.length} nhóm Telegram.` };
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
  nl_moderation_enabled?: number;
  antispam_enabled?: number;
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
  const nlModOn = d.nl_moderation_enabled === 1;
  const antispamOn = d.antispam_enabled === 1;
  const suffix = `${d.nonce}:${d.revision}`;

  const row1: TgButton[] = [];
  if (caps.ai) row1.push({ text: `AI nhóm: ${d.ai_enabled ? "🟢 Bật" : "🔴 Tắt"}`, callback_data: `tgset:a:${suffix}` });
  if (caps.memory) {
    row1.push({ text: `Trí nhớ: ${d.memory_enabled ? "🟢 Bật" : "⬜ Tắt"}`, callback_data: `tgset:m:${suffix}` });
  }
  const row2: TgButton[] = [];
  if (caps.memory) row2.push({ text: `Nhiều người: ${sharedOn ? "🟢 Bật" : "⬜ Tắt"}`, callback_data: `tgset:h:${suffix}` });
  if (caps.features) {
    row2.push({ text: `Đọc ảnh: ${visionOn ? "🟢 Bật" : "⬜ Tắt"}`, callback_data: `tgset:v:${suffix}` });
    row2.push({ text: `Tệp code: ${codeFileOn ? "🟢 Bật" : "⬜ Tắt"}`, callback_data: `tgset:f:${suffix}` });
  }
  const row3: TgButton[] = [];
  if (caps.features || caps.ai) {
    row3.push({ text: `AI Quản trị: ${nlModOn ? "🟢 Bật" : "⬜ Tắt"}`, callback_data: `tgset:n:${suffix}` });
    row3.push({ text: `Anti-Spam: ${antispamOn ? "🟢 Bật" : "⬜ Tắt"}`, callback_data: `tgset:p:${suffix}` });
  }

  return {
    text: [
      `⚙️ Yuuka · Cài đặt AI cho nhóm (${d.scope_id.slice(3)})`,
      "────────────────────────",
      `• Trả lời AI trong nhóm: ${d.ai_enabled ? "Đang bật" : "Đang tắt"}`,
      `• Trí nhớ nhóm (thành viên tự bật bằng /memory on): ${d.memory_enabled ? "Đang bật" : "Đang tắt"}`,
      `• Hiểu nhiều người cùng trò chuyện (Reply & Chủ đề): ${sharedOn ? "Đang bật" : "Đang tắt (1-1)"}`,
      `• Đọc hình ảnh: ${visionOn ? "Đang bật" : "Đang tắt"} · Tự gửi code thành tệp: ${codeFileOn ? "Đang bật" : "Đang tắt"}`,
      `• AI Quản trị (ngôn ngữ tự nhiên): ${nlModOn ? "Đang bật" : "Đang tắt"} · Anti-Spam tự động: ${antispamOn ? "Đang bật" : "Đang tắt"}`,
      "",
      "Bản nháp riêng (hết hạn sau 15 phút) — thay đổi chỉ áp dụng khi bạn bấm ✅ Lưu.",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        ...(row1.length ? [row1] : []),
        ...(row2.length ? [row2] : []),
        ...(row3.length ? [row3] : []),
        [
          { text: "✅ Lưu cài đặt", callback_data: `tgset:s:${suffix}` },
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
    return { text: "Chỉ Chủ bot hoặc quản trị viên được Chủ bot giao quyền chỉnh nhóm này mới dùng được /settings. Quản trị viên nhóm Telegram không tự có quyền này." };
  }
  const actorKey = tgManagerKey(tgActorId);
  const now = Date.now();
  await env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(scopeId).run();
  const cur = await env.LLM_USAGE_DB.prepare("SELECT * FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId).first<{
    ai_enabled: number; memory_enabled: number; allowed_channels: string;
    shared_context_mode?: string; vision_enabled?: number; code_file_enabled?: number;
    nl_moderation_enabled?: number; antispam_enabled?: number; version: number;
  }>();
  if (!cur) return { text: "Không đọc được cài đặt của nhóm." };
  const key = nonceHex();
  const shared: SharedContextMode = cur.shared_context_mode === "reply_and_thread" ? "reply_and_thread" : "off";
  const vision = cur.vision_enabled === 0 ? 0 : 1;
  const codeFile = cur.code_file_enabled === 0 ? 0 : 1;
  const nlMod = cur.nl_moderation_enabled === 1 ? 1 : 0;
  const antispam = cur.antispam_enabled === 1 ? 1 : 0;
  await env.LLM_USAGE_DB.batch([
    env.LLM_USAGE_DB.prepare("DELETE FROM bot_settings_drafts WHERE expires_at <= ? OR consumed_at IS NOT NULL").bind(now),
    env.LLM_USAGE_DB.prepare(
      `INSERT INTO bot_settings_drafts(
         nonce, actor_id, scope_id, expected_version, ai_enabled, memory_enabled, allowed_channels,
         shared_context_mode, vision_enabled, code_file_enabled, nl_moderation_enabled, antispam_enabled, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(key, actorKey, scopeId, cur.version, cur.ai_enabled, cur.memory_enabled, cur.allowed_channels, shared, vision, codeFile, nlMod, antispam, now + SETTINGS_DRAFT_TTL_MS),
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
    nl_moderation_enabled: nlMod,
    antispam_enabled: antispam,
    revision: 0,
    expires_at: now + SETTINGS_DRAFT_TTL_MS,
    consumed_at: null,
  }, caps);
}

// --- TELEGRAM-ONLY EMERGENCY /AI_CONTROL ---

export async function renderTgAiControl(env: Env, tgActorId: string): Promise<TgRenderedView> {
  const owner = isTgOwner(env, tgActorId);
  const canPause = owner || await tgActorHasCapability(env, tgActorId, "emergency_pause_global");
  if (!canPause) {
    return { text: "Chỉ Chủ bot (hoặc quản trị viên được mở quyền dừng khẩn cấp) mới dùng được /ai_control trong tin nhắn riêng." };
  }
  await env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(GLOBAL_TG).run();
  const cur = await env.LLM_USAGE_DB.prepare("SELECT ai_enabled FROM bot_ai_settings WHERE scope_id = ?").bind(GLOBAL_TG).first<{ ai_enabled: number }>();
  const on = cur?.ai_enabled !== 0;
  const buttons: TgButton[] = on
    ? [{ text: "⏸️ Tạm dừng AI Telegram", callback_data: "tgai:p" }]
    : owner
      ? [{ text: "▶️ Bật lại AI Telegram", callback_data: "tgai:r" }]
      : [];
  return {
    text: `🛑 Bật / Tắt AI trên toàn bộ Telegram\nTrạng thái hiện tại: ${on ? "🟢 Đang hoạt động" : "🔴 Đang tạm dừng"}.\nThao tác này chỉ áp dụng riêng cho Telegram (không ảnh hưởng Discord). Bảng quản lý vẫn hoạt động bình thường.${!on && !owner ? "\nChỉ Chủ bot mới có thể bật lại AI." : ""}`,
    ...(buttons.length ? { replyMarkup: { inline_keyboard: [buttons] } } : {}),
  };
}

// --- OPERATIONAL /DASHBOARD (TELEGRAM-ONLY, METADATA ONLY) ---

export async function renderTgDashboard(env: Env, tgActorId: string, scopeId: string | null, page = 0): Promise<TgRenderedView> {
  const owner = isTgOwner(env, tgActorId);
  if (!scopeId && !owner) {
    return { text: "Báo cáo tổng hợp trong tin nhắn riêng chỉ dành cho Chủ bot." };
  }
  if (scopeId && !await tgActorHasCapability(env, tgActorId, "view_dashboard", scopeId)) {
    return { text: "Chỉ Chủ bot hoặc quản trị viên được cấp quyền xem báo cáo tại nhóm này mới dùng được /dashboard." };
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
    const errs = (outcomes.results as Array<{ outcome: string; n: number }>).map(o => `${translateOutcome(o.outcome)}: ${o.n}`).join(" · ") || "Không có";
    const avgSec = typeof st.avg_ms === "number" ? `${(st.avg_ms / 1000).toFixed(1)} giây` : "chưa có dữ liệu";
    return {
      text: [
        `📊 Báo cáo hoạt động 48 giờ · Nhóm ${scopeId.slice(3)}`,
        "────────────────────────",
        `• Lượt hỏi hôm nay (${today}): ${used}/${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")}`,
        `• Câu hỏi trong 48 giờ: ${st.total ?? 0} (đã trả lời: ${st.done ?? 0} · đang chờ: ${st.pending ?? 0})`,
        `• Tốc độ trả lời trung bình: ${avgSec}`,
        `• Sự cố / tạm dừng: ${errs}`,
        "Chỉ hiển thị số liệu thống kê, không lưu hay hiện nội dung trò chuyện.",
      ].join("\n"),
    };
  }
  const pageSize = 8;
  const curPage = Math.max(0, page);
  const [labels, batchRes] = await Promise.all([
    loadDirectoryLabels(env.LLM_USAGE_DB, "telegram", "scope"),
    env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status != 'completed' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done,
                AVG(CASE WHEN finished_at IS NOT NULL THEN finished_at - created_at END) AS avg_ms
         FROM ai_jobs WHERE created_at >= ? AND guild_id LIKE 'tg:%'`,
      ).bind(cutoff),
      env.LLM_USAGE_DB.prepare(
        `SELECT guild_id, COUNT(*) AS total,
                SUM(CASE WHEN outcome = 'answered' THEN 1 ELSE 0 END) AS ok
         FROM ai_jobs WHERE created_at >= ? AND guild_id LIKE 'tg:%' GROUP BY guild_id ORDER BY total DESC LIMIT ? OFFSET ?`,
      ).bind(cutoff, pageSize + 1, curPage * pageSize),
    ]),
  ]);
  const [globalStats, listRes] = batchRes;
  const st = (globalStats.results[0] ?? {}) as { total?: number; pending?: number; done?: number; avg_ms?: number | null };
  const rows = listRes.results as Array<{ guild_id: string; total: number; ok: number }>;
  const hasNext = rows.length > pageSize;
  const lines = rows.slice(0, pageSize).map(r => {
    const name = labels.get(r.guild_id)?.displayName || r.guild_id.replace(/^tg:/, "");
    return `• ${name}: ${r.total} câu hỏi (trả lời: ${r.ok ?? 0})`;
  });
  const avgSec = typeof st.avg_ms === "number" ? `${(st.avg_ms / 1000).toFixed(1)} giây` : "chưa có dữ liệu";
  return {
    text: [
      `📊 Báo cáo Telegram 48 giờ · Trang ${curPage + 1}`,
      "────────────────────────",
      `• Tổng câu hỏi 48 giờ: ${st.total ?? 0} (xong: ${st.done ?? 0} · đang chờ: ${st.pending ?? 0} · TB: ${avgSec})`,
      "",
      lines.join("\n") || "Chưa có hoạt động Telegram nào trong 48 giờ qua.",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [[
        { text: "◀ Trước", callback_data: `tgdash:${Math.max(0, curPage - 1)}` },
        { text: "🔄 Tải lại", callback_data: `tgdash:${curPage}` },
        ...(hasNext ? [{ text: "Sau ▶", callback_data: `tgdash:${curPage + 1}` }] : []),
      ]],
    },
  };
}

// --- BOT-ONLY MESSAGE CLEANUP (/clean <1..50>) ---

export async function prepareTgClean(env: Env, tgActorId: string, chatId: string, scopeId: string, rawArg: string): Promise<TgRenderedView> {
  if (!await tgActorHasCapability(env, tgActorId, "clean_bot_messages", scopeId)) {
    return { text: "Chỉ Chủ bot hoặc quản trị viên được cấp quyền dọn tin nhắn của bot tại nhóm này mới dùng được /clean." };
  }
  const amount = rawArg ? Number(rawArg) : 10;
  if (!Number.isInteger(amount) || amount < 1 || amount > 50) {
    return { text: "Dùng /clean <1..50> (mặc định 10). Lệnh này chỉ xóa tin nhắn do chính bot gửi." };
  }
  const nonce = await createTgPanelAction(env.LLM_USAGE_DB, tgManagerKey(tgActorId), "tg_clean_bot", chatId, { chatId, scopeId, amount });
  return {
    text: `🧹 Xác nhận xóa tối đa ${amount} tin nhắn gần nhất do chính bot gửi trong nhóm này?\n(Không chạm tới tin nhắn của thành viên · Hiệu lực 2 phút)`,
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
    return { ok: false, reason: "Chỉ Chủ bot hoặc quản trị viên được cấp quyền quản lý thành viên tại nhóm này mới dùng được /moderate." };
  }
  const token = env.TELEGRAM_BOT_TOKEN!;
  const me = await telegramApiJson<{ id?: number }>(token, "getMe", {}, fetcher);
  const botId = me.result?.id ? String(me.result.id) : "";
  if (!botId) return { ok: false, reason: "Không xác minh được tài khoản bot trên Telegram." };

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
    return { ok: false, reason: "Bạn chưa có quyền quản trị viên Telegram tương ứng trong nhóm này." };
  }
  if (!hasPrivilege(botMem.result)) {
    return { ok: false, reason: "Bot chưa được cấp quyền quản trị viên Telegram tương ứng trong nhóm này." };
  }
  if (action !== "delete") {
    if (!targetUserId || !tgUserId(targetUserId)) return { ok: false, reason: "Hãy reply tin nhắn của thành viên đó hoặc nhập đúng ID Telegram." };
    if (targetUserId === botId || targetUserId === tgActorId || telegramOwnerIds(env).has(targetUserId)) {
      return { ok: false, reason: "Không thể thực hiện thao tác này lên chính bạn, bot hoặc Chủ bot." };
    }
    const targetMem = await telegramApiJson<TgChatMemberInfo>(token, "getChatMember", { chat_id: chatId, user_id: Number(targetUserId) }, fetcher);
    if (targetMem.result?.status === "creator" || targetMem.result?.status === "administrator") {
      return { ok: false, reason: "Không thể áp dụng lên chủ nhóm hoặc quản trị viên nhóm." };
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
        "🛡️ Quản lý thành viên nhóm (/moderate — luôn cần bấm xác nhận):",
        "• /moderate mute [ID] <số phút 1..40320> (hoặc reply tin nhắn + /moderate mute <phút>)",
        "• /moderate unmute [ID] (hoặc reply tin nhắn)",
        "• /moderate kick [ID] (hoặc reply tin nhắn)",
        "• /moderate ban [ID] (hoặc reply tin nhắn)",
        "• /moderate delete (reply đúng tin nhắn muốn xóa)",
      ].join("\n"),
    };
  }

  let targetUserId: string | undefined;
  let minutes: number | undefined;
  let targetMessageId: string | undefined;

  if (sub === "delete") {
    if (!replyMsg?.message_id) return { text: "Hãy reply trực tiếp vào tin nhắn cần xóa rồi gõ /moderate delete." };
    targetMessageId = String(replyMsg.message_id);
  } else if (sub === "mute") {
    if (replyMsg?.from?.id && parts.length === 2) {
      targetUserId = String(replyMsg.from.id);
      minutes = Number(parts[1]);
    } else if (parts.length >= 3) {
      targetUserId = parts[1];
      minutes = Number(parts[2]);
    } else {
      return { text: "Cách dùng: /moderate mute <ID> <phút 1..40320> (hoặc reply tin nhắn + /moderate mute <phút>)." };
    }
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 40320) {
      return { text: "Thời gian tắt tiếng phải là số nguyên từ 1 đến 40320 phút (tối đa 28 ngày)." };
    }
  } else {
    targetUserId = parts[1] ?? (replyMsg?.from?.id ? String(replyMsg.from.id) : undefined);
  }

  const auth = await authorizeTgModeration(env, tgActorId, chatId, scopeId, sub, targetUserId, fetcher);
  if (!auth.ok) return { text: `${auth.reason} Chưa thực hiện thay đổi nào trên nhóm.` };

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
      ? `TẮT TIẾNG thành viên ${targetUserId} trong ${minutes} phút`
      : sub === "unmute"
        ? `MỞ TIẾNG thành viên ${targetUserId}`
        : sub === "kick"
          ? `MỜI RA KHỎI NHÓM thành viên ${targetUserId}`
          : `CHẶN thành viên ${targetUserId}`;
  return {
    text: `🛡️ Xem trước thao tác quản lý nhóm\n• Hành động: ${desc}\n• Kiểm tra quyền: hợp lệ.\n\n⏳ Bấm Xác nhận trong 2 phút để thực hiện.`,
    replyMarkup: {
      inline_keyboard: [[
        { text: "✅ Xác nhận thực hiện", callback_data: `tgmod:c:${id}` },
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
    appOrigin?: string;
    replyMsg?: { message_id?: number; from?: { id?: number } };
    fetcher: typeof fetch;
  },
): Promise<TgRenderedView | null> {
  const { env, userId, chatId, scope, isDM, appOrigin, replyMsg, fetcher } = context;
  const owner = isTgOwner(env, userId);

  if (command === "panel" && isDM) {
    if (owner) return renderTgOwnerOverview(env, appOrigin);
    return (await renderTgManagerOverview(env, userId, appOrigin)) ?? { text: "Chỉ Chủ bot hoặc quản trị viên được cấp quyền mới mở được bảng quản lý." };
  }
  if ((command === "admin_panel" || command === "admin-panel") && isDM) {
    if (owner) return renderTgOwnerOverview(env, appOrigin);
    return (await renderTgManagerOverview(env, userId, appOrigin)) ?? { text: "Bạn chưa được cấp quyền quản trị viên." };
  }
  if (command === "settings") {
    if (isDM) return { text: "/settings chỉ dùng trong nhóm Telegram. Trong tin nhắn riêng hãy dùng /panel hoặc /ai_control." };
    return openTgSettingsDraft(env, userId, scope);
  }
  if (command === "ai_control" || command === "ai-control") {
    if (!isDM) return { text: "/ai_control chỉ dùng trong tin nhắn riêng với bot." };
    return renderTgAiControl(env, userId);
  }
  if (command === "dashboard") {
    return renderTgDashboard(env, userId, isDM ? null : scope, 0);
  }
  if (command === "clean") {
    if (isDM) return { text: "/clean dùng trong nhóm để dọn tin nhắn gần đây của bot." };
    return prepareTgClean(env, userId, chatId, scope, commandArg);
  }
  if (command === "moderate") {
    if (isDM) return { text: "/moderate chỉ dùng trong nhóm Telegram." };
    return prepareTgModeration(env, userId, chatId, scope, commandArg, replyMsg, fetcher);
  }
  if (command === "setscope" && isDM) {
    if (!owner) return { text: "Chỉ Chủ bot mới được chọn phạm vi nhóm cho quản trị viên." };
    const [rawTarget, ...rest] = commandArg.trim().split(/\s+/).filter(Boolean);
    if (!rawTarget || !rest.length) {
      return { text: "Cách dùng: /setscope <ID quản trị viên> <* hoặc danh sách ID nhóm Telegram cách nhau dấu phẩy>" };
    }
    const cleanRaw = rawTarget.replace(/^tg:/, "");
    if (!tgUserId(cleanRaw)) return { text: "ID quản trị viên Telegram phải là chữ số." };
    const targetId = `tg:${cleanRaw}`;
    const profile = await getManagerProfile(env.LLM_USAGE_DB, targetId);
    if (!profile) return { text: `Không tìm thấy quản trị viên Telegram ${cleanRaw}.` };
    const scopes = sanitizeTgScopes(rest.join(" "));
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, tgManagerKey(userId), "update_manager_perms", targetId, {
      capabilities: [...profile.capabilities].filter(c => TG_CAP_SET.has(c)),
      allowedScopes: scopes,
    });
    return confirmView("tgp", nonce, `Xác nhận đặt phạm vi nhóm cho quản trị viên ${cleanRaw} thành: ${scopes === "*" ? "Tất cả nhóm Telegram" : scopes.map(s => s.slice(3)).join(", ")}?`);
  }
  if (command === "setquota" && isDM) {
    const [rawScope, rawQuota] = commandArg.trim().split(/\s+/).filter(Boolean);
    const targetScope = rawScope ? normalizeTgScopeInput(rawScope) : "";
    const quota = Number(rawQuota);
    if (!targetScope || !validTgScopeId(targetScope) || !Number.isInteger(quota) || quota < 1 || quota > DAILY_REQUEST_LIMIT) {
      return { text: `Cách dùng: /setquota <ID nhóm Telegram> <1..${DAILY_REQUEST_LIMIT}> (ví dụ: /setquota -1001234567890 500)` };
    }
    if (!await tgActorHasCapability(env, userId, "manage_quota_policy", targetScope)) {
      return { text: "Bạn chưa được cấp quyền đổi giới hạn lượt hỏi cho nhóm này." };
    }
    const prefix: "tgp" | "tga" = owner ? "tgp" : "tga";
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, tgManagerKey(userId), "srv_quota", targetScope, { quota });
    return confirmView(prefix, nonce, `Xác nhận đặt giới hạn cho nhóm ${targetScope.slice(3)} thành ${quota.toLocaleString("vi-VN")} lượt hỏi/ngày?`);
  }
  if (command === "broadcast" && isDM) {
    const match = commandArg.match(/^(\S+)\s+([\s\S]+)$/);
    if (!match) return { text: "Cách dùng: /broadcast <all hoặc ID nhóm Telegram> <nội dung thông báo>" };
    const [, rawTarget, body] = match;
    const target = rawTarget === "all" ? "all" : normalizeTgScopeInput(rawTarget);
    if (target === "all") {
      if (!owner) return { text: "Chỉ Chủ bot mới được gửi thông báo tới tất cả nhóm." };
    } else {
      if (!validTgScopeId(target)) return { text: "ID nhóm Telegram không hợp lệ (ví dụ: -1001234567890)." };
      if (!await tgActorHasCapability(env, userId, "send_announcement", target)) {
        return { text: "Bạn chưa được cấp quyền gửi thông báo tới nhóm này." };
      }
    }
    const prefix: "tgp" | "tga" = owner ? "tgp" : "tga";
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, tgManagerKey(userId), "broadcast", target, { target, body: body.slice(0, 1500) });
    return confirmView(prefix, nonce, `📢 Xem trước thông báo → ${target === "all" ? "TẤT CẢ nhóm Telegram hoạt động 48 giờ" : `Nhóm ${target.slice(3)}`}:\n\n${body.slice(0, 800)}`, "✅ Xác nhận gửi");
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
    appOrigin?: string;
    fetcher: typeof fetch;
    answerCb: (text: string) => Promise<void>;
  },
): Promise<TgRenderedView | null> {
  const { env, actorId, chatId, isDM, appOrigin, fetcher, answerCb } = context;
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
      await answerCb("Phiên trí nhớ đã thay đổi.");
      return null;
    }
    await store.forget(btn.session_key);
    await answerCb("Đã xóa trí nhớ phiên này.");
    return { text: "🆕 Đã xóa trí nhớ cuộc trò chuyện này. Tin nhắn tiếp theo sẽ bắt đầu chủ đề mới." };
  }

  // 2. Group /settings inline panel callbacks
  const setMatch = data.match(/^tgset:(a|m|h|v|f|n|p|s|x|r):([0-9a-f]{32}):(\d{1,6})$/);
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
      return { text: "❌ Đã hủy bản nháp cài đặt. Cài đặt nhóm không thay đổi." };
    }
    const caps = await tgSettingsCaps(env, actorId, scope);
    if (!caps.any) { await answerCb("Quyền chỉnh cài đặt của bạn đã thay đổi."); return null; }
    if (act === "r") {
      await env.LLM_USAGE_DB.prepare(`UPDATE bot_settings_drafts SET consumed_at = ? WHERE ${where}`).bind(now, ...args).run();
      await answerCb("Đã tải lại cài đặt mới nhất.");
      return openTgSettingsDraft(env, actorId, scope);
    }
    if (act === "s") {
      const live = await env.LLM_USAGE_DB.prepare("SELECT * FROM bot_ai_settings WHERE scope_id = ?").bind(scope).first<{
        ai_enabled: number; memory_enabled: number; shared_context_mode?: string; vision_enabled?: number; code_file_enabled?: number;
        nl_moderation_enabled?: number; antispam_enabled?: number;
      }>();
      if (live) {
        if (d.ai_enabled !== live.ai_enabled && !caps.ai) { await answerCb("Thiếu quyền bật/tắt AI."); return null; }
        if ((d.memory_enabled !== live.memory_enabled || (d.shared_context_mode ?? "off") !== (live.shared_context_mode ?? "off")) && !caps.memory) {
          await answerCb("Thiếu quyền chỉnh trí nhớ."); return null;
        }
        if (((d.vision_enabled ?? 1) !== (live.vision_enabled ?? 1) || (d.code_file_enabled ?? 1) !== (live.code_file_enabled ?? 1)) && !caps.features) {
          await answerCb("Thiếu quyền đọc ảnh/tệp code."); return null;
        }
        if ((((d.nl_moderation_enabled ?? 0) !== (live.nl_moderation_enabled ?? 0)) || ((d.antispam_enabled ?? 0) !== (live.antispam_enabled ?? 0))) && !(caps.features || caps.ai)) {
          await answerCb("Thiếu quyền bật/tắt AI Quản trị hoặc Anti-Spam."); return null;
        }
      }
      const shared: SharedContextMode = d.shared_context_mode === "reply_and_thread" ? "reply_and_thread" : "off";
      const vision = d.vision_enabled === 0 ? 0 : 1;
      const codeFile = d.code_file_enabled === 0 ? 0 : 1;
      const nlMod = d.nl_moderation_enabled === 1 ? 1 : 0;
      const antispam = d.antispam_enabled === 1 ? 1 : 0;
      const res = await env.LLM_USAGE_DB.batch([
        env.LLM_USAGE_DB.prepare(
          `UPDATE bot_ai_settings
           SET ai_enabled = ?, memory_enabled = ?, shared_context_mode = ?, vision_enabled = ?, code_file_enabled = ?, nl_moderation_enabled = ?, antispam_enabled = ?, version = version + 1, update_nonce = ?
           WHERE scope_id = ? AND version = ? AND (? = 1 OR EXISTS(SELECT 1 FROM bot_managers WHERE user_id = ?)) AND EXISTS(SELECT 1 FROM bot_settings_drafts WHERE ${where})`,
        ).bind(d.ai_enabled, d.memory_enabled, shared, vision, codeFile, nlMod, antispam, d.nonce, scope, d.expected_version, owner ? 1 : 0, actorKey, ...args),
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
        await answerCb("Chưa lưu: cài đặt vừa thay đổi.");
        return { text: "⚠️ Chưa lưu vì cài đặt vừa có người sửa. Hãy mở lại /settings để tải bản mới nhất." };
      }
      await answerCb("Đã lưu cài đặt nhóm.");
      return { text: `✅ Đã lưu cài đặt AI cho nhóm. Thay đổi áp dụng ngay từ câu hỏi tiếp theo.` };
    }

    const colMap: Record<string, [string, unknown, boolean]> = {
      a: ["ai_enabled", 1 - d.ai_enabled, caps.ai],
      m: ["memory_enabled", 1 - d.memory_enabled, caps.memory],
      h: ["shared_context_mode", d.shared_context_mode === "reply_and_thread" ? "off" : "reply_and_thread", caps.memory],
      v: ["vision_enabled", d.vision_enabled === 0 ? 1 : 0, caps.features],
      f: ["code_file_enabled", d.code_file_enabled === 0 ? 1 : 0, caps.features],
      n: ["nl_moderation_enabled", d.nl_moderation_enabled === 1 ? 0 : 1, caps.features || caps.ai],
      p: ["antispam_enabled", d.antispam_enabled === 1 ? 0 : 1, caps.features || caps.ai],
    };
    const [col, val, allowed] = colMap[act];
    if (!allowed) { await answerCb("Chủ bot chưa mở quyền chỉnh mục này cho bạn."); return null; }
    const upd = await env.LLM_USAGE_DB.prepare(`UPDATE bot_settings_drafts SET ${col} = ?, revision = revision + 1 WHERE ${where}`)
      .bind(val, ...args).run();
    if (upd.meta.changes !== 1) { await answerCb("Bản nháp đã cũ."); return null; }
    await answerCb("Đã cập nhật bản nháp.");
    return renderTgSettingsDraft({ ...d, [col]: val, revision: d.revision + 1 }, caps);
  }

  // 3. Telegram-Only Emergency /ai_control callbacks (DM only)
  if (data.startsWith("tgai:")) {
    if (!isDM) { await answerCb("Chỉ dùng trong tin nhắn riêng."); return null; }
    const canPause = owner || await tgActorHasCapability(env, actorId, "emergency_pause_global");
    if (!canPause) { await answerCb("Bạn không có quyền điều khiển AI Telegram."); return null; }
    if (data === "tgai:p" || data === "tgai:r") {
      if (data === "tgai:r" && !owner) { await answerCb("Chỉ Chủ bot mới được bật lại AI Telegram."); return null; }
      const nextAi = data === "tgai:p" ? 0 : 1;
      const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "global_ai_toggle", GLOBAL_TG, { ai_enabled: nextAi });
      await answerCb("Mở xác nhận.");
      return {
        text: `🛑 Xác nhận ${nextAi ? "BẬT LẠI" : "TẠM DỪNG"} AI trên toàn bộ Telegram? (Discord không bị ảnh hưởng.)\n⏳ Hiệu lực 2 phút.`,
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
      if (nextAi === 1 && !owner) { await answerCb("Chỉ Chủ bot mới được bật lại AI."); return null; }
      const claim = await env.LLM_USAGE_DB.prepare(
        "UPDATE bot_panel_actions SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?",
      ).bind(now, nonce, actorKey, now).run();
      if (claim.meta.changes !== 1) { await answerCb("Xác nhận đã dùng."); return null; }
      await env.LLM_USAGE_DB.batch([
        env.LLM_USAGE_DB.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(GLOBAL_TG),
        env.LLM_USAGE_DB.prepare("UPDATE bot_ai_settings SET ai_enabled = ?, version = version + 1 WHERE scope_id = ?").bind(nextAi, GLOBAL_TG),
        env.LLM_USAGE_DB.prepare("INSERT INTO bot_panel_audit(actor_id, action, target_id, detail, created_at) VALUES (?, 'global_ai_toggle', ?, ?, ?)")
          .bind(actorKey, GLOBAL_TG, nextAi ? "Bật lại AI Telegram" : "Tạm dừng AI Telegram", now),
      ]);
      await answerCb(nextAi ? "Đã bật lại AI Telegram." : "Đã tạm dừng AI Telegram.");
      return renderTgAiControl(env, actorId);
    }
    return null;
  }

  // 4. Dashboard pagination callback
  const dashMatch = data.match(/^tgdash:(\d{1,4})$/);
  if (dashMatch) {
    if (!isDM || !owner) { await answerCb("Chỉ Chủ bot xem báo cáo tổng hợp."); return null; }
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
      return { text: "❌ Đã hủy dọn tin nhắn của bot." };
    }
    const pending = await env.LLM_USAGE_DB.prepare(
      "SELECT payload FROM bot_panel_actions WHERE nonce = ? AND actor_id = ? AND action = 'tg_clean_bot' AND consumed_at IS NULL AND expires_at > ?",
    ).bind(nonce, actorKey, now).first<{ payload: string }>();
    if (!pending) { await answerCb("Xác nhận đã hết hạn."); return null; }
    const payload = JSON.parse(pending.payload) as { chatId: string; scopeId: string; amount: number };
    if (!await tgActorHasCapability(env, actorId, "clean_bot_messages", payload.scopeId)) {
      await answerCb("Bạn không còn quyền dọn tin nhắn của bot.");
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
    ).bind(actorKey, payload.scopeId, `Đã xóa ${deleted}/${rows.results.length} tin`, now).run();
    await answerCb(`Đã xóa ${deleted} tin nhắn của bot.`);
    return { text: `🧹 Đã xóa ${deleted}/${rows.results.length} tin nhắn gần nhất do chính bot gửi (không chạm tin nhắn thành viên).` };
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
      return { text: "❌ Đã hủy thao tác quản lý nhóm." };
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
    await answerCb(ok ? "Đã thực hiện." : "Telegram từ chối thao tác.");
    return { text: ok ? `✅ Đã thực hiện ${p.sub} (${p.targetUserId ?? `#${p.targetMessageId}`}).` : `⚠️ Telegram trả lỗi khi thực hiện ${p.sub}. Kiểm tra lại quyền của bot trong nhóm.` };
  }

  // 7. 6-Tab Telegram-Only Owner DM Panel & Delegated Manager Panel callbacks (DM only)
  if (!data.startsWith("tgp:") && !data.startsWith("tga:")) return null;
  if (!isDM) { await answerCb("Bảng quản lý chỉ dùng trong tin nhắn riêng."); return null; }
  const isOwnerNamespace = data.startsWith("tgp:");
  if (isOwnerNamespace && !owner) { await answerCb("Chỉ Chủ bot được dùng mục này."); return null; }

  let mgrInfo: { profile: NonNullable<Awaited<ReturnType<typeof getManagerProfile>>>; effective: Set<ManagerCapability> } | null = null;
  let allowedTabs: Set<TgTab> | undefined;
  if (!owner) {
    mgrInfo = await effectiveManagerCapabilities(env.LLM_USAGE_DB, actorKey);
    if (!mgrInfo) { await answerCb("Bạn không có quyền quản trị viên."); return null; }
    allowedTabs = managerAllowedTabs(new Set([...mgrInfo.effective].filter(c => TG_CAP_SET.has(c))));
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

  // Tab switch (strictly 6 Telegram-only tabs)
  const tabMatch = data.match(/^(?:tgp|tga):tab:(ov|mg|sv|po|au|bc)$/);
  if (tabMatch) {
    const tab = tabMatch[1] as TgTab;
    if (allowedTabs && !allowedTabs.has(tab)) { await answerCb("Bạn chưa được mở quyền mục này."); return null; }
    await answerCb("Đã chuyển mục.");
    if (tab === "ov") return owner ? renderTgOwnerOverview(env, appOrigin) : renderTgManagerOverview(env, actorId, appOrigin);
    if (tab === "mg") return owner ? renderTgManagersTab(env) : null;
    if (tab === "sv") return renderTgServersTab(env, { prefix, allowedScopes: mgrInfo?.profile.allowedScopes, allowedTabs });
    if (tab === "po") return owner ? renderTgPolicyTab(env) : null;
    if (tab === "au") return renderTgAuditTab(env, { prefix, allowedTabs, includeOwnerAudit: owner });
    if (tab === "bc") return renderTgBroadcastTab(owner, prefix, allowedTabs, appOrigin);
  }

  // Manager Detail / Preset / Single Capability Toggle / Revoke (Owner only, strictly tg:*)
  if (owner && data.startsWith("tgp:mg:")) {
    const targetId = data.slice("tgp:mg:".length);
    if (!validTgManagerId(targetId)) { await answerCb("Chỉ xem được quản trị viên Telegram."); return null; }
    await answerCb("Mở chi tiết quản trị viên.");
    return (await renderTgManagerDetail(env, targetId)) ?? { text: "Không tìm thấy quản trị viên này." };
  }
  if (owner && data.startsWith("tgp:mp:")) {
    const m = data.match(/^tgp:mp:(tg:\d{1,20}):(o|p|m)$/);
    if (!m) { await answerCb("Mức quyền không hợp lệ."); return null; }
    const [, targetId, code] = m;
    const preset = PRESET_CODES[code];
    const caps = MANAGER_PRESETS[preset].filter(c => TG_CAP_SET.has(c));
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "update_manager_perms", targetId, { capabilities: caps });
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, `Xác nhận đổi mức quyền cho ${targetId.slice(3)} sang "${PRESET_LABELS[preset]}" (${caps.length}/${TELEGRAM_CAPABILITIES.length} quyền)?`);
  }
  if (owner && data.startsWith("tgp:mc:")) {
    const m = data.match(/^tgp:mc:(tg:\d{1,20}):(\d{1,2})$/);
    if (!m) { await answerCb("Quyền không hợp lệ."); return null; }
    const [, targetId, idxStr] = m;
    const cap = TELEGRAM_CAPABILITIES[Number(idxStr)];
    if (!cap) { await answerCb("Quyền không hợp lệ."); return null; }
    const profile = await getManagerProfile(env.LLM_USAGE_DB, targetId);
    if (!profile) { await answerCb("Quản trị viên không tồn tại."); return null; }
    const next = new Set([...profile.capabilities].filter(c => TG_CAP_SET.has(c)));
    const adding = !next.has(cap);
    if (adding) next.add(cap); else next.delete(cap);
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "update_manager_perms", targetId, { capabilities: [...next] });
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, `Xác nhận ${adding ? "MỞ" : "TẮT"} quyền "${CAPABILITY_LABELS[cap]}" cho quản trị viên ${targetId.slice(3)}?`);
  }
  if (owner && data.startsWith("tgp:mr:")) {
    const targetId = data.slice("tgp:mr:".length);
    if (!validTgManagerId(targetId)) { await answerCb("ID không hợp lệ."); return null; }
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "revoke_manager", targetId, {});
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, `🗑️ Xác nhận GỠ toàn bộ quyền quản trị viên Telegram của ${targetId.slice(3)}?`, "🗑️ Xác nhận gỡ");
  }

  // Global Policy Ceiling & Defaults (Owner only)
  if (owner && data === "tgp:cl") {
    await answerCb("Mở giới hạn quyền chung.");
    return renderTgCeilingView(env);
  }
  if (owner && data.startsWith("tgp:cs:")) {
    const cap = TELEGRAM_CAPABILITIES[Number(data.slice("tgp:cs:".length))];
    if (!cap) { await answerCb("Quyền không hợp lệ."); return null; }
    const cur = await getManagerPolicyCeiling(env.LLM_USAGE_DB);
    const tgCur = new Set(TELEGRAM_CAPABILITIES.filter(c => cur.has(c)));
    const opening = !tgCur.has(cap);
    if (opening) tgCur.add(cap); else tgCur.delete(cap);
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "update_ceiling", GLOBAL_TG, { capabilities: [...tgCur] });
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, `🔒 Xác nhận ${opening ? "MỞ" : "KHÓA"} giới hạn chung cho quyền "${CAPABILITY_LABELS[cap]}"?`);
  }
  if (owner && data.startsWith("tgp:pt:")) {
    const code = data.slice("tgp:pt:".length);
    const defaults = await getGlobalDefaults(env.LLM_USAGE_DB);
    const map: Record<string, [string, string, string]> = {
      s: ["default_shared_context_mode", defaults.sharedContextMode === "reply_and_thread" ? "off" : "reply_and_thread", "Mặc định hiểu nhiều người chat"],
      v: ["default_vision_enabled", defaults.visionEnabled ? "0" : "1", "Mặc định đọc hình ảnh"],
      c: ["default_code_file_enabled", defaults.codeFileEnabled ? "0" : "1", "Mặc định gửi code thành tệp"],
    };
    const entry = map[code];
    if (!entry) { await answerCb("Cài đặt không hợp lệ."); return null; }
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "update_global_default", entry[0], { key: entry[0], value: entry[1] });
    await answerCb("Mở xác nhận.");
    const nextState = entry[1] === "1" || entry[1] === "reply_and_thread" ? "BẬT" : "TẮT";
    return confirmView("tgp", nonce, `Xác nhận đổi "${entry[2]}" sang ${nextState}?`);
  }
  if (owner && data === "tgp:st") {
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "cleanup_stuck", GLOBAL_TG, {});
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, "🧹 Xác nhận gỡ các câu hỏi bị kẹt trên Telegram?");
  }

  // Telegram Group inventory filter, detail, AI / Memory / Shared toggles, block
  const sfMatch = data.match(/^(?:tgp|tga):sf:(a|o|p):(\d{1,4})$/);
  if (sfMatch) {
    if (allowedTabs && !allowedTabs.has("sv")) { await answerCb("Thiếu quyền xem nhóm."); return null; }
    await answerCb("Đã lọc.");
    return renderTgServersTab(env, {
      filter: sfMatch[1] as "a" | "o" | "p",
      page: Number(sfMatch[2]),
      prefix,
      allowedScopes: mgrInfo?.profile.allowedScopes,
      allowedTabs,
    });
  }
  const svMatch = data.match(/^(?:tgp|tga):sv:(tg:-\d{1,20})$/);
  if (svMatch) {
    const scopeId = svMatch[1];
    if (!owner && (!allowedTabs?.has("sv") || !scopeAllowed(mgrInfo!.profile.allowedScopes, scopeId))) {
      await answerCb("Nhóm nằm ngoài phạm vi quản lý của bạn."); return null;
    }
    const [canAi, canMemory, canFeatures, canQuota] = await Promise.all([
      tgActorHasCapability(env, actorId, "manage_guild_ai", scopeId),
      tgActorHasCapability(env, actorId, "manage_guild_memory", scopeId),
      tgActorHasCapability(env, actorId, "manage_ai_features", scopeId),
      tgActorHasCapability(env, actorId, "manage_quota_policy", scopeId),
    ]);
    await answerCb("Mở chi tiết nhóm.");
    return renderTgServerDetail(env, scopeId, { owner, canAi, canMemory, canFeatures, canQuota, prefix, allowedTabs });
  }
  const saMatch = data.match(/^(?:tgp|tga):sa:(tg:-\d{1,20})$/);
  if (saMatch) {
    const scopeId = saMatch[1];
    if (!await tgActorHasCapability(env, actorId, "manage_guild_ai", scopeId)) {
      await answerCb("Bạn không có quyền bật/tắt AI nhóm này."); return null;
    }
    const cur = await env.LLM_USAGE_DB.prepare("SELECT ai_enabled FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId).first<{ ai_enabled: number }>();
    const nextAi = cur?.ai_enabled === 0 ? 1 : 0;
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "srv_toggle_ai", scopeId, { ai_enabled: nextAi });
    await answerCb("Mở xác nhận.");
    return confirmView(prefix, nonce, `Xác nhận ${nextAi ? "BẬT" : "TẮT"} AI cho nhóm ${scopeId.slice(3)}?`);
  }
  const smMatch = data.match(/^(?:tgp|tga):(sm|sh):(tg:-\d{1,20})$/);
  if (smMatch) {
    const [, kind, scopeId] = smMatch;
    if (!await tgActorHasCapability(env, actorId, "manage_guild_memory", scopeId)) {
      await answerCb("Bạn không có quyền chỉnh trí nhớ nhóm này."); return null;
    }
    const cur = await env.LLM_USAGE_DB.prepare("SELECT memory_enabled, shared_context_mode FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId)
      .first<{ memory_enabled?: number; shared_context_mode?: string }>();
    if (kind === "sm") {
      const nextMem = cur?.memory_enabled === 1 ? 0 : 1;
      const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "srv_toggle_mem", scopeId, { memory_enabled: nextMem });
      await answerCb("Mở xác nhận.");
      return confirmView(prefix, nonce, `Xác nhận ${nextMem ? "BẬT" : "TẮT"} trí nhớ 24 giờ cho nhóm ${scopeId.slice(3)}?`);
    }
    const nextShared = cur?.shared_context_mode === "reply_and_thread" ? "off" : "reply_and_thread";
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "srv_toggle_shared", scopeId, { shared_context_mode: nextShared });
    await answerCb("Mở xác nhận.");
    return confirmView(prefix, nonce, `Xác nhận ${nextShared === "reply_and_thread" ? "BẬT" : "TẮT"} chế độ hiểu nhiều người chat cho nhóm ${scopeId.slice(3)}?`);
  }
  if (owner && data.startsWith("tgp:sb:")) {
    const scopeId = data.slice("tgp:sb:".length);
    if (!validTgScopeId(scopeId)) { await answerCb("Nhóm Telegram không hợp lệ."); return null; }
    const cur = await env.LLM_USAGE_DB.prepare("SELECT blocked FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId).first<{ blocked: number }>();
    const nextBlocked = cur?.blocked === 1 ? 0 : 1;
    const nonce = await createTgPanelAction(env.LLM_USAGE_DB, actorKey, "srv_block", scopeId, { blocked: nextBlocked });
    await answerCb("Mở xác nhận.");
    return confirmView("tgp", nonce, `Xác nhận ${nextBlocked ? "CHẶN HOÀN TOÀN" : "BỎ CHẶN"} nhóm ${scopeId.slice(3)}?`);
  }

  // Audit pagination
  const auMatch = data.match(/^(?:tgp|tga):au:(\d{1,4})$/);
  if (auMatch) {
    if (allowedTabs && !allowedTabs.has("au")) { await answerCb("Thiếu quyền xem lịch sử."); return null; }
    await answerCb("Đã cập nhật.");
    return renderTgAuditTab(env, { page: Number(auMatch[1]), prefix, allowedTabs, includeOwnerAudit: owner });
  }

  return null;
}
