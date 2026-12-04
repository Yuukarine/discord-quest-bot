import { isOwner } from "./permissions";
import type { Env } from "./llm-queue";

type PanelEnv = Pick<Env, "BOT_OWNER_IDS" | "LLM_USAGE_DB" | "LLM_MODEL" | "SAFETY_MODEL">;
const CONFIRMATION_TTL_MS = 120_000;
const pendingNonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
const mentions = { parse: [] as string[] };
const button = (label: string, custom_id: string, style = 2) => ({ type: 2, label, custom_id, style });
const row = (...components: ReturnType<typeof button>[]) => ({ type: 1, components });
const response = (data: unknown, type = 4) => new Response(JSON.stringify({ type, data }), { headers: { "Content-Type": "application/json" } });
const notice = (content: string) => response({ content, flags: 64, allowed_mentions: mentions });

export async function panelView(env: PanelEnv) {
  const managers = await env.LLM_USAGE_DB.prepare("SELECT user_id FROM bot_managers ORDER BY created_at DESC, user_id LIMIT 25").all<{ user_id: string }>();
  return {
    allowed_mentions: mentions,
    embeds: [{ title: "Bot Control Panel · Chủ bot", color: 0x8b5cf6,
      description: "Chỉ chủ bot được dùng panel này trong DM. Thay đổi quyền cần xác nhận và được ghi audit.",
      fields: [
        { name: "Người quản lí (tối đa 25 gần nhất)", value: managers.results.filter(x => /^\d{1,20}$/.test(x.user_id)).map(x => `• ${x.user_id}`).join("\n") || "Chưa cấp quyền cho ai." },
        { name: "Quota", value: "1.000 request AI/ngày/server · reset 00:00 Việt Nam. Chủ bot/người quản lí không bị tính lượt." },
        { name: "DM & bảo mật", value: "DM: chủ bot và người quản lí. User thường bị từ chối. Không hiển thị API key. Safety luôn kiểm tra hai chiều." },
        { name: "AI & module", value: `Chat: ${env.LLM_MODEL ? "đã chọn model" : "chưa chọn model"}; Guard: ${env.SAFETY_MODEL ? "đã chọn model" : "chưa chọn model"}; Delta Force: chờ API.` },
      ] }],
    components: [row(button("Làm mới / Danh sách", "panel:refresh", 1), button("Cấp quản lí", "panel:grant", 3), button("Thu hồi quyền", "panel:revoke", 4)),
      row(button("Điều khiển AI", "ai-control:open", 2), button("Dashboard server", "dashboard:open", 2))],
  };
}
interface PanelInteraction {
  type: number; guild_id?: string;
  user?: { id?: string }; member?: { user?: { id?: string } };
  data?: { name?: string; custom_id?: string; components?: Array<{ components?: Array<{ custom_id?: string; value?: string }> }> };
}
export async function handlePanelInteraction(interaction: PanelInteraction, env: PanelEnv): Promise<Response> {
  const actor = interaction.user?.id ?? "";
  const isDM = interaction.guild_id === undefined || interaction.guild_id === null;
  if (!isDM || interaction.member || !isOwner(env, actor)) return notice("Control panel chỉ dành cho chủ bot, trong DM. Người quản lí không được cấp/thu hồi quyền.");
  const id = interaction.data?.custom_id;
  try {
    if ((interaction.type === 2 && interaction.data?.name === "panel") || (interaction.type === 3 && id === "panel:refresh")) {
      return response({ ...await panelView(env), flags: 64 });
    }
    if (interaction.type === 3 && (id === "panel:grant" || id === "panel:revoke")) {
      return response({ custom_id: `${id}-modal`, title: id === "panel:grant" ? "Cấp quyền người quản lí" : "Thu hồi quyền người quản lí",
        components: [{ type: 1, components: [{ type: 4, custom_id: "target", label: "Discord user ID (không phải tên role)", style: 1,
          placeholder: "Bật Developer Mode → Copy User ID", required: true, min_length: 1, max_length: 20 }] }] }, 9);
    }
    if (interaction.type === 5 && (id === "panel:grant-modal" || id === "panel:revoke-modal")) {
      const target = interaction.data?.components?.flatMap(x => x.components ?? []).find(x => x.custom_id === "target")?.value?.trim();
      if (!target || !/^\d{1,20}$/.test(target) || isOwner(env, target)) return notice("ID không hợp lệ hoặc là chủ bot. Không thể thay quyền chủ bot từ panel.");
      const action = id === "panel:grant-modal" ? "grant" : "revoke";
      const nonce = pendingNonce(), now = Date.now();
      await env.LLM_USAGE_DB.batch([
        env.LLM_USAGE_DB.prepare("DELETE FROM bot_panel_confirmations WHERE expires_at <= ?").bind(now),
        env.LLM_USAGE_DB.prepare("INSERT INTO bot_panel_confirmations(nonce, actor_id, action, target_id, expires_at) VALUES (?, ?, ?, ?, ?)")
          .bind(nonce, actor, action, target, now + CONFIRMATION_TTL_MS),
      ]);
      return response({ content: `Xác nhận ${action === "grant" ? "CẤP" : "THU HỒI"} quyền quản lí bot cho user ID ${target}? Quyền này có phạm vi toàn bot, cho phép DM và miễn quota, nhưng không cấp quyền quản trị server.`, flags: 64, allowed_mentions: mentions,
        components: [row(button("Xác nhận", `panel:confirm:${nonce}`, action === "grant" ? 3 : 4), button("Huỷ", `panel:cancel:${nonce}`))] });
    }
    if (interaction.type === 3 && id?.startsWith("panel:cancel:")) {
      const match = id.match(/^panel:cancel:([0-9a-f]{32})$/);
      if (!match) return notice("Thao tác huỷ không hợp lệ.");
      await env.LLM_USAGE_DB.prepare("UPDATE bot_panel_confirmations SET consumed_at = ? WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL")
        .bind(Date.now(), match[1], actor).run();
      return response({ ...await panelView(env), content: "Đã đóng xác nhận. Mở lại thao tác nếu cần.", flags: 64 });
    }
    if (interaction.type === 3 && id?.startsWith("panel:confirm:")) {
      const match = id.match(/^panel:confirm:([0-9a-f]{32})$/);
      if (!match) return notice("Thao tác không hợp lệ hoặc đã cũ. Mở lại /panel.");
      const nonce = match[1], now = Date.now();
      const pending = await env.LLM_USAGE_DB.prepare("SELECT action, target_id FROM bot_panel_confirmations WHERE nonce = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?")
        .bind(nonce, actor, now).first<{ action: "grant" | "revoke"; target_id: string }>();
      if (!pending || isOwner(env, pending.target_id)) return notice("Xác nhận đã hết hạn, đã dùng hoặc không dành cho bạn. Mở lại /panel.");
      // D1 batch is atomic. Every mutation rechecks the same unconsumed, owner-bound record;
      // the final claim makes retries/replays no-ops without partially granting a role.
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
    return notice("Thao tác panel không hợp lệ hoặc đã cũ. Mở lại /panel.");
  } catch { return notice("Panel gặp lỗi database/hiển thị. Chưa xác định được trạng thái thao tác; mở lại /panel để kiểm tra trước khi thử lại. Nhờ chủ bot kiểm tra migration 0005/0007."); }
}
