import { getManagerProfile, hasCapability, isOwner, scopeAllowed } from "./permissions";
import { DAILY_REQUEST_LIMIT, vietnamDate } from "./request-budget";
import { V2_ACCENT, v2ActionRow, v2Button, v2Container, v2InteractionResponse, v2Separator, v2Text } from "./discord-v2";
import type { Env } from "./llm-queue";

const id = (x: unknown): x is string => typeof x === "string" && /^\d{1,20}$/.test(x);
const mentions = { parse: [] as string[] };
const reply = (content: string, components: Array<Record<string, unknown>> = []) => new Response(JSON.stringify({
  type: 4, data: { content, flags: 64, allowed_mentions: mentions, components },
}), { headers: { "Content-Type": "application/json" } });

export async function handleDashboardInteraction(data: { type: number; guild_id?: string; user?: { id?: string }; member?: { user?: { id?: string } }; data?: { custom_id?: string } }, env: Env): Promise<Response> {
  const isDM = !data.guild_id, actor = isDM ? data.user?.id : data.member?.user?.id;
  if ((isDM && data.member) || (!isDM && data.user) || !id(actor)) return reply("Không xác minh được người yêu cầu dashboard.");
  if (!isDM && !id(data.guild_id)) return reply("Server không hợp lệ.");
  const owner = isOwner(env, actor);
  if (isDM && !owner) return reply("Dashboard chỉ dành cho owner (DM/server) và người quản lí do owner cấp quyền trong server.");
  if (!isDM && !owner && !await hasCapability(env, env.LLM_USAGE_DB, actor, "view_dashboard", data.guild_id)) {
    return reply("Dashboard chỉ dành cho owner (DM/server) và người quản lí được chủ bot cấp quyền xem dashboard tại server này.");
  }
  let page = 0;
  let useV2 = false;
  if (data.type === 3) {
    const m = data.data?.custom_id?.match(/^dashboard:(?:open|(v2:)?(\d{1,20}):(\d{1,5}))$/);
    if (!m || (m[2] && m[2] !== actor)) return reply("Nút dashboard không hợp lệ hoặc không dành cho bạn.");
    useV2 = Boolean(m[1]);
    page = m[3] ? Number(m[3]) : 0;
  }
  const cutoff = Date.now() - 48 * 60 * 60_000;
  try {
    const profile = owner ? null : await getManagerProfile(env.LLM_USAGE_DB, actor);
    const scopes = isDM ? (await env.LLM_USAGE_DB.prepare(`SELECT DISTINCT guild_id FROM ai_jobs
      WHERE created_at >= ? AND guild_id NOT LIKE 'dm:%' AND guild_id NOT LIKE 'tg:%' ORDER BY guild_id LIMIT 6 OFFSET ?`)
      .bind(cutoff, page * 5).all<{ guild_id: string }>()).results.map(x => x.guild_id) : [data.guild_id!];
    const hasNext = isDM && scopes.length > 5;
    const validScopes = scopes.slice(0, 5)
      .filter(s => /^\d{1,20}$/.test(s))
      .filter(s => owner || !profile || scopeAllowed(profile.allowedScopes, s));
    const lines: string[] = [];
    if (validScopes.length) {
      const placeholders = validScopes.map(() => "?").join(", ");
      const today = vietnamDate();
      const [statsRes, quotaRes, settingsRes] = await env.LLM_USAGE_DB.batch([
        env.LLM_USAGE_DB.prepare(`SELECT guild_id, COUNT(*) AS total,
          SUM(CASE WHEN status IN ('queued','generating','generated','delivering') THEN 1 ELSE 0 END) AS pending,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
          SUM(CASE WHEN outcome IN ('answer_unavailable','guard_unavailable','memory_unavailable','delivery_exhausted') THEN 1 ELSE 0 END) AS failed,
          SUM(CASE WHEN outcome IN ('blocked_input','blocked_output') THEN 1 ELSE 0 END) AS blocked,
          SUM(CASE WHEN outcome = 'paused' THEN 1 ELSE 0 END) AS paused,
          CAST(AVG(CASE WHEN finished_at IS NOT NULL THEN finished_at - created_at END) AS INTEGER) AS latency
          FROM ai_jobs WHERE guild_id IN (${placeholders}) AND created_at >= ? GROUP BY guild_id`)
          .bind(...validScopes, cutoff),
        env.LLM_USAGE_DB.prepare(`SELECT guild_id, request_count FROM daily_ai_requests WHERE guild_id IN (${placeholders}) AND day = ?`)
          .bind(...validScopes, today),
        env.LLM_USAGE_DB.prepare(`SELECT scope_id, daily_quota_override FROM bot_ai_settings WHERE scope_id IN (${placeholders})`)
          .bind(...validScopes),
      ]);
      const statsByScope = new Map((statsRes.results as Array<Record<string, number | string | null>>).map(r => [String(r.guild_id), r]));
      const quotaByScope = new Map((quotaRes.results as Array<{ guild_id: string; request_count: number }>).map(r => [r.guild_id, r.request_count]));
      const limitByScope = new Map((settingsRes.results as Array<{ scope_id: string; daily_quota_override?: number | null }>)
        .map(r => [r.scope_id, typeof r.daily_quota_override === "number" ? r.daily_quota_override : DAILY_REQUEST_LIMIT]));
      for (const scope of validScopes) {
        const stats = statsByScope.get(scope);
        const used = quotaByScope.get(scope) ?? 0;
        const limitLabel = (limitByScope.get(scope) ?? DAILY_REQUEST_LIMIT).toLocaleString("vi-VN");
        lines.push(`Server ${scope} · quota hôm nay ${used}/${limitLabel}\n48h: ${stats?.total ?? 0} nhận; ${stats?.pending ?? 0} chờ/xử lý; ${stats?.completed ?? 0} đóng; ${stats?.failed ?? 0} lỗi AI/memory (gồm guard cũ); ${stats?.blocked ?? 0} từ chối/chặn; ${stats?.paused ?? 0} dừng. Trung bình hoàn tất: ${stats?.latency == null ? "chưa có" : `${stats.latency}ms`}.`);
      }
    }
    if (useV2) {
      const inner: Array<Record<string, unknown>> = [
        v2Text(`## 📊 Yuuka · Dashboard Discord${isDM ? ` (Trang ${page + 1})` : ""}\n*Thống kê hoạt động 48 giờ — không hiển thị nội dung chat hay khóa bí mật.*`),
        v2Separator(true, 1),
      ];
      if (!lines.length) {
        inner.push(v2Text("Chưa có server Discord nào hoạt động trong 48 giờ qua."));
      } else {
        for (let i = 0; i < lines.length; i += 1) {
          if (i > 0) inner.push(v2Separator(false, 1));
          inner.push(v2Text(lines[i]));
        }
      }
      const nav: Array<Record<string, unknown>> = [];
      if (isDM && page > 0) nav.push(v2Button("⬅️ Trang trước", `dashboard:v2:${actor}:${page - 1}`, 2));
      if (isDM && hasNext && page < 99999) nav.push(v2Button("Trang sau ➡️", `dashboard:v2:${actor}:${page + 1}`, 2));
      nav.push(v2Button("📄 Dạng gọn", `dashboard:${actor}:${page}`, 2));
      inner.push(v2Separator(true, 1), v2ActionRow(...nav));
      return v2InteractionResponse([v2Container(inner, V2_ACCENT.indigo)], { type: 7 });
    }
    const buttons = [];
    if (isDM && page > 0) buttons.push({ type: 2, style: 2, label: "Trước", custom_id: `dashboard:${actor}:${page - 1}` });
    if (isDM && hasNext && page < 99999) buttons.push({ type: 2, style: 2, label: "Sau", custom_id: `dashboard:${actor}:${page + 1}` });
    return reply(`Yuuka · Dashboard metadata${isDM ? ` · trang ${page + 1} (server có job trong 48h)` : ""}\n${lines.join("\n\n") || "Chưa có server hoạt động trong khoảng này."}\nKhông hiển thị prompt/output/key. Hoàn tất gồm cả thông báo lỗi/từ chối; không phải mọi job đều trả lời AI thành công.`, buttons.length ? [{ type: 1, components: buttons }] : []);
  } catch { return reply("Dashboard chưa đọc được dữ liệu. Kiểm tra migration 0008–0011; không hiển thị nội dung riêng tư để chẩn đoán."); }
}
