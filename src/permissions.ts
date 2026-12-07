export type UserTier = "owner" | "manager" | "user";
export interface PermissionConfig { BOT_OWNER_IDS?: string }

export const MANAGER_CAPABILITIES = [
  "view_dashboard",
  "view_servers",
  "view_audit_logs",
  "manage_guild_ai",
  "manage_guild_memory",
  "manage_ai_features",
  "manage_quota_policy",
  "use_moderation",
  "use_automod",
  "clean_bot_messages",
  "send_announcement",
  "emergency_pause_global",
] as const;

export type ManagerCapability = (typeof MANAGER_CAPABILITIES)[number];

export const CAPABILITY_LABELS: Record<ManagerCapability, string> = {
  view_dashboard: "Xem Dashboard thống kê 48h",
  view_servers: "Xem danh sách Server/Nhóm",
  view_audit_logs: "Xem nhật ký Audit & Lỗi",
  manage_guild_ai: "Bật/tắt AI & chọn kênh server",
  manage_guild_memory: "Cấu hình Memory & Ngữ cảnh chung",
  manage_ai_features: "Bật/tắt Vision (ảnh) & Code-as-File",
  manage_quota_policy: "Chỉnh quota nhóm (trong trần 2.000)",
  use_moderation: "Dùng /moderate (cần quyền Discord riêng)",
  use_automod: "Dùng /automod (cần quyền Discord riêng)",
  clean_bot_messages: "Dọn tin nhắn của chính bot (/clean)",
  send_announcement: "Gửi thông báo vào 1 nhóm được phép",
  emergency_pause_global: "Tạm dừng AI khẩn cấp toàn bot",
};

export type ManagerPreset = "observer" | "operator" | "moderator" | "custom";

export const MANAGER_PRESETS: Record<Exclude<ManagerPreset, "custom">, readonly ManagerCapability[]> = {
  observer: ["view_dashboard", "view_servers", "view_audit_logs"],
  operator: [
    "view_dashboard",
    "view_servers",
    "view_audit_logs",
    "manage_guild_ai",
    "manage_guild_memory",
    "manage_ai_features",
    "clean_bot_messages",
  ],
  moderator: [
    "view_dashboard",
    "view_servers",
    "view_audit_logs",
    "manage_guild_ai",
    "manage_guild_memory",
    "manage_ai_features",
    "manage_quota_policy",
    "use_moderation",
    "use_automod",
    "clean_bot_messages",
    "send_announcement",
  ],
};

export const DEFAULT_CEILING_CAPABILITIES: readonly ManagerCapability[] = MANAGER_CAPABILITIES;

export interface ManagerProfile {
  userId: string;
  preset: ManagerPreset;
  capabilities: Set<ManagerCapability>;
  allowedScopes: "*" | string[];
  grantedBy: string;
  createdAt: number;
  updatedAt: number;
}

const VALID_CAP_SET = new Set<string>(MANAGER_CAPABILITIES);
const SCOPE_RE = /^(?:\d{1,20}|tg:-?\d{1,20})$/;

export function isOwner(env: PermissionConfig, userId: string): boolean {
  return (env.BOT_OWNER_IDS ?? "").split(",").map(x => x.trim()).filter(x => /^\d{1,20}$/.test(x)).includes(userId);
}

export function sanitizeCapabilities(input: unknown): ManagerCapability[] {
  if (!Array.isArray(input)) return [];
  const out: ManagerCapability[] = [];
  for (const item of input) {
    if (typeof item === "string" && VALID_CAP_SET.has(item) && !out.includes(item as ManagerCapability)) {
      out.push(item as ManagerCapability);
    }
  }
  return out;
}

export function sanitizeAllowedScopes(input: unknown): "*" | string[] {
  if (input === "*" || input === "" || input === null || input === undefined) return "*";
  const rawList = typeof input === "string"
    ? input.trim() === "*" ? "*" : input.trim().split(/[\s,]+/).filter(Boolean)
    : Array.isArray(input) ? input : [];
  if (rawList === "*") return "*";
  const unique: string[] = [];
  for (const item of rawList) {
    if (typeof item === "string" && SCOPE_RE.test(item) && !unique.includes(item)) {
      unique.push(item);
      if (unique.length >= 25) break;
    }
  }
  return unique.length ? unique : "*";
}

export function serializeAllowedScopes(scopes: "*" | string[]): string {
  return scopes === "*" ? "*" : JSON.stringify(scopes);
}

export function parseAllowedScopes(raw: string | null | undefined): "*" | string[] {
  if (!raw || raw.trim() === "*") return "*";
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return "*";
    const valid = parsed.filter((x): x is string => typeof x === "string" && SCOPE_RE.test(x)).slice(0, 25);
    return valid.length ? valid : "*";
  } catch {
    return "*";
  }
}

export function parseCapabilities(raw: string | null | undefined, fallbackPreset: ManagerPreset = "moderator"): Set<ManagerCapability> {
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return new Set(sanitizeCapabilities(parsed));
    } catch { /* fall back to preset */ }
  }
  const presetCaps = fallbackPreset === "custom" ? MANAGER_PRESETS.observer : MANAGER_PRESETS[fallbackPreset];
  return new Set(presetCaps);
}

export function inferPreset(caps: Set<ManagerCapability>): ManagerPreset {
  for (const preset of ["observer", "operator", "moderator"] as const) {
    const expected = MANAGER_PRESETS[preset];
    if (caps.size === expected.length && expected.every(c => caps.has(c))) return preset;
  }
  return "custom";
}

/** Bot roles are owner-appointed. Discord Administrator/role names never grant bot privileges. */
export async function userTier(env: PermissionConfig, db: D1Database, userId: string): Promise<UserTier> {
  if (isOwner(env, userId)) return "owner";
  const row = await db.prepare("SELECT user_id FROM bot_managers WHERE user_id = ?").bind(userId).first();
  return row ? "manager" : "user";
}

export async function getManagerProfile(db: D1Database, userId: string): Promise<ManagerProfile | null> {
  const exists = await db.prepare("SELECT user_id FROM bot_managers WHERE user_id = ?").bind(userId).first<{ user_id: string }>();
  if (!exists) return null;
  const [profileRow, metaRow] = await Promise.all([
    db.prepare(
      "SELECT preset, capabilities, allowed_scopes, updated_at FROM bot_manager_profiles WHERE user_id = ?",
    ).bind(userId).first<{
      preset?: string | null;
      capabilities?: string | null;
      allowed_scopes?: string | null;
      updated_at?: number | null;
    }>(),
    db.prepare(
      "SELECT granted_by, created_at FROM bot_managers WHERE user_id = ?",
    ).bind(userId).first<{ granted_by: string; created_at: number }>(),
  ]);
  const preset: ManagerPreset = profileRow?.preset === "observer" || profileRow?.preset === "operator" || profileRow?.preset === "moderator" || profileRow?.preset === "custom"
    ? profileRow.preset
    : "moderator";
  return {
    userId: exists.user_id,
    preset,
    capabilities: parseCapabilities(profileRow?.capabilities, preset),
    allowedScopes: parseAllowedScopes(profileRow?.allowed_scopes),
    grantedBy: metaRow?.granted_by ?? "",
    createdAt: metaRow?.created_at ?? 0,
    updatedAt: profileRow?.updated_at ?? 0,
  };
}

export async function getManagerPolicyCeiling(db: D1Database): Promise<Set<ManagerCapability>> {
  try {
    const row = await db.prepare("SELECT value FROM bot_global_policy WHERE key = 'manager_policy_ceiling'").first<{ value: string }>();
    if (!row?.value) return new Set(DEFAULT_CEILING_CAPABILITIES);
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return new Set(DEFAULT_CEILING_CAPABILITIES);
    return new Set(sanitizeCapabilities(parsed));
  } catch {
    return new Set(DEFAULT_CEILING_CAPABILITIES);
  }
}

export function scopeAllowed(allowedScopes: "*" | string[], scopeId?: string | null): boolean {
  if (allowedScopes === "*" || !scopeId) return true;
  return allowedScopes.includes(scopeId);
}

/**
 * Live capability check: Owners always pass; Managers require active DB row,
 * capability enabled on their profile AND permitted by owner's global policy ceiling,
 * and target scope within allowed_scopes.
 */
export async function hasCapability(
  env: PermissionConfig,
  db: D1Database,
  userId: string,
  capability: ManagerCapability,
  scopeId?: string | null,
): Promise<boolean> {
  if (isOwner(env, userId)) return true;
  const profile = await getManagerProfile(db, userId);
  if (!profile) return false;
  const ceiling = await getManagerPolicyCeiling(db);
  if (!ceiling.has(capability)) return false;
  if (!profile.capabilities.has(capability)) return false;
  return scopeAllowed(profile.allowedScopes, scopeId);
}

export async function effectiveManagerCapabilities(
  db: D1Database,
  userId: string,
): Promise<{ profile: ManagerProfile; effective: Set<ManagerCapability> } | null> {
  const [profile, ceiling] = await Promise.all([
    getManagerProfile(db, userId),
    getManagerPolicyCeiling(db),
  ]);
  if (!profile) return null;
  const effective = new Set<ManagerCapability>();
  for (const cap of profile.capabilities) {
    if (ceiling.has(cap)) effective.add(cap);
  }
  return { profile, effective };
}
