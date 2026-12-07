import { getGlobalDefaults, type SharedContextMode } from "./bot-settings";
import type { Env } from "./llm-queue";
import {
  ANNOUNCEMENT_STYLES,
  cleanLabelText,
  loadDirectoryLabels,
  translateAuditAction,
  translateOutcome,
  upsertDirectoryLabel,
  type AnnouncementStyle,
} from "./panel-labels";
import {
  CAPABILITY_GROUPS,
  CAPABILITY_LABELS,
  effectiveManagerCapabilities,
  getManagerPolicyCeiling,
  getManagerProfile,
  inferPreset,
  MANAGER_PRESETS,
  parseAllowedScopes,
  parseCapabilities,
  PRESET_DESCRIPTIONS,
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
import { telegramApiJson } from "./telegram-panel";
import { verifyTelegramInitData } from "./telegram-webapp-auth";
import { deleteKnowledgeEntry, listKnowledgeEntries, upsertKnowledgeEntry } from "./knowledge-base";

const TG_CAP_SET = new Set<string>(TELEGRAM_CAPABILITIES);
const TG_GROUP_SCOPE_RE = /^tg:-\d{1,20}$/;
const TG_MANAGER_KEY_RE = /^tg:\d{1,20}$/;
const TG_NUMERIC_ID_RE = /^\d{1,20}$/;

function apiJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function sanitizeTelegramCaps(input: unknown): ManagerCapability[] {
  return sanitizeCapabilities(input).filter(c => TG_CAP_SET.has(c));
}

function sanitizeTelegramScopes(input: unknown): "*" | string[] {
  if (input === "*" || input === "" || input === null || input === undefined) return "*";
  const list = typeof input === "string"
    ? input.trim() === "*" ? "*" : input.trim().split(/[\s,]+/).filter(Boolean)
    : Array.isArray(input) ? input : [];
  if (list === "*") return "*";
  const unique: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const normalized = /^-\d{1,20}$/.test(item.trim()) ? `tg:${item.trim()}` : item.trim();
    if (TG_GROUP_SCOPE_RE.test(normalized) && !unique.includes(normalized)) {
      unique.push(normalized);
      if (unique.length >= 25) break;
    }
  }
  return unique.length ? unique : "*";
}

function inferTelegramPreset(caps: Set<ManagerCapability>): ManagerPreset {
  for (const preset of ["observer", "operator", "moderator"] as const) {
    const expected = MANAGER_PRESETS[preset].filter(c => TG_CAP_SET.has(c));
    if (caps.size === expected.length && expected.every(c => caps.has(c))) return preset;
  }
  return inferPreset(caps);
}

async function readBoundedJsonBody(
  request: Request,
  maxBytes = 32_768,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413 }> {
  const contentLength = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await request.body?.cancel().catch(() => undefined);
    return { ok: false, status: 413 };
  }
  const reader = request.body?.getReader();
  let raw = "";
  if (reader) {
    const decoder = new TextDecoder();
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, status: 413 };
        }
        raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ok: true, data: parsed as Record<string, unknown> }
      : { ok: false, status: 400 };
  } catch {
    return { ok: false, status: 400 };
  }
}

function sanitizeBroadcastBody(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim()
    .slice(0, 1500);
}

async function recordAudit(
  db: D1Database,
  actorKey: string,
  action: string,
  targetId: string,
  detail = "",
): Promise<void> {
  await db.prepare(
    "INSERT INTO bot_panel_audit(actor_id, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(actorKey, action, targetId, detail.slice(0, 120), Date.now()).run();
}

async function buildWebAppState(
  env: Env,
  actor: {
    userId: string;
    firstName: string;
    lastName: string;
    username: string;
    owner: boolean;
    managerInfo: { profile: NonNullable<Awaited<ReturnType<typeof getManagerProfile>>>; effective: Set<ManagerCapability> } | null;
  },
) {
  const db = env.LLM_USAGE_DB;
  const today = vietnamDate();
  const now = Date.now();
  const cutoff48h = now - 48 * 60 * 60_000;
  const cutoff24h = now - 24 * 60 * 60_000;

  const effectiveCaps = actor.owner
    ? new Set<ManagerCapability>(TELEGRAM_CAPABILITIES)
    : new Set<ManagerCapability>([...(actor.managerInfo?.effective ?? [])].filter(c => TG_CAP_SET.has(c)));
  const allowedScopes = actor.owner ? "*" : (actor.managerInfo?.profile.allowedScopes ?? "*");

  const canViewGroups = actor.owner || [
    "view_servers",
    "manage_guild_ai",
    "manage_guild_memory",
    "manage_ai_features",
    "manage_quota_policy",
    "clean_bot_messages",
    "send_announcement",
  ].some(c => effectiveCaps.has(c as ManagerCapability));
  const canViewAudit = actor.owner || effectiveCaps.has("view_audit_logs");
  const canBroadcast = actor.owner || effectiveCaps.has("send_announcement");
  const canPauseTelegram = actor.owner || effectiveCaps.has("emergency_pause_global");

  const allowedTabs: string[] = ["overview"];
  if (actor.owner) allowedTabs.push("admins");
  if (canViewGroups) allowedTabs.push("groups");
  if (canBroadcast) allowedTabs.push("broadcast");
  if (actor.owner) allowedTabs.push("settings");
  if (canViewAudit) allowedTabs.push("audit");

  // Single parallel D1 wave instead of 4 sequential round-trips.
  const [
    labelsMap,
    ceilingSet,
    defaults,
    batchRes,
    mgrRows,
    groupsBatch,
    auditBatch,
  ] = await Promise.all([
    loadDirectoryLabels(db, "telegram"),
    getManagerPolicyCeiling(db),
    getGlobalDefaults(db),
    db.batch([
      db.prepare("SELECT scope_id, ai_enabled FROM bot_ai_settings WHERE scope_id IN ('global', 'global_telegram')"),
      db.prepare("SELECT COUNT(*) AS n FROM bot_managers WHERE user_id LIKE 'tg:%'"),
      db.prepare("SELECT COUNT(DISTINCT guild_id) AS n FROM ai_jobs WHERE created_at >= ? AND guild_id LIKE 'tg:-%'").bind(cutoff48h),
      db.prepare("SELECT COALESCE(SUM(request_count), 0) AS n FROM daily_ai_requests WHERE day = ? AND guild_id LIKE 'tg:%'").bind(today),
      db.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status != 'completed' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN created_at >= ? AND outcome IN ('answer_unavailable','delivery_exhausted','stream_interrupted','memory_unavailable') THEN 1 ELSE 0 END) AS errors24h,
                SUM(CASE WHEN status IN ('generating','delivering') AND lease_until > 0 AND lease_until < ? THEN 1 ELSE 0 END) AS stuck
         FROM ai_jobs WHERE created_at >= ? AND guild_id LIKE 'tg:%'`,
      ).bind(cutoff24h, now, cutoff48h),
    ]),
    actor.owner
      ? db.prepare(
        `SELECT m.user_id, m.created_at, p.preset, p.capabilities, p.allowed_scopes, p.updated_at
         FROM bot_managers m
         LEFT JOIN bot_manager_profiles p ON p.user_id = m.user_id
         WHERE m.user_id LIKE 'tg:%'
         ORDER BY m.created_at DESC, m.user_id LIMIT 50`,
      ).all<{
        user_id: string;
        created_at: number;
        preset?: string | null;
        capabilities?: string | null;
        allowed_scopes?: string | null;
        updated_at?: number | null;
      }>()
      : Promise.resolve(null),
    canViewGroups
      ? db.batch([
        db.prepare(
          `SELECT scope_id, ai_enabled, memory_enabled, shared_context_mode, vision_enabled, code_file_enabled, nl_moderation_enabled, antispam_enabled, daily_quota_override, blocked
           FROM bot_ai_settings WHERE scope_id LIKE 'tg:-%'`,
        ),
        db.prepare(
          "SELECT guild_id, COUNT(*) AS jobs FROM ai_jobs WHERE created_at >= ? AND guild_id LIKE 'tg:-%' GROUP BY guild_id",
        ).bind(cutoff48h),
        db.prepare("SELECT guild_id, request_count FROM daily_ai_requests WHERE day = ? AND guild_id LIKE 'tg:-%'").bind(today),
      ])
      : Promise.resolve(null),
    canViewAudit
      ? db.batch([
        db.prepare(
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
           ORDER BY created_at DESC LIMIT 40`,
        ),
        db.prepare(
          `SELECT outcome, COUNT(*) AS n
           FROM ai_jobs
           WHERE created_at >= ? AND guild_id LIKE 'tg:%' AND outcome IS NOT NULL AND outcome != 'answered'
           GROUP BY outcome ORDER BY n DESC LIMIT 8`,
        ).bind(cutoff24h),
      ])
      : Promise.resolve(null),
  ]);

  const globalRows = batchRes[0].results as Array<{ scope_id: string; ai_enabled: number }>;
  const masterPaused = globalRows.some(r => r.scope_id === "global" && r.ai_enabled !== 1);
  const telegramPaused = globalRows.some(r => r.scope_id === "global_telegram" && r.ai_enabled !== 1);
  const adminCount = (batchRes[1].results[0] as { n?: number } | undefined)?.n ?? 0;
  const activeGroups48h = (batchRes[2].results[0] as { n?: number } | undefined)?.n ?? 0;
  const todayRequests = (batchRes[3].results[0] as { n?: number } | undefined)?.n ?? 0;
  const jobStats = (batchRes[4].results[0] ?? {}) as { total?: number; pending?: number; errors24h?: number; stuck?: number };

  const tgCeiling = TELEGRAM_CAPABILITIES.filter(c => ceilingSet.has(c));

  // Admins list (Owner only, strictly Telegram managers)
  let admins: Array<{
    managerKey: string;
    rawId: string;
    displayName: string;
    note: string;
    preset: ManagerPreset;
    presetLabel: string;
    capabilities: ManagerCapability[];
    effectiveCount: number;
    allowedScopes: "*" | string[];
    createdAt: number;
    updatedAt: number;
  }> = [];

  if (actor.owner && mgrRows) {
    admins = mgrRows.results.map(r => {
      const preset = (r.preset ?? "moderator") as ManagerPreset;
      const capSet = parseCapabilities(r.capabilities, preset);
      const tgCaps = TELEGRAM_CAPABILITIES.filter(c => capSet.has(c));
      const effCount = tgCaps.filter(c => ceilingSet.has(c)).length;
      const rawScopes = parseAllowedScopes(r.allowed_scopes);
      const tgScopes: "*" | string[] = rawScopes === "*"
        ? "*"
        : rawScopes.filter(s => TG_GROUP_SCOPE_RE.test(s));
      const label = labelsMap.get(r.user_id);
      const resolvedPreset = inferTelegramPreset(new Set(tgCaps));
      return {
        managerKey: r.user_id,
        rawId: r.user_id.slice(3),
        displayName: label?.displayName || "",
        note: label?.note || "",
        preset: resolvedPreset,
        presetLabel: PRESET_LABELS[resolvedPreset],
        capabilities: tgCaps,
        effectiveCount: effCount,
        allowedScopes: tgScopes === "*" ? "*" : (tgScopes.length ? tgScopes : "*"),
        createdAt: r.created_at ?? 0,
        updatedAt: r.updated_at ?? 0,
      };
    });
  }

  // Telegram Groups list (strictly tg:-*)
  let groups: Array<{
    scopeId: string;
    chatId: string;
    displayName: string;
    note: string;
    aiEnabled: boolean;
    memoryEnabled: boolean;
    sharedContextMode: SharedContextMode;
    visionEnabled: boolean;
    codeFileEnabled: boolean;
    nlModerationEnabled: boolean;
    antispamEnabled: boolean;
    dailyQuotaLimit: number;
    usedToday: number;
    jobs48h: number;
    blocked: boolean;
    canAi: boolean;
    canMemory: boolean;
    canFeatures: boolean;
    canQuota: boolean;
    canClean: boolean;
    canAnnounce: boolean;
    canBlock: boolean;
  }> = [];

  if (canViewGroups && groupsBatch) {
    const [cfgRes, activeRes, usageRes] = groupsBatch;

    const cfgMap = new Map<string, {
      ai_enabled: number;
      memory_enabled: number;
      shared_context_mode?: string;
      vision_enabled?: number;
      code_file_enabled?: number;
      nl_moderation_enabled?: number;
      antispam_enabled?: number;
      daily_quota_override?: number | null;
      blocked?: number;
    }>();
    const scopeSet = new Set<string>();

    for (const r of cfgRes.results as Array<{
      scope_id: string;
      ai_enabled: number;
      memory_enabled: number;
      shared_context_mode?: string;
      vision_enabled?: number;
      code_file_enabled?: number;
      nl_moderation_enabled?: number;
      antispam_enabled?: number;
      daily_quota_override?: number | null;
      blocked?: number;
    }>) {
      if (!TG_GROUP_SCOPE_RE.test(r.scope_id)) continue;
      cfgMap.set(r.scope_id, r);
      scopeSet.add(r.scope_id);
    }

    const jobsMap = new Map<string, number>();
    for (const r of activeRes.results as Array<{ guild_id: string; jobs: number }>) {
      if (!TG_GROUP_SCOPE_RE.test(r.guild_id)) continue;
      jobsMap.set(r.guild_id, r.jobs);
      scopeSet.add(r.guild_id);
    }

    const usageMap = new Map<string, number>();
    for (const r of usageRes.results as Array<{ guild_id: string; request_count: number }>) {
      if (!TG_GROUP_SCOPE_RE.test(r.guild_id)) continue;
      usageMap.set(r.guild_id, r.request_count);
      scopeSet.add(r.guild_id);
    }

    for (const [entityId] of labelsMap) {
      if (TG_GROUP_SCOPE_RE.test(entityId)) scopeSet.add(entityId);
    }

    if (allowedScopes !== "*") {
      for (const s of allowedScopes) {
        if (TG_GROUP_SCOPE_RE.test(s)) scopeSet.add(s);
      }
    }

    groups = [...scopeSet]
      .filter(scopeId => actor.owner || scopeAllowed(allowedScopes, scopeId))
      .map(scopeId => {
        const c = cfgMap.get(scopeId);
        const label = labelsMap.get(scopeId);
        return {
          scopeId,
          chatId: scopeId.slice(3),
          displayName: label?.displayName || "",
          note: label?.note || "",
          aiEnabled: c ? c.ai_enabled === 1 : true,
          memoryEnabled: c ? c.memory_enabled === 1 : false,
          sharedContextMode: (c ? (c.shared_context_mode === "reply_and_thread" ? "reply_and_thread" : "off") : defaults.sharedContextMode) as SharedContextMode,
          visionEnabled: c ? c.vision_enabled !== 0 : defaults.visionEnabled,
          codeFileEnabled: c ? c.code_file_enabled !== 0 : defaults.codeFileEnabled,
          nlModerationEnabled: c?.nl_moderation_enabled === 1,
          antispamEnabled: c?.antispam_enabled === 1,
          dailyQuotaLimit: typeof c?.daily_quota_override === "number" ? c.daily_quota_override : DAILY_REQUEST_LIMIT,
          usedToday: usageMap.get(scopeId) ?? 0,
          jobs48h: jobsMap.get(scopeId) ?? 0,
          blocked: c?.blocked === 1,
          canAi: actor.owner || effectiveCaps.has("manage_guild_ai"),
          canMemory: actor.owner || effectiveCaps.has("manage_guild_memory"),
          canFeatures: actor.owner || effectiveCaps.has("manage_ai_features"),
          canQuota: actor.owner || effectiveCaps.has("manage_quota_policy"),
          canClean: actor.owner || effectiveCaps.has("clean_bot_messages"),
          canAnnounce: actor.owner || effectiveCaps.has("send_announcement"),
          canBlock: actor.owner,
        };
      })
      .sort((a, b) => b.jobs48h - a.jobs48h || a.scopeId.localeCompare(b.scopeId));
  }

  // Telegram-only Audit & 24h Errors
  let audit: Array<{
    actorId: string;
    actorLabel: string;
    action: string;
    actionLabel: string;
    targetId: string;
    targetLabel: string;
    detail: string;
    createdAt: number;
  }> = [];
  let errorBreakdown24h: Array<{ outcome: string; outcomeLabel: string; count: number }> = [];

  if (canViewAudit && auditBatch) {
    const [auditRes, errRes] = auditBatch;

    const rawAudit = auditRes.results as Array<{
      actor_id: string;
      action: string;
      target_id: string;
      detail: string;
      created_at: number;
    }>;

    const ownerOnlyActions = new Set(["grant_manager", "revoke_manager", "update_ceiling"]);
    const filteredAudit = rawAudit.filter(r => {
      if (!actor.owner && ownerOnlyActions.has(r.action)) return false;
      if (!actor.owner && allowedScopes !== "*" && TG_GROUP_SCOPE_RE.test(r.target_id)) {
        return scopeAllowed(allowedScopes, r.target_id);
      }
      return true;
    });

    audit = filteredAudit.slice(0, 30).map(r => {
      const actorLbl = labelsMap.get(r.actor_id)?.displayName
        || (r.actor_id === `tg:${actor.userId}` ? "Bạn" : r.actor_id.replace(/^tg:/, "ID "));
      const targetLbl = r.target_id === "global_telegram" || r.target_id === "global"
        ? "Toàn bộ Telegram"
        : r.target_id === "all"
          ? "Tất cả nhóm hoạt động"
          : (labelsMap.get(r.target_id)?.displayName || r.target_id.replace(/^tg:/, ""));
      return {
        actorId: r.actor_id,
        actorLabel: actorLbl,
        action: r.action,
        actionLabel: translateAuditAction(r.action),
        targetId: r.target_id,
        targetLabel: targetLbl,
        detail: r.detail || "",
        createdAt: r.created_at,
      };
    });

    errorBreakdown24h = (errRes.results as Array<{ outcome: string; n: number }>).map(e => ({
      outcome: e.outcome,
      outcomeLabel: translateOutcome(e.outcome),
      count: e.n,
    }));
  }

  return {
    ok: true,
    platform: "telegram",
    role: actor.owner ? "owner" : "manager",
    roleLabel: actor.owner ? "Chủ bot" : "Quản trị viên",
    user: {
      userId: actor.userId,
      name: [actor.firstName, actor.lastName].filter(Boolean).join(" ") || actor.username || `ID ${actor.userId}`,
      username: actor.username,
    },
    allowedTabs,
    effectiveCapabilities: [...effectiveCaps],
    allowedScopes,
    canPauseTelegram,
    overview: {
      aiEnabled: !masterPaused && !telegramPaused,
      masterPaused,
      telegramPaused,
      todayDate: today,
      todayRequests,
      defaultDailyQuota: DAILY_REQUEST_LIMIT,
      activeGroups48h,
      jobs48h: jobStats.total ?? 0,
      pendingJobs: jobStats.pending ?? 0,
      errors24h: jobStats.errors24h ?? 0,
      stuckJobs: jobStats.stuck ?? 0,
      adminCount,
      ceilingOpenCount: tgCeiling.length,
      ceilingTotal: TELEGRAM_CAPABILITIES.length,
    },
    admins,
    ceiling: actor.owner ? tgCeiling : [],
    groups,
    defaults: actor.owner ? defaults : null,
    audit,
    errorBreakdown24h,
    catalog: {
      groups: CAPABILITY_GROUPS
        .map(g => ({
          title: g.title,
          items: g.items
            .filter(c => TG_CAP_SET.has(c))
            .map(c => ({ key: c, label: CAPABILITY_LABELS[c] })),
        }))
        .filter(g => g.items.length > 0),
      presets: (["observer", "operator", "moderator"] as const).map(key => ({
        key,
        label: PRESET_LABELS[key],
        description: PRESET_DESCRIPTIONS[key],
        capabilities: MANAGER_PRESETS[key].filter(c => TG_CAP_SET.has(c)),
      })),
      announcementStyles: Object.entries(ANNOUNCEMENT_STYLES).map(([key, v]) => ({
        key,
        label: v.label,
        prefix: v.prefix,
      })),
    },
  };
}

export async function handleTelegramWebAppApi(
  request: Request,
  env: Env,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    return apiJson({ ok: false, error: "Bot Telegram chưa được cấu hình." }, 503);
  }
  const initData = request.headers.get("x-telegram-init-data");
  const auth = await verifyTelegramInitData(initData, env.TELEGRAM_BOT_TOKEN);
  if (!auth.ok) {
    return apiJson({ ok: false, error: auth.error }, 401);
  }

  const userId = auth.user.userId;
  const actorKey = `tg:${userId}`;
  const owner = telegramOwnerIds(env).has(userId);
  const managerInfo = owner ? null : await effectiveManagerCapabilities(env.LLM_USAGE_DB, actorKey);
  if (!owner && !managerInfo) {
    return apiJson({
      ok: false,
      error: "Tài khoản của bạn chưa được Chủ bot cấp quyền quản lý Yuuka trên Telegram.",
    }, 403);
  }

  const path = new URL(request.url).pathname;
  const db = env.LLM_USAGE_DB;
  const now = Date.now();

  try {
    if (request.method === "GET" && path === "/telegram/app/api/state") {
      const state = await buildWebAppState(env, {
        ...auth.user,
        owner,
        managerInfo,
      });
      return apiJson(state);
    }

    if (request.method !== "POST") {
      return apiJson({ ok: false, error: "Phương thức không được hỗ trợ." }, 405);
    }

    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin) {
      return apiJson({ ok: false, error: "Nguồn yêu cầu không hợp lệ." }, 403);
    }

    const parsed = await readBoundedJsonBody(request, 32_768);
    if (!parsed.ok) {
      return apiJson(
        { ok: false, error: parsed.status === 413 ? "Dữ liệu gửi lên vượt giới hạn cho phép." : "Dữ liệu gửi lên không hợp lệ." },
        parsed.status,
      );
    }
    const body = parsed.data;

    // --- 1. Grant Telegram Admin (Owner only) ---
    if (path === "/telegram/app/api/admins/grant") {
      if (!owner) return apiJson({ ok: false, error: "Chỉ Chủ bot mới được thêm quản trị viên." }, 403);
      const rawId = String(body.tgUserId ?? "").trim().replace(/^tg:/, "");
      if (!TG_NUMERIC_ID_RE.test(rawId) || telegramOwnerIds(env).has(rawId)) {
        return apiJson({ ok: false, error: "ID Telegram không hợp lệ hoặc đang là Chủ bot." }, 400);
      }
      const targetKey = `tg:${rawId}`;
      const presetInput = String(body.preset ?? "operator") as ManagerPreset;
      const caps = Array.isArray(body.capabilities)
        ? sanitizeTelegramCaps(body.capabilities)
        : (presetInput === "observer" || presetInput === "operator" || presetInput === "moderator"
          ? MANAGER_PRESETS[presetInput].filter(c => TG_CAP_SET.has(c))
          : MANAGER_PRESETS.operator.filter(c => TG_CAP_SET.has(c)));
      const preset = inferTelegramPreset(new Set(caps));
      const scopes = sanitizeTelegramScopes(body.allowedScopes);

      await db.batch([
        db.prepare("INSERT OR IGNORE INTO bot_managers(user_id, granted_by, created_at) VALUES (?, ?, ?)")
          .bind(targetKey, actorKey, now),
        db.prepare(
          `INSERT INTO bot_manager_profiles(user_id, preset, capabilities, allowed_scopes, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             preset = excluded.preset,
             capabilities = excluded.capabilities,
             allowed_scopes = excluded.allowed_scopes,
             updated_at = excluded.updated_at`,
        ).bind(targetKey, preset, JSON.stringify(caps), serializeAllowedScopes(scopes), now),
        db.prepare("INSERT INTO bot_admin_audit(actor_id, action, target_id, created_at) VALUES (?, 'grant_manager', ?, ?)")
          .bind(actorKey, targetKey, now),
      ]);

      const displayName = cleanLabelText(body.displayName, 60);
      const note = cleanLabelText(body.note, 160);
      if (displayName || note) {
        await upsertDirectoryLabel(db, {
          entityId: targetKey,
          platform: "telegram",
          kind: "manager",
          displayName,
          note,
        });
      }

      return apiJson({
        ok: true,
        message: `Đã thêm quản trị viên ${displayName || rawId} (${PRESET_LABELS[preset]} · ${caps.length}/${TELEGRAM_CAPABILITIES.length} quyền).`,
      });
    }

    // --- 2. Update Telegram Admin permissions / scopes / label (Owner only) ---
    if (path === "/telegram/app/api/admins/update") {
      if (!owner) return apiJson({ ok: false, error: "Chỉ Chủ bot mới được chỉnh quyền quản trị viên." }, 403);
      const targetId = String(body.targetId ?? "").trim();
      if (!TG_MANAGER_KEY_RE.test(targetId) || telegramOwnerIds(env).has(targetId.slice(3))) {
        return apiJson({ ok: false, error: "Chỉ chỉnh được quản trị viên thuộc Telegram." }, 400);
      }
      const existing = await getManagerProfile(db, targetId);
      if (!existing) {
        return apiJson({ ok: false, error: "Quản trị viên này không còn trong danh sách." }, 404);
      }
      let nextCaps: ManagerCapability[];
      if (Array.isArray(body.capabilities)) {
        nextCaps = sanitizeTelegramCaps(body.capabilities);
      } else if (body.preset === "observer" || body.preset === "operator" || body.preset === "moderator") {
        nextCaps = MANAGER_PRESETS[body.preset].filter(c => TG_CAP_SET.has(c));
      } else {
        nextCaps = TELEGRAM_CAPABILITIES.filter(c => existing.capabilities.has(c));
      }
      const nextPreset = inferTelegramPreset(new Set(nextCaps));
      const nextScopes = body.allowedScopes !== undefined
        ? sanitizeTelegramScopes(body.allowedScopes)
        : existing.allowedScopes;

      await db.prepare(
        `INSERT INTO bot_manager_profiles(user_id, preset, capabilities, allowed_scopes, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           preset = excluded.preset,
           capabilities = excluded.capabilities,
           allowed_scopes = excluded.allowed_scopes,
           updated_at = excluded.updated_at`,
      ).bind(targetId, nextPreset, JSON.stringify(nextCaps), serializeAllowedScopes(nextScopes), now).run();

      if (body.displayName !== undefined || body.note !== undefined) {
        await upsertDirectoryLabel(db, {
          entityId: targetId,
          platform: "telegram",
          kind: "manager",
          displayName: String(body.displayName ?? ""),
          note: String(body.note ?? ""),
        });
      }

      await recordAudit(db, actorKey, "update_manager_perms", targetId, `${PRESET_LABELS[nextPreset]} (${nextCaps.length}/${TELEGRAM_CAPABILITIES.length})`);
      return apiJson({
        ok: true,
        message: `Đã lưu quyền cho quản trị viên (${PRESET_LABELS[nextPreset]} · ${nextCaps.length}/${TELEGRAM_CAPABILITIES.length} quyền).`,
      });
    }

    // --- 3. Revoke Telegram Admin (Owner only) ---
    if (path === "/telegram/app/api/admins/revoke") {
      if (!owner) return apiJson({ ok: false, error: "Chỉ Chủ bot mới được gỡ quản trị viên." }, 403);
      const targetId = String(body.targetId ?? "").trim();
      if (!TG_MANAGER_KEY_RE.test(targetId) || telegramOwnerIds(env).has(targetId.slice(3))) {
        return apiJson({ ok: false, error: "ID quản trị viên Telegram không hợp lệ." }, 400);
      }
      await db.batch([
        db.prepare("DELETE FROM bot_managers WHERE user_id = ?").bind(targetId),
        db.prepare("DELETE FROM bot_manager_profiles WHERE user_id = ?").bind(targetId),
        db.prepare("INSERT INTO bot_admin_audit(actor_id, action, target_id, created_at) VALUES (?, 'revoke_manager', ?, ?)")
          .bind(actorKey, targetId, now),
      ]);
      return apiJson({ ok: true, message: `Đã gỡ quyền quản trị viên của ${targetId.slice(3)}.` });
    }

    // --- 4. Update Global Admin Ceiling for Telegram (Owner only) ---
    if (path === "/telegram/app/api/ceiling") {
      if (!owner) return apiJson({ ok: false, error: "Chỉ Chủ bot mới được chỉnh giới hạn quyền chung." }, 403);
      const nextTgCaps = sanitizeTelegramCaps(body.capabilities);
      const currentCeiling = await getManagerPolicyCeiling(db);
      // Preserve Discord-only use_automod bit so Telegram edits never disturb Discord policy
      const combined: ManagerCapability[] = [...nextTgCaps];
      if (currentCeiling.has("use_automod")) combined.push("use_automod");

      await db.prepare(
        `INSERT INTO bot_global_policy(key, value, updated_by, updated_at)
         VALUES ('manager_policy_ceiling', ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      ).bind(JSON.stringify(combined), actorKey, now).run();
      await recordAudit(db, actorKey, "update_ceiling", "global_telegram", `${nextTgCaps.length}/${TELEGRAM_CAPABILITIES.length} quyền mở`);
      return apiJson({
        ok: true,
        message: `Đã cập nhật giới hạn quyền chung (${nextTgCaps.length}/${TELEGRAM_CAPABILITIES.length} quyền đang mở).`,
      });
    }

    // --- 5. Update Per-Group Settings / Quota / Label (Owner or Scoped Manager) ---
    if (path === "/telegram/app/api/groups/update") {
      const scopeId = String(body.scopeId ?? "").trim();
      if (!TG_GROUP_SCOPE_RE.test(scopeId)) {
        return apiJson({ ok: false, error: "ID nhóm Telegram không hợp lệ (dạng tg:-100...)." }, 400);
      }
      if (!owner && (!managerInfo || !scopeAllowed(managerInfo.profile.allowedScopes, scopeId))) {
        return apiJson({ ok: false, error: "Bạn không được phân công quản lý nhóm này." }, 403);
      }
      const hasCap = (cap: ManagerCapability) => owner || Boolean(managerInfo?.effective.has(cap));

      await db.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(scopeId).run();
      const cur = await db.prepare("SELECT * FROM bot_ai_settings WHERE scope_id = ?").bind(scopeId).first<{
        ai_enabled: number;
        memory_enabled: number;
        shared_context_mode?: string;
        vision_enabled?: number;
        code_file_enabled?: number;
        nl_moderation_enabled?: number;
        antispam_enabled?: number;
        daily_quota_override?: number | null;
      }>();
      if (!cur) return apiJson({ ok: false, error: "Không đọc được cài đặt nhóm." }, 500);

      let aiEnabled = cur.ai_enabled;
      let memoryEnabled = cur.memory_enabled;
      let sharedMode: SharedContextMode = cur.shared_context_mode === "reply_and_thread" ? "reply_and_thread" : "off";
      let visionEnabled = cur.vision_enabled === 0 ? 0 : 1;
      let codeFileEnabled = cur.code_file_enabled === 0 ? 0 : 1;
      let nlModEnabled = cur.nl_moderation_enabled === 1 ? 1 : 0;
      let antispamEnabled = cur.antispam_enabled === 1 ? 1 : 0;
      let quotaOverride = cur.daily_quota_override ?? null;
      const changed: string[] = [];

      if (typeof body.aiEnabled === "boolean") {
        const next = body.aiEnabled ? 1 : 0;
        if (next !== aiEnabled) {
          if (!hasCap("manage_guild_ai")) return apiJson({ ok: false, error: "Bạn chưa được cấp quyền bật/tắt AI trong nhóm." }, 403);
          aiEnabled = next;
          changed.push(next ? "AI:Bật" : "AI:Tắt");
        }
      }
      if (typeof body.memoryEnabled === "boolean") {
        const next = body.memoryEnabled ? 1 : 0;
        if (next !== memoryEnabled) {
          if (!hasCap("manage_guild_memory")) return apiJson({ ok: false, error: "Bạn chưa được cấp quyền chỉnh trí nhớ nhóm." }, 403);
          memoryEnabled = next;
          changed.push(next ? "Trí nhớ:Bật" : "Trí nhớ:Tắt");
        }
      }
      if (body.sharedContextMode === "off" || body.sharedContextMode === "reply_and_thread") {
        if (body.sharedContextMode !== sharedMode) {
          if (!hasCap("manage_guild_memory")) return apiJson({ ok: false, error: "Bạn chưa được cấp quyền chỉnh chế độ nhiều người chat." }, 403);
          sharedMode = body.sharedContextMode;
          changed.push(sharedMode === "reply_and_thread" ? "Nhiều người:Bật" : "Nhiều người:Tắt");
        }
      }
      if (typeof body.visionEnabled === "boolean") {
        const next = body.visionEnabled ? 1 : 0;
        if (next !== visionEnabled) {
          if (!hasCap("manage_ai_features")) return apiJson({ ok: false, error: "Bạn chưa được cấp quyền bật/tắt đọc hình ảnh." }, 403);
          visionEnabled = next;
          changed.push(next ? "Đọc ảnh:Bật" : "Đọc ảnh:Tắt");
        }
      }
      if (typeof body.codeFileEnabled === "boolean") {
        const next = body.codeFileEnabled ? 1 : 0;
        if (next !== codeFileEnabled) {
          if (!hasCap("manage_ai_features")) return apiJson({ ok: false, error: "Bạn chưa được cấp quyền bật/tắt gửi tệp code." }, 403);
          codeFileEnabled = next;
          changed.push(next ? "Tệp code:Bật" : "Tệp code:Tắt");
        }
      }
      if (typeof body.nlModerationEnabled === "boolean") {
        const next = body.nlModerationEnabled ? 1 : 0;
        if (next !== nlModEnabled) {
          if (!hasCap("manage_ai_features") && !hasCap("manage_guild_ai")) {
            return apiJson({ ok: false, error: "Bạn chưa được cấp quyền bật/tắt AI quản trị ngôn ngữ tự nhiên." }, 403);
          }
          nlModEnabled = next;
          changed.push(next ? "AI Quản trị:Bật" : "AI Quản trị:Tắt");
        }
      }
      if (typeof body.antispamEnabled === "boolean") {
        const next = body.antispamEnabled ? 1 : 0;
        if (next !== antispamEnabled) {
          if (!hasCap("manage_ai_features") && !hasCap("manage_guild_ai")) {
            return apiJson({ ok: false, error: "Bạn chưa được cấp quyền bật/tắt Anti-Spam nhóm." }, 403);
          }
          antispamEnabled = next;
          changed.push(next ? "Anti-Spam:Bật" : "Anti-Spam:Tắt");
        }
      }
      if (body.dailyQuotaLimit !== undefined) {
        const q = Number(body.dailyQuotaLimit);
        if (!Number.isInteger(q) || q < 1 || q > DAILY_REQUEST_LIMIT) {
          return apiJson({ ok: false, error: `Giới hạn lượt hỏi phải là số nguyên từ 1 đến ${DAILY_REQUEST_LIMIT.toLocaleString("vi-VN")}.` }, 400);
        }
        if (q !== (quotaOverride ?? DAILY_REQUEST_LIMIT)) {
          if (!hasCap("manage_quota_policy")) return apiJson({ ok: false, error: "Bạn chưa được cấp quyền đổi giới hạn lượt hỏi." }, 403);
          quotaOverride = q;
          changed.push(`Hạn mức:${q}`);
        }
      }

      if (changed.length > 0) {
        await db.prepare(
          `UPDATE bot_ai_settings
           SET ai_enabled = ?, memory_enabled = ?, shared_context_mode = ?, vision_enabled = ?, code_file_enabled = ?, nl_moderation_enabled = ?, antispam_enabled = ?, daily_quota_override = ?, version = version + 1
           WHERE scope_id = ?`,
        ).bind(aiEnabled, memoryEnabled, sharedMode, visionEnabled, codeFileEnabled, nlModEnabled, antispamEnabled, quotaOverride, scopeId).run();
        await recordAudit(db, actorKey, "update_group_settings", scopeId, changed.join(", "));
      }

      if (body.displayName !== undefined || body.note !== undefined) {
        if (!owner && !hasCap("manage_guild_ai")) {
          return apiJson({ ok: false, error: "Bạn chưa được cấp quyền đặt tên gợi nhớ cho nhóm." }, 403);
        }
        await upsertDirectoryLabel(db, {
          entityId: scopeId,
          platform: "telegram",
          kind: "scope",
          displayName: String(body.displayName ?? ""),
          note: String(body.note ?? ""),
        });
        if (changed.length === 0) {
          await recordAudit(db, actorKey, "update_directory_label", scopeId, cleanLabelText(body.displayName, 40));
        }
      }

      return apiJson({ ok: true, message: "Đã lưu cài đặt cho nhóm." });
    }

    // --- 6. Block / Unblock Telegram Group (Owner only) ---
    if (path === "/telegram/app/api/groups/block") {
      if (!owner) return apiJson({ ok: false, error: "Chỉ Chủ bot mới được chặn hoặc bỏ chặn nhóm." }, 403);
      const scopeId = String(body.scopeId ?? "").trim();
      if (!TG_GROUP_SCOPE_RE.test(scopeId)) {
        return apiJson({ ok: false, error: "ID nhóm Telegram không hợp lệ." }, 400);
      }
      const nextBlocked = body.blocked === true ? 1 : 0;
      await db.batch([
        db.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES (?)").bind(scopeId),
        db.prepare("UPDATE bot_ai_settings SET blocked = ?, version = version + 1 WHERE scope_id = ?").bind(nextBlocked, scopeId),
      ]);
      await recordAudit(db, actorKey, "srv_block", scopeId, nextBlocked ? "Đã chặn" : "Đã bỏ chặn");
      return apiJson({ ok: true, message: nextBlocked ? "Đã chặn nhóm sử dụng Yuuka AI." : "Đã bỏ chặn nhóm." });
    }

    // --- 7. Clean Bot-Only Messages in a Telegram Group ---
    if (path === "/telegram/app/api/groups/clean") {
      const scopeId = String(body.scopeId ?? "").trim();
      const amount = Number(body.amount ?? 10);
      if (!TG_GROUP_SCOPE_RE.test(scopeId) || !Number.isInteger(amount) || amount < 1 || amount > 50) {
        return apiJson({ ok: false, error: "Chọn nhóm hợp lệ và số lượng từ 1 đến 50 tin nhắn." }, 400);
      }
      const allowed = owner || Boolean(managerInfo && managerInfo.effective.has("clean_bot_messages") && scopeAllowed(managerInfo.profile.allowedScopes, scopeId));
      if (!allowed) return apiJson({ ok: false, error: "Bạn chưa được cấp quyền dọn tin nhắn của bot trong nhóm này." }, 403);

      const chatId = scopeId.slice(3);
      const rows = await db.prepare(
        "SELECT message_id FROM ai_message_topics WHERE platform = 'telegram' AND channel_id = ? AND speaker_id = 'bot' ORDER BY created_at DESC LIMIT ?",
      ).bind(chatId, amount).all<{ message_id: string }>();

      let deleted = 0;
      for (const r of rows.results) {
        if (!/^\d{1,20}$/.test(r.message_id)) continue;
        const res = await telegramApiJson(env.TELEGRAM_BOT_TOKEN, "deleteMessage", {
          chat_id: chatId,
          message_id: Number(r.message_id),
        }, fetcher);
        if (res.ok) deleted += 1;
      }
      await recordAudit(db, actorKey, "clean_bot_messages", scopeId, `Đã xóa ${deleted}/${rows.results.length} tin`);
      return apiJson({
        ok: true,
        deleted,
        scanned: rows.results.length,
        message: `Đã xóa ${deleted}/${rows.results.length} tin nhắn gần nhất của bot (không chạm tin nhắn thành viên).`,
      });
    }

    // --- 8. Send Announcement (Single Group, Multi-Selected Groups, or All Active Telegram Groups) ---
    if (path === "/telegram/app/api/broadcast") {
      const mode = body.mode === "all" ? "all" : "selected";
      const styleKey = (typeof body.style === "string" && body.style in ANNOUNCEMENT_STYLES
        ? body.style
        : "info") as AnnouncementStyle;
      const title = cleanLabelText(body.title, 120);
      const content = sanitizeBroadcastBody(body.body);
      if (!content) return apiJson({ ok: false, error: "Vui lòng nhập nội dung thông báo." }, 400);

      let targets: string[] = [];
      if (mode === "all") {
        if (!owner) return apiJson({ ok: false, error: "Chỉ Chủ bot mới được gửi thông báo tới tất cả nhóm." }, 403);
        const cutoff = now - 48 * 60 * 60_000;
        const rows = await db.prepare(
          "SELECT DISTINCT guild_id FROM ai_jobs WHERE created_at >= ? AND guild_id LIKE 'tg:-%' LIMIT 30",
        ).bind(cutoff).all<{ guild_id: string }>();
        targets = rows.results.map(r => r.guild_id).filter(id => TG_GROUP_SCOPE_RE.test(id));
      } else {
        if (!owner && !managerInfo?.effective.has("send_announcement")) {
          return apiJson({ ok: false, error: "Bạn chưa được cấp quyền gửi thông báo." }, 403);
        }
        const rawIds = Array.isArray(body.targetIds) ? body.targetIds : [];
        for (const item of rawIds) {
          if (typeof item !== "string") continue;
          const normalized = /^-\d{1,20}$/.test(item.trim()) ? `tg:${item.trim()}` : item.trim();
          if (TG_GROUP_SCOPE_RE.test(normalized) && !targets.includes(normalized)) {
            targets.push(normalized);
            if (targets.length >= 25) break;
          }
        }
        if (!targets.length) {
          return apiJson({ ok: false, error: "Hãy chọn ít nhất 1 nhóm Telegram cần gửi thông báo." }, 400);
        }
        if (!owner) {
          for (const t of targets) {
            if (!scopeAllowed(managerInfo!.profile.allowedScopes, t)) {
              return apiJson({ ok: false, error: `Bạn không có quyền gửi thông báo vào nhóm ${t.slice(3)}.` }, 403);
            }
          }
        }
      }

      const header = title
        ? `${ANNOUNCEMENT_STYLES[styleKey].prefix} · ${title}`
        : ANNOUNCEMENT_STYLES[styleKey].prefix;
      const fullMessage = `${header}\n\n${content}`;

      let sent = 0;
      let failed = 0;
      const BROADCAST_CONCURRENCY = 4;
      for (let i = 0; i < targets.length; i += BROADCAST_CONCURRENCY) {
        const slice = targets.slice(i, i + BROADCAST_CONCURRENCY);
        const results = await Promise.allSettled(
          slice.map(scopeId => sendTelegramChunk(scopeId.slice(3), fullMessage, env.TELEGRAM_BOT_TOKEN, fetcher, { seq: 0 })),
        );
        for (const r of results) {
          if (r.status === "fulfilled") sent += 1;
          else failed += 1;
        }
      }

      const auditTarget = mode === "all" ? "all" : (targets.length === 1 ? targets[0] : `tg:multi:${targets.length}`);
      await recordAudit(db, actorKey, "broadcast", auditTarget, `Thành công ${sent}/${targets.length}`);
      return apiJson({
        ok: true,
        sent,
        failed,
        total: targets.length,
        message: targets.length === 0
          ? "Chưa có nhóm Telegram nào hoạt động trong 48 giờ qua để gửi."
          : `Đã gửi thông báo thành công tới ${sent}/${targets.length} nhóm Telegram${failed ? ` (lỗi ${failed})` : ""}.`,
      });
    }

    // --- 9. Platform-Wide Telegram Policy (Independent from Discord!) ---
    if (path === "/telegram/app/api/policy") {
      const action = String(body.action ?? "");

      if (action === "pause_telegram") {
        const canPause = owner || Boolean(managerInfo?.effective.has("emergency_pause_global"));
        if (!canPause) return apiJson({ ok: false, error: "Bạn không có quyền tạm dừng AI Telegram." }, 403);
        await db.batch([
          db.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES ('global_telegram')"),
          db.prepare("UPDATE bot_ai_settings SET ai_enabled = 0, version = version + 1 WHERE scope_id = 'global_telegram'"),
        ]);
        await recordAudit(db, actorKey, "global_ai_toggle", "global_telegram", "Tạm dừng AI Telegram");
        return apiJson({ ok: true, message: "Đã tạm dừng AI trên toàn bộ Telegram (không ảnh hưởng Discord)." });
      }

      if (action === "resume_telegram") {
        if (!owner) return apiJson({ ok: false, error: "Chỉ Chủ bot mới được bật lại AI Telegram." }, 403);
        await db.batch([
          db.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id) VALUES ('global_telegram')"),
          db.prepare("UPDATE bot_ai_settings SET ai_enabled = 1, version = version + 1 WHERE scope_id = 'global_telegram'"),
        ]);
        await recordAudit(db, actorKey, "global_ai_toggle", "global_telegram", "Bật lại AI Telegram");
        return apiJson({ ok: true, message: "Đã bật lại AI trên Telegram." });
      }

      if (action === "set_defaults") {
        if (!owner) return apiJson({ ok: false, error: "Chỉ Chủ bot mới được đổi cài đặt mặc định." }, 403);
        const updates: Array<[string, string]> = [];
        if (body.sharedContextMode === "off" || body.sharedContextMode === "reply_and_thread") {
          updates.push(["default_shared_context_mode", body.sharedContextMode]);
        }
        if (typeof body.visionEnabled === "boolean") {
          updates.push(["default_vision_enabled", body.visionEnabled ? "1" : "0"]);
        }
        if (typeof body.codeFileEnabled === "boolean") {
          updates.push(["default_code_file_enabled", body.codeFileEnabled ? "1" : "0"]);
        }
        if (!updates.length) return apiJson({ ok: false, error: "Không có thay đổi nào để lưu." }, 400);
        await db.batch(updates.map(([k, v]) => db.prepare(
          `INSERT INTO bot_global_policy(key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        ).bind(k, v, actorKey, now)));
        await recordAudit(db, actorKey, "update_global_default", "global_telegram", updates.map(([k, v]) => `${k}=${v}`).join(", "));
        return apiJson({ ok: true, message: "Đã lưu cài đặt mặc định cho các nhóm mới." });
      }

      if (action === "cleanup_stuck") {
        if (!owner) return apiJson({ ok: false, error: "Chỉ Chủ bot mới được gỡ câu hỏi bị kẹt." }, 403);
        const res = await db.batch([
          db.prepare(
            "UPDATE ai_jobs SET status = 'completed', outcome = 'owner_cleanup', lease_until = 0, finished_at = ? WHERE guild_id LIKE 'tg:%' AND status IN ('generating','delivering') AND lease_until > 0 AND lease_until < ?",
          ).bind(now, now),
          db.prepare("DELETE FROM ai_conversation_locks WHERE lease_until < ?").bind(now),
        ]);
        await recordAudit(db, actorKey, "cleanup_stuck", "global_telegram", `Đã gỡ ${res[0].meta.changes} câu hỏi`);
        return apiJson({
          ok: true,
          cleanedJobs: res[0].meta.changes,
          cleanedLocks: res[1].meta.changes,
          message: `Đã gỡ ${res[0].meta.changes} câu hỏi bị kẹt trên Telegram.`,
        });
      }

      return apiJson({ ok: false, error: "Thao tác không hợp lệ." }, 400);
    }

    // --- 10. Per-Group Knowledge Base (FAQ/RAG) ---
    if (path === "/telegram/app/api/kb/list") {
      const scopeId = String(body.scopeId ?? "").trim();
      if (!TG_GROUP_SCOPE_RE.test(scopeId)) {
        return apiJson({ ok: false, error: "ID nhóm Telegram không hợp lệ." }, 400);
      }
      if (!owner && (!managerInfo || !scopeAllowed(managerInfo.profile.allowedScopes, scopeId))) {
        return apiJson({ ok: false, error: "Bạn không có quyền xem nhóm này." }, 403);
      }
      const entries = await listKnowledgeEntries(db, scopeId);
      return apiJson({ ok: true, entries });
    }

    if (path === "/telegram/app/api/kb/upsert") {
      const scopeId = String(body.scopeId ?? "").trim();
      if (!TG_GROUP_SCOPE_RE.test(scopeId)) {
        return apiJson({ ok: false, error: "ID nhóm Telegram không hợp lệ." }, 400);
      }
      const allowed = owner || Boolean(managerInfo && managerInfo.effective.has("manage_ai_features") && scopeAllowed(managerInfo.profile.allowedScopes, scopeId));
      if (!allowed) {
        return apiJson({ ok: false, error: "Bạn chưa được cấp quyền chỉnh kho kiến thức của nhóm này." }, 403);
      }
      const res = await upsertKnowledgeEntry(db, {
        id: typeof body.id === "number" ? body.id : undefined,
        scopeId,
        platform: "telegram",
        title: body.title,
        content: body.content,
        createdBy: actorKey,
      });
      if (!res.ok) return apiJson({ ok: false, error: res.error }, 400);
      await recordAudit(db, actorKey, "kb_upsert", scopeId, `#${res.entryId}: ${res.title}`);
      return apiJson({ ok: true, entryId: res.entryId, message: `Đã lưu mục kiến thức "${res.title}".` });
    }

    if (path === "/telegram/app/api/kb/delete") {
      const scopeId = String(body.scopeId ?? "").trim();
      const entryId = Number(body.id);
      if (!TG_GROUP_SCOPE_RE.test(scopeId) || !Number.isInteger(entryId) || entryId <= 0) {
        return apiJson({ ok: false, error: "Thông tin mục kiến thức không hợp lệ." }, 400);
      }
      const allowed = owner || Boolean(managerInfo && managerInfo.effective.has("manage_ai_features") && scopeAllowed(managerInfo.profile.allowedScopes, scopeId));
      if (!allowed) {
        return apiJson({ ok: false, error: "Bạn chưa được cấp quyền xóa kiến thức của nhóm này." }, 403);
      }
      const deleted = await deleteKnowledgeEntry(db, scopeId, entryId);
      if (!deleted) return apiJson({ ok: false, error: "Không tìm thấy mục kiến thức cần xóa." }, 404);
      await recordAudit(db, actorKey, "kb_delete", scopeId, `#${entryId}`);
      return apiJson({ ok: true, message: `Đã xóa mục kiến thức #${entryId}.` });
    }

    return apiJson({ ok: false, error: "Không tìm thấy đường dẫn API." }, 404);
  } catch {
    return apiJson({ ok: false, error: "Hệ thống đang bận hoặc gặp lỗi cơ sở dữ liệu. Vui lòng thử lại sau." }, 500);
  }
}
