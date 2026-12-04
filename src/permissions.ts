export type UserTier = "owner" | "manager" | "user";
export interface PermissionConfig { BOT_OWNER_IDS?: string }
export function isOwner(env: PermissionConfig, userId: string): boolean {
  return (env.BOT_OWNER_IDS ?? "").split(",").map(x => x.trim()).filter(x => /^\d{1,20}$/.test(x)).includes(userId);
}
/** Bot roles are owner-appointed. Discord Administrator/role names never grant bot privileges. */
export async function userTier(env: PermissionConfig, db: D1Database, userId: string): Promise<UserTier> {
  if (isOwner(env, userId)) return "owner";
  const row = await db.prepare("SELECT user_id FROM bot_managers WHERE user_id = ?").bind(userId).first();
  return row ? "manager" : "user";
}
