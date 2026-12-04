import { userTier } from "./permissions";
import { vietnamDate } from "./request-budget";
import type { Env } from "./llm-queue";

const reply = (content: string, components: unknown[] = []) => new Response(JSON.stringify({ type: 4,
  data: { content, components, flags: 64, allowed_mentions: { parse: [] } } }), { headers: { "Content-Type": "application/json" } });
interface Interaction {type:number;guild_id?:string;user?:{id?:string};member?:{user?:{id?:string}};data?:{custom_id?:string}}
/** Metadata only. Owner DM inventory is recent observed guilds, not a claim to list every joined guild. */
export async function handleDashboardInteraction(data: Interaction, env: Env): Promise<Response> {
  const isDM = !data.guild_id, actor = isDM ? data.user?.id : data.member?.user?.id;
  if (!actor || !/^\d{1,20}$/.test(actor) || (isDM ? !!data.member : !!data.user)) return reply("Không xác minh được người xem dashboard.");
  try {
    const tier = await userTier(env, env.LLM_USAGE_DB, actor);
    if (tier === "user" || (isDM && tier !== "owner")) return reply("Dashboard trong server dành cho owner/manager; tổng quan nhiều server trong DM chỉ dành cho owner.");
    const custom = data.data?.custom_id;
    const match = custom?.match(/^dashboard:(\d{1,20}):(\d{1,5})$/);
    if (custom && custom !== "dashboard:open" && (!match || match[1] !== actor)) return reply("Nút dashboard không dành cho bạn hoặc đã cũ.");
    if (!isDM && !/^\d{1,20}$/.test(data.guild_id!)) return reply("Server không hợp lệ.");
    const page = match ? Number(match[2]) : 0, offset = page * 5, cutoff = Date.now() - 48 * 60 * 60_000;
    const scopes = isDM
      ? (await env.LLM_USAGE_DB.prepare(`SELECT DISTINCT guild_id FROM ai_jobs WHERE created_at >= ? AND guild_id NOT LIKE 'dm:%'
          ORDER BY guild_id LIMIT 6 OFFSET ?`).bind(cutoff, offset).all<{guild_id:string}>()).results.map(x=>x.guild_id)
      : [data.guild_id!];
    const hasNext = scopes.length > 5, lines: string[] = [];
    for (const scope of scopes.slice(0,5)) {
      if (!/^\d{1,20}$/.test(scope)) continue;
      const stats = await env.LLM_USAGE_DB.prepare(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN status IN ('queued','generating','generated','delivering') THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN outcome IN ('answer_unavailable','guard_unavailable','memory_unavailable','delivery_exhausted') THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN outcome IN ('blocked_input','blocked_output') THEN 1 ELSE 0 END) AS blocked,
        SUM(CASE WHEN outcome = 'paused' THEN 1 ELSE 0 END) AS paused,
        CAST(AVG(CASE WHEN finished_at IS NOT NULL THEN finished_at - created_at END) AS INTEGER) AS latency
        FROM ai_jobs WHERE guild_id = ? AND created_at >= ?`).bind(scope, cutoff).first<Record<string,number|null>>();
      const quota = await env.LLM_USAGE_DB.prepare("SELECT request_count FROM daily_ai_requests WHERE guild_id = ? AND day = ?")
        .bind(scope, vietnamDate()).first<{request_count:number}>();
      lines.push(`Server ${scope} · quota hôm nay ${quota?.request_count ?? 0}/1.000\n48h: ${stats?.total ?? 0} nhận; ${stats?.pending ?? 0} chờ/xử lý; ${stats?.completed ?? 0} đóng; ${stats?.failed ?? 0} lỗi AI/guard/memory; ${stats?.blocked ?? 0} guard chặn; ${stats?.paused ?? 0} dừng. Trung bình hoàn tất: ${stats?.latency == null ? "chưa có" : `${stats.latency}ms`}.`);
    }
    const buttons = [];
    if (isDM && page > 0) buttons.push({type:2,style:2,label:"Trước",custom_id:`dashboard:${actor}:${page-1}`});
    if (isDM && hasNext && page < 99999) buttons.push({type:2,style:2,label:"Sau",custom_id:`dashboard:${actor}:${page+1}`});
    return reply(`Yuuka · Dashboard metadata${isDM ? ` · trang ${page+1} (server có job trong 48h)` : ""}\n${lines.join("\n\n") || "Chưa có server hoạt động trong khoảng này."}\nKhông hiển thị prompt/output/key. Hoàn tất gồm cả thông báo lỗi/từ chối; không phải mọi job đều trả lời AI thành công.`, buttons.length ? [{type:1,components:buttons}] : []);
  } catch { return reply("Dashboard chưa đọc được dữ liệu. Kiểm tra migration 0008–0009; không hiển thị nội dung riêng tư để chẩn đoán."); }
}
