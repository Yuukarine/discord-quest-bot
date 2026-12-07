import { hasCapability } from "./permissions";
import { adminNotice, authorizeGuildAdministration, claimPendingAction, createPendingAction, DiscordPermission, finishPendingAction, readPendingAction, validDiscordId,
  type AdminEnv, type AdminInteraction, type GuildAuthorization, type PendingAction } from "./discord-admin";

interface Rule { id: string; name: string; creator_id: string; trigger_type: number; enabled: boolean }
type Setup = { preset: "mentions"; limit: number } | { preset: "keywords"; keywords: string[] };
const names = { mentions: "bot-ai:mentions", keywords: "bot-ai:keywords" };
const buttons = (components: unknown[]) => [{ type: 1, components }];
const button = (label: string, custom_id: string, style = 2) => ({ type: 2, label, custom_id, style });
const authFor = (i: AdminInteraction, e: AdminEnv, f: typeof fetch) => authorizeGuildAdministration(i, e, DiscordPermission.MANAGE_GUILD, f, "use_automod");
const path = (guild: string) => `/guilds/${guild}/auto-moderation/rules`;
function setup(value: unknown): Setup {
  const p = value as Record<string, unknown> | null;
  if (p?.preset === "mentions" && Number.isInteger(p.limit) && Number(p.limit) >= 1 && Number(p.limit) <= 50) return { preset: "mentions", limit: Number(p.limit) };
  if (p?.preset === "keywords" && Array.isArray(p.keywords) && p.keywords.length > 0 && p.keywords.length <= 25
    && p.keywords.every(k => typeof k === "string" && k.trim().length > 0 && !/^\*+$/.test(k.trim()) && k.length <= 60)) return { preset: "keywords", keywords: [...new Set(p.keywords as string[])] };
  throw new Error("Chọn mention limit 1–50 hoặc 1–25 từ khoá, mỗi mục tối đa 60 ký tự.");
}
async function rules(auth: GuildAuthorization): Promise<Rule[]> {
  const result = await auth.rest.request<Rule[]>("GET", path(auth.guildId));
  if (!Array.isArray(result) || result.some(r => !r || !validDiscordId(r.id) || typeof r.name !== "string" || !validDiscordId(r.creator_id) || typeof r.enabled !== "boolean" || !Number.isInteger(r.trigger_type) || r.trigger_type < 1)) throw new Error("Không xác minh được danh sách rule Discord.");
  return result;
}
function ownRule(list: Rule[], name: string, botId: string): Rule | undefined {
  const matches = list.filter(r => r.name === name);
  if (matches.length > 1 || matches.some(r => r.creator_id !== botId)) throw new Error("Tên rule bị trùng hoặc thuộc người khác; không tự ghi đè. Kiểm tra AutoMod trong Discord.");
  return matches[0];
}
function previewData(p: Setup) {
  return { name: names[p.preset], event_type: 1, trigger_type: p.preset === "mentions" ? 5 : 1,
    trigger_metadata: p.preset === "mentions" ? { mention_total_limit: p.limit, mention_raid_protection_enabled: true } : { keyword_filter: p.keywords },
    actions: [{ type: 1 }], enabled: true, exempt_roles: [], exempt_channels: [] };
}
async function preview(interaction: AdminInteraction, env: AdminEnv, fetcher: typeof fetch, payload: Setup): Promise<Response> {
  const auth = await authFor(interaction, env, fetcher);
  const existing = ownRule(await rules(auth), names[payload.preset], auth.botId);
  if (existing && existing.trigger_type !== (payload.preset === "mentions" ? 5 : 1)) throw new Error("Rule có trigger không khớp; không thay thế tự động.");
  const description = payload.preset === "mentions" ? `chặn tin vượt ${payload.limit} mention` : `chặn ${payload.keywords.length} từ khoá do bạn nhập`;
  const keywordDetail = payload.preset === "keywords" ? `\nTừ khoá (wildcard * có thể khớp rộng):\n\`\`\`json\n${JSON.stringify(payload.keywords).replace(/`/g, "\\u0060")}\n\`\`\`` : "";
  if (keywordDetail.length > 1600) throw new Error("Preview từ khoá quá dài; giảm số lượng hoặc ký tự đặc biệt.");
  const id = await createPendingAction(env, auth, "automod_setup", payload);
  return adminNotice(`Xem trước AutoMod: ${existing ? "CẬP NHẬT" : "TẠO"} ${names[payload.preset]} tại server ${auth.guildId}, ${description}. Rule bật cho toàn server, không có role/channel ngoại lệ; không gửi alert hoặc timeout. Không đụng rule khác. Xác nhận trong 2 phút mới áp dụng.${keywordDetail}`, buttons([button("Xác nhận bật rule", `automod:confirm:setup:${id}`, 4)]));
}
async function disablePreview(interaction: AdminInteraction, env: AdminEnv, fetcher: typeof fetch, ruleId: string): Promise<Response> {
  if (!validDiscordId(ruleId)) return adminNotice("Rule ID không hợp lệ.");
  const auth = await authFor(interaction, env, fetcher);
  const rule = (await rules(auth)).find(r => r.id === ruleId && r.creator_id === auth.botId && Object.values(names).includes(r.name));
  if (!rule) return adminNotice("Chỉ tắt rule của bot có tên bot-ai:mentions hoặc bot-ai:keywords; không sửa rule khác.");
  const id = await createPendingAction(env, auth, "automod_disable", { ruleId });
  return adminNotice(`Xem trước: TẮT rule ${rule.id} (${rule.name}) tại server ${auth.guildId}. Không xoá rule. Xác nhận trong 2 phút.`, buttons([button("Xác nhận tắt", `automod:confirm:disable:${id}`, 4)]));
}
export async function openAutoModKeywords(interaction: AdminInteraction, env: AdminEnv): Promise<Response> {
  // Only opening a form: guild+bot-role gate is fast; full live Discord authorization happens on submit and confirm.
  const actor = interaction.member?.user?.id;
  if (!validDiscordId(interaction.guild_id) || !validDiscordId(actor) || interaction.user || !await hasCapability(env, env.LLM_USAGE_DB, actor, "use_automod", interaction.guild_id)) return adminNotice("Form AutoMod chỉ dành cho owner hoặc người quản lí được cấp quyền AutoMod trong server.");
  return new Response(JSON.stringify({ type: 9, data: { custom_id: "automod:keywords-modal", title: "AutoMod · Chặn từ khoá",
    components: [{ type: 1, components: [{ type: 4, custom_id: "keywords", label: "Các từ khoá, phân cách bằng dấu phẩy", style: 2, min_length: 1, max_length: 1500, required: true }] }] } }), { headers: { "Content-Type": "application/json" } });
}
export async function handleAutoModInteraction(interaction: AdminInteraction & { data?: { components?: Array<{ components?: Array<{ custom_id?: string; value?: string }> }> } }, env: AdminEnv, fetcher: typeof fetch = fetch): Promise<Response> {
  let claimed: PendingAction | undefined;
  try {
    const id = interaction.data?.custom_id;
    const match = interaction.type === 3 && id?.match(/^automod:confirm:(setup|disable):([a-f0-9-]{36})$/);
    if (match) {
      const kind = match[1] === "setup" ? "automod_setup" : "automod_disable";
      const pending = await readPendingAction(env, interaction, match[2], kind);
      const auth = await authFor(interaction, env, fetcher);
      const list = await rules(auth);
      const p = JSON.parse(pending.payload);
      let targetId: string | null;
      if (kind === "automod_setup") {
        const payload = setup(p), existing = ownRule(list, names[payload.preset], auth.botId), data = previewData(payload);
        if (existing && existing.trigger_type !== data.trigger_type) throw new Error("Trigger của rule đã đổi; tạo lại preview.");
        claimed = await claimPendingAction(env, interaction, pending.id, kind);
        // trigger_type cannot be changed by the modify endpoint; strip immutable creation fields on PATCH.
        const { event_type: _event, trigger_type: _trigger, ...editable } = data;
        const result = existing ? await auth.rest.request<Rule>("PATCH", `${path(auth.guildId)}/${existing.id}`, editable)
          : await auth.rest.request<Rule>("POST", path(auth.guildId), data);
        if (!validDiscordId(result?.id) || result.creator_id !== auth.botId || result.enabled !== true || result.name !== data.name || result.trigger_type !== data.trigger_type || (existing && result.id !== existing.id)) throw new Error("Discord chưa xác nhận đúng trạng thái rule.");
        targetId = result.id;
      } else {
        if (!validDiscordId(p?.ruleId)) throw new Error("Rule ID không hợp lệ.");
        const rule = list.find(r => r.id === p.ruleId && r.creator_id === auth.botId && Object.values(names).includes(r.name));
        if (!rule) throw new Error("Rule đã thay đổi hoặc không thuộc bot; tạo lại preview.");
        claimed = await claimPendingAction(env, interaction, pending.id, kind);
        const result = await auth.rest.request<Rule>("PATCH", `${path(auth.guildId)}/${rule.id}`, { enabled: false });
        if (result?.id !== rule.id || result.enabled !== false || result.creator_id !== auth.botId || result.name !== rule.name || result.trigger_type !== rule.trigger_type) throw new Error("Discord chưa xác nhận trạng thái tắt rule.");
        targetId = rule.id;
      }
      await finishPendingAction(env, claimed, "completed", targetId);
      return adminNotice(`Discord đã xác nhận ${kind === "automod_setup" ? "bật/cập nhật" : "tắt"} AutoMod rule ${targetId}. Audit đã ghi; không gọi AI.`);
    }
    const opts = Object.fromEntries((interaction.data?.options ?? []).map(x => [x.name, x.value]));
    if (interaction.type === 5 && id === "automod:keywords-modal") {
      const text = interaction.data?.components?.flatMap(x => x.components ?? []).find(x => x.custom_id === "keywords")?.value ?? "";
      return await preview(interaction, env, fetcher, setup({ preset: "keywords", keywords: text.split(",").map(x => x.trim()).filter(Boolean) }));
    }
    if ((interaction.type === 3 && id === "automod:prepare:mentions") || (interaction.type === 2 && opts.action === "setup")) {
      return await preview(interaction, env, fetcher, setup(opts.preset === "keywords"
        ? { preset: "keywords", keywords: typeof opts.keywords === "string" ? opts.keywords.split(",").map(x => x.trim()).filter(Boolean) : [] }
        : { preset: "mentions", limit: opts.limit ?? 5 }));
    }
    if (interaction.type === 3 && id?.startsWith("automod:disable:")) return await disablePreview(interaction, env, fetcher, id.slice("automod:disable:".length));
    if (interaction.type === 2 && opts.action === "disable") return await disablePreview(interaction, env, fetcher, String(opts.rule ?? ""));
    if (!((interaction.type === 2 && interaction.data?.name === "automod" && (!opts.action || opts.action === "status")) || (interaction.type === 3 && id === "automod:refresh"))) return adminNotice("Thao tác AutoMod không hợp lệ.");
    const auth = await authFor(interaction, env, fetcher), list = await rules(auth);
    const owned = list.filter(r => r.creator_id === auth.botId && Object.values(names).includes(r.name)).slice(0, 2);
    const lines = list.slice(0, 15).map(r => `${r.id} · ${Object.values(names).includes(r.name) ? r.name : "rule khác (chỉ đọc)"} · ${r.enabled ? "bật" : "tắt"}`);
    const components = buttons([button("Làm mới", "automod:refresh"), button("Chặn mention >5", "automod:prepare:mentions", 1), button("Chặn từ khoá", "automod:keywords", 1)]);
    if (owned.length) components.push({ type: 1, components: owned.map(r => button(`Tắt ${r.name}`, `automod:disable:${r.id}`, 4)) });
    return adminNotice(`AutoMod · server ${auth.guildId}\n${lines.join("\n") || "Chưa có rule."}\nHiển thị tối đa 15 rule. Chỉ thay đổi hai rule do chính bot tạo, luôn cần xác nhận.`, components);
  } catch {
    if (claimed) { try { await finishPendingAction(env, claimed, "failed", null); } catch { /* Never release an ambiguous mutation for replay. */ } }
    return adminNotice(claimed ? "AutoMod chưa xác nhận hoàn tất; Discord có thể đã áp dụng. Xác nhận đã dùng, không tự thử lại. Kiểm tra /automod trước khi tạo yêu cầu mới."
      : "Không đủ quyền, xác nhận không hợp lệ hoặc Discord/database không khả dụng. Kiểm tra quyền bot-role và Manage Server của cả bạn/bot; chưa gửi thay đổi AutoMod.");
  }
}
