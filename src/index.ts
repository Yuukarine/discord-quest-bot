import { Conversations, handleConversationInteraction } from "./conversations";
import { getExtendedAIPolicy, handleSettingsInteraction } from "./bot-settings";
import { handleDashboardInteraction } from "./dashboard";
import { hashGatewayMessageId, validGatewaySecret, verifyGatewayRequest, GATEWAY_SIGNATURE_HEADER, GATEWAY_TIMESTAMP_HEADER } from "./gateway-auth";
import { addMessageReaction, createChannelMessage, editWebhookPayload, sendChannelPayload } from "./discord-rest";
import { handleLLMQueueMessage, type Env, type LLMQueueMessage } from "./llm-queue";
import { RequestBudget } from "./request-budget";
import { APIProvider } from "./api-provider";
import { adminPanelView, handlePanelInteraction, panelView } from "./control-panel";
import { userTier, type UserTier } from "./permissions";
import { handleModerationInteraction } from "./discord-admin";
import { handleAutoModInteraction, openAutoModKeywords } from "./automod";
import { handleTelegramSetup, handleTelegramWebhook } from "./telegram";
import { handleTelegramWebAppApi } from "./telegram-webapp-api";
import { renderTelegramWebAppResponse } from "./telegram-webapp-ui";
import { inferImageMimeFromFilename, normalizeImageMime, sanitizeDiscordImageRefs } from "./vision";
import { sanitizeDiscordAudioRef } from "./voice";
import { sanitizeDiscordFileRefs, type FileAttachmentRef } from "./file-attachments";
import { deleteKnowledgeEntry, listKnowledgeEntries, upsertKnowledgeEntry } from "./knowledge-base";
import { V2_ACCENT, v2Container, v2InteractionResponse, v2Separator, v2Text } from "./discord-v2";
import { hasCapability } from "./permissions";
import { checkAndEnforceAntiSpam } from "./antispam";
import { handleNLConfirmationInteraction, type NLTargetRef } from "./nl-moderation";

export type { Env } from "./llm-queue";
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
} as const;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", ...SECURITY_HEADERS },
});
const reply = (content: string) => json({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
const snowflake = (x: unknown): x is string => typeof x === "string" && /^\d{1,20}$/.test(x);
const limitedMessage = (limit: number) =>
  `Server đã đạt giới hạn ${limit.toLocaleString("vi-VN")} request AI hôm nay. Giới hạn đặt lại lúc 00:00 giờ Việt Nam; chủ bot và người quản lí được miễn quota.`;

function sanitizeDiscordTargets(raw: unknown): NLTargetRef[] {
  if (!Array.isArray(raw)) return [];
  const out: NLTargetRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= 10 || !item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (!snowflake(obj.id) || seen.has(obj.id)) continue;
    seen.add(obj.id);
    const source = obj.source === "reply" ? "reply" : "mention";
    const clean = (v: unknown) => typeof v === "string" ? v.replace(/[\r\n\t\[\]<>@#`]/g, " ").replace(/\s+/g, " ").trim().slice(0, 32) : "";
    const username = clean(obj.username);
    const displayName = clean(obj.displayName);
    out.push({
      id: obj.id,
      ...(username ? { username } : {}),
      ...(displayName ? { displayName } : {}),
      source,
    });
  }
  return out;
}

export function configurationReady(env: Env): boolean {
  if (env.GATEWAY_SHARED_SECRET !== undefined && !validGatewaySecret(env.GATEWAY_SHARED_SECRET)) return false;
  try { new APIProvider(env); return Boolean(env.LLM_USAGE_DB && env.LLM_QUEUE); }
  catch { return false; }
}

export async function verifyDiscordRequest(request: Request, publicKey: string, body: string): Promise<boolean> {
  const signature = request.headers.get("x-signature-ed25519") ?? "";
  const timestamp = request.headers.get("x-signature-timestamp") ?? "";
  if (!/^[0-9a-f]{128}$/i.test(signature) || !/^[0-9a-f]{64}$/i.test(publicKey)
    || !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const bytes = (s: string) => Uint8Array.from(s.match(/../g)!, x => parseInt(x, 16));
  try {
    const key = await crypto.subtle.importKey("raw", bytes(publicKey), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, bytes(signature), new TextEncoder().encode(timestamp + body));
  } catch { return false; }
}

async function boundedBody(request: Request, maxBytes = 32_768): Promise<string> {
  const reader = request.body?.getReader(); if (!reader) return "";
  const decoder = new TextDecoder(); let result = "", size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new Error("too large"); }
      result += decoder.decode(value, { stream: true });
    }
  } finally { reader.releaseLock(); }
  return result + decoder.decode();
}

export function createHandler(dependencies: { verify?: typeof verifyDiscordRequest; fetch?: typeof fetch } = {}) {
  return async (request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/health") return json({ status: "ok" });
    if (request.method === "GET" && path === "/telegram/app") return renderTelegramWebAppResponse();
    if (path.startsWith("/telegram/app/api/")) {
      return handleTelegramWebAppApi(request, env, dependencies.fetch ?? fetch);
    }
    if (request.method === "GET" && path === "/ready") {
      if (!configurationReady(env)) return json({ status: "not_ready" }, 503);
      try {
        await env.LLM_USAGE_DB.batch([
          env.LLM_USAGE_DB.prepare("SELECT request_key, conversation_epoch, outcome, finished_at, sent_chunks, stream_state FROM ai_jobs LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT request_key, seq, safety_checked, status FROM ai_job_chunks LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT user_id FROM bot_managers LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT user_id, preset, capabilities, allowed_scopes FROM bot_manager_profiles LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT actor_id FROM bot_admin_audit LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT request_count FROM daily_ai_requests LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT id FROM bot_admin_actions LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT id FROM bot_guild_audit LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT nonce FROM bot_panel_confirmations LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT scope_id, shared_context_mode, vision_enabled, code_file_enabled, nl_moderation_enabled, antispam_enabled, daily_quota_override, blocked FROM bot_ai_settings LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT nonce, shared_context_mode, vision_enabled, code_file_enabled, nl_moderation_enabled, antispam_enabled FROM bot_settings_drafts LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT actor_id FROM bot_settings_audit LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT session_key FROM ai_conversations LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT session_key, speaker_id, speaker_label FROM ai_conversation_turns LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT session_key FROM ai_conversation_locks LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT nonce FROM ai_conversation_buttons LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT topic_id FROM ai_message_topics LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT key FROM bot_global_policy LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT nonce FROM bot_panel_actions LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT id FROM bot_panel_audit LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT entity_id FROM bot_directory_labels LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT id FROM bot_knowledge_base LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT nonce FROM bot_nl_mod_confirmations LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT id FROM bot_moderation_audit LIMIT 1"),
          env.LLM_USAGE_DB.prepare("SELECT scope_id FROM bot_antispam_counters LIMIT 1"),
        ]);
        return json({ status: "ready" });
      } catch { return json({ status: "not_ready" }, 503); }
    }
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    if (path === "/telegram/webhook") {
      let tgBody: string;
      try { tgBody = await boundedBody(request, 65_536); } catch { return new Response("Payload Too Large", { status: 413 }); }
      const boundedRequest = new Request(request.url, {
        method: "POST",
        headers: request.headers,
        body: tgBody,
      });
      return handleTelegramWebhook(boundedRequest, env, dependencies.fetch ?? fetch, configurationReady(env));
    }
    if (path === "/telegram/setup") {
      let setupBody: string;
      try { setupBody = await boundedBody(request, 2_048); } catch { return new Response("Payload Too Large", { status: 413 }); }
      const ok = await verifyGatewayRequest(
        env.GATEWAY_SHARED_SECRET,
        request.headers.get(GATEWAY_TIMESTAMP_HEADER),
        request.headers.get(GATEWAY_SIGNATURE_HEADER),
        setupBody,
      );
      if (!ok) return new Response("Unauthorized", { status: 401 });
      return handleTelegramSetup(request.url, env, dependencies.fetch ?? fetch);
    }
    if (path === "/gateway/bootstrap") {
      let bootBody: string;
      try { bootBody = await boundedBody(request, 2_048); } catch { return new Response("Payload Too Large", { status: 413 }); }
      const ok = await verifyGatewayRequest(
        env.GATEWAY_SHARED_SECRET,
        request.headers.get(GATEWAY_TIMESTAMP_HEADER),
        request.headers.get(GATEWAY_SIGNATURE_HEADER),
        bootBody,
      );
      if (!ok) return new Response("Unauthorized", { status: 401 });
      if (!env.DISCORD_BOT_TOKEN) return new Response("Not ready", { status: 503 });
      try {
        const res = await (dependencies.fetch ?? fetch)("https://discord.com/api/v10/gateway/bot", {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return new Response("Upstream unavailable", { status: res.status === 429 ? 429 : 502 });
        }
        const info = await res.json() as {
          url?: unknown;
          shards?: unknown;
          session_start_limit?: {
            total?: unknown;
            remaining?: unknown;
            reset_after?: unknown;
            max_concurrency?: unknown;
          };
        };
        if (typeof info?.url !== "string" || !/^wss:\/\/[a-z0-9.-]+(?:\/[^\s]*)?$/i.test(info.url)) {
          return new Response("Invalid upstream gateway metadata", { status: 502 });
        }
        const limit = info.session_start_limit;
        return json({
          url: info.url,
          shards: typeof info.shards === "number" && Number.isInteger(info.shards) && info.shards >= 1 ? info.shards : 1,
          session_start_limit: {
            total: typeof limit?.total === "number" ? limit.total : 1000,
            remaining: typeof limit?.remaining === "number" ? limit.remaining : 1000,
            reset_after: typeof limit?.reset_after === "number" ? limit.reset_after : 0,
            max_concurrency: typeof limit?.max_concurrency === "number" && limit.max_concurrency >= 1 ? limit.max_concurrency : 1,
          },
        });
      } catch {
        return new Response("Upstream unavailable", { status: 502 });
      }
    }
    if (path === "/gateway/antispam") {
      let spamBody: string;
      try { spamBody = await boundedBody(request, 8_192); } catch { return new Response("Payload Too Large", { status: 413 }); }
      const ok = await verifyGatewayRequest(
        env.GATEWAY_SHARED_SECRET,
        request.headers.get(GATEWAY_TIMESTAMP_HEADER),
        request.headers.get(GATEWAY_SIGNATURE_HEADER),
        spamBody,
      );
      if (!ok) return new Response("Unauthorized", { status: 401 });
      let spamData: Record<string, unknown>;
      try {
        const parsed = JSON.parse(spamBody);
        if (!parsed || typeof parsed !== "object") throw new Error();
        spamData = parsed as Record<string, unknown>;
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      const gId = spamData.guildId;
      const cId = spamData.channelId;
      const mId = spamData.messageId;
      const uId = spamData.userId;
      const txt = typeof spamData.text === "string" ? spamData.text : "";
      if (!snowflake(gId) || !snowflake(cId) || !snowflake(mId) || !snowflake(uId) || !txt.trim()) {
        return new Response("Invalid request", { status: 400 });
      }
      try {
        const t = await userTier(env, env.LLM_USAGE_DB, uId);
        const result = await checkAndEnforceAntiSpam(env, env.LLM_USAGE_DB, {
          platform: "discord",
          scopeId: gId,
          chatId: cId,
          messageId: mId,
          userId: uId,
          userTier: t,
          text: txt,
        }, dependencies.fetch ?? fetch);
        return json({ ok: true, ...result });
      } catch {
        return json({ ok: false }, 503);
      }
    }
    if (path !== "/" && path !== "/gateway/messages") return new Response("Not Found", { status: 404 });
    let body: string;
    try { body = await boundedBody(request); } catch { return new Response("Payload Too Large", { status: 413 }); }
    const gateway = path === "/gateway/messages";
    const authenticated = gateway
      ? await verifyGatewayRequest(env.GATEWAY_SHARED_SECRET, request.headers.get(GATEWAY_TIMESTAMP_HEADER), request.headers.get(GATEWAY_SIGNATURE_HEADER), body)
      : await (dependencies.verify ?? verifyDiscordRequest)(request, env.DISCORD_PUBLIC_KEY ?? "", body);
    if (!authenticated) return new Response("Unauthorized", { status: 401 });
    let data;
    try { data = JSON.parse(body); if (!data || typeof data !== "object") throw new Error(); }
    catch { return new Response("Invalid JSON", { status: 400 }); }
    if (!gateway && data.type === 1) return json({ type: 1 });
    const fetcher = dependencies.fetch ?? fetch;
    if (!gateway) {
      const command = data.type === 2 ? data.data?.name : undefined;
      const component = typeof data.data?.custom_id === "string" ? data.data.custom_id : "";
      const nlModMatch = data.type === 3 ? component.match(/^nlmod:(confirm|cancel):([0-9a-f]{32})$/) : null;
      if (nlModMatch) {
        if (!snowflake(data.guild_id) || !snowflake(data.member?.user?.id) || data.user) {
          return reply("Xác nhận quản trị AI chỉ dùng trong server Discord.");
        }
        if (!snowflake(data.application_id) || typeof data.token !== "string" || !data.token || data.token.length > 512) {
          return new Response("Invalid interaction target", { status: 400 });
        }
        const [, decision, nonce] = nlModMatch;
        const actorId = String(data.member.user.id);
        const guildId = String(data.guild_id);
        const channelId = snowflake(data.channel_id) ? String(data.channel_id) : guildId;
        _ctx.waitUntil((async () => {
          try {
            const actorTier = await userTier(env, env.LLM_USAGE_DB, actorId);
            const res = await handleNLConfirmationInteraction(env, env.LLM_USAGE_DB, {
              platform: "discord",
              scopeId: guildId,
              channelId,
              actorId,
              actorTier,
              action: decision as "confirm" | "cancel",
              nonce,
            }, fetcher);
            await editWebhookPayload(data.application_id, data.token, {
              content: res.text,
              allowed_mentions: { parse: [] },
            }, fetcher);
          } catch {
            console.error(JSON.stringify({ component: "nl-moderation", category: "discord_confirm_failed" }));
          }
        })());
        return json({ type: 5, data: { flags: 64 } });
      }
      const admin = command === "moderate" || command === "automod" || ([3, 5].includes(data.type) && /^(?:moderate|automod):/.test(component));
      if (admin) {
        if (!snowflake(data.guild_id) || !snowflake(data.member?.user?.id) || data.user) return reply("Thao tác quản trị server chỉ dùng trong server, không dùng qua DM.");
        if (data.type === 3 && component === "automod:keywords") {
          try { return await openAutoModKeywords(data, env); } catch { return reply("Chưa xác minh được quyền mở form AutoMod."); }
        }
        if (!snowflake(data.application_id) || typeof data.token !== "string" || !data.token || data.token.length > 512) return new Response("Invalid interaction target", { status: 400 });
        // ACK first: fresh Discord permission/hierarchy reads must never race the 3s interaction deadline.
        _ctx.waitUntil((async () => {
          try {
            const response = command === "moderate" || component.startsWith("moderate:")
              ? await handleModerationInteraction(data, env, fetcher)
              : await handleAutoModInteraction(data, env, fetcher);
            const result = await response.json() as { data: Record<string, unknown> };
            await editWebhookPayload(data.application_id, data.token, result.data, fetcher);
          } catch {
            // Delivery errors never re-execute admin mutations; user checks current Discord state.
            console.error(JSON.stringify({ component: "discord-admin", category: "response_delivery_unavailable" }));
          }
        })());
        return json({ type: 5, data: { flags: 64 } });
      }
    }
    const customId = typeof data.data?.custom_id === "string" ? data.data.custom_id : "";
    const settingsInteraction = !gateway && ((data.type === 2 && ["settings", "ai-control"].includes(data.data?.name))
      || ([3, 5].includes(data.type) && /^(settings|ai-control):/.test(customId)));
    if (settingsInteraction) return handleSettingsInteraction(data, env);
    const dashboardInteraction = !gateway && ((data.type === 2 && data.data?.name === "dashboard")
      || (data.type === 3 && customId.startsWith("dashboard:")));
    if (dashboardInteraction) return handleDashboardInteraction(data, env);
    const conversationInteraction = !gateway && [3, 5].includes(data.type) && customId.startsWith("chat:");
    if (!gateway && [3, 5].includes(data.type) && !conversationInteraction) return handlePanelInteraction(data, env, fetcher);
    if (!gateway && data.type !== 2 && !conversationInteraction) return json({ error: "Unsupported interaction" }, 400);
    const guildId = gateway ? data.guildId : data.guild_id;
    const isUserInstalledContext = !gateway && data.context === 2;
    const isDM = guildId === undefined || guildId === null;
    if (!isDM && !snowflake(guildId)) return new Response("Invalid guild", { status: 400 });
    const name = gateway || conversationInteraction ? "ask" : data.data?.name;
    if (!gateway && !isUserInstalledContext && ((isDM && data.member) || (!isDM && data.user))) return new Response("Invalid interaction context", { status: 400 });
    const userId = gateway ? data.userId : (isDM || isUserInstalledContext) ? (data.user?.id ?? data.member?.user?.id) : data.member?.user?.id;
    if (!snowflake(userId)) return new Response("Invalid member", { status: 400 });
    if (!gateway && (name === "panel" || name === "admin-panel")) return handlePanelInteraction(data, env, fetcher);
    if (!isDM && name === "ping") return reply("Pong!");
    let tier: UserTier;
    try { tier = await userTier(env, env.LLM_USAGE_DB, userId); }
    catch { return gateway ? new Response("Role verification unavailable", { status: 503 }) : reply("Chưa xác minh được quyền bot. Nhờ chủ bot kiểm tra migration."); }
    if (isDM && tier === "user") return gateway ? new Response("DM forbidden", { status: 403 }) : reply("DM chỉ dành cho chủ bot và người quản lí do chủ bot cấp quyền.");
    if (name === "ping") return reply("Pong!");
    let continuationPrompt: string | undefined;
    if (!gateway && (conversationInteraction || ["memory", "forget"].includes(name))) {
      try {
        const result = await handleConversationInteraction(data, env);
        if ("response" in result) return result.response;
        continuationPrompt = result.prompt;
      } catch { return reply("Chưa xử lý được memory. Không tự bỏ qua lỗi database; nhờ chủ bot kiểm tra migration 0009."); }
    }
    if (!gateway && name === "kb") {
      if (isDM || !guildId) {
        return v2InteractionResponse([v2Container([v2Text("📚 Kho kiến thức/FAQ hoạt động theo từng server Discord. Hãy chạy `/kb` trong server.")], V2_ACCENT.amber)]);
      }
      const subOpt = Array.isArray(data.data?.options) ? data.data.options[0] as { name?: string; options?: Array<{ name?: string; value?: unknown }> } | undefined : undefined;
      const subName = subOpt?.name ?? "list";
      const subArgs = new Map((subOpt?.options ?? []).map(o => [o.name, o.value]));
      try {
        if (subName === "list") {
          const entries = await listKnowledgeEntries(env.LLM_USAGE_DB, guildId);
          const bodyText = entries.length
            ? entries.map(e => `**#${e.id} · ${e.title}**\n${e.content.slice(0, 140)}${e.content.length > 140 ? "..." : ""}`).join("\n\n")
            : "Server chưa có mục kiến thức nào. Quản trị viên có thể dùng `/kb add` để nạp FAQ riêng cho Yuuka tra cứu.";
          return v2InteractionResponse([
            v2Container([
              v2Text(`## 📚 Kho kiến thức Server (${entries.length}/30)`),
              v2Separator(true, 1),
              v2Text(bodyText),
            ], V2_ACCENT.cyan),
          ]);
        }
        const canEditKb = tier === "owner" || await hasCapability(env, env.LLM_USAGE_DB, userId, "manage_ai_features", guildId);
        if (!canEditKb) {
          return v2InteractionResponse([v2Container([v2Text("⛔ Chỉ Chủ bot hoặc Quản trị viên được cấp quyền tính năng AI tại server này mới được chỉnh kho kiến thức.")], V2_ACCENT.red)]);
        }
        if (subName === "add") {
          const res = await upsertKnowledgeEntry(env.LLM_USAGE_DB, {
            scopeId: guildId,
            platform: "discord",
            title: subArgs.get("title"),
            content: subArgs.get("content"),
            createdBy: userId,
          });
          return v2InteractionResponse([
            v2Container([
              v2Text(res.ok
                ? `## ✅ Đã lưu kiến thức #${res.entryId}\n**${res.title}**\nYuuka sẽ tự động tra cứu mục này khi thành viên trong server hỏi câu liên quan.`
                : `## ⚠️ Không thể lưu\n${res.error}`),
            ], res.ok ? V2_ACCENT.green : V2_ACCENT.amber),
          ]);
        }
        if (subName === "delete") {
          const entryId = Number(subArgs.get("id"));
          const ok = await deleteKnowledgeEntry(env.LLM_USAGE_DB, guildId, entryId);
          return v2InteractionResponse([
            v2Container([
              v2Text(ok ? `🗑️ Đã xóa mục kiến thức **#${entryId}** khỏi server.` : "Không tìm thấy mục kiến thức cần xóa trong server này."),
            ], ok ? V2_ACCENT.green : V2_ACCENT.amber),
          ]);
        }
        return v2InteractionResponse([v2Container([v2Text("Chọn thao tác hợp lệ: `/kb list`, `/kb add`, hoặc `/kb delete`.")], V2_ACCENT.amber)]);
      } catch {
        return reply("Chưa truy cập được kho kiến thức. Nhờ chủ bot kiểm tra migration 0014.");
      }
    }
    if (!["ask", "draw", "summary", "quota", "status"].includes(name)) return reply("Lệnh này đã ngừng triển khai. Để hỏi AI, chỉ cần gọi \"Yuuka ...\", tag @Yuuka hoặc reply tin nhắn của bot. Lệnh hiện có: /draw, /summary, /kb, /quota, /status, /panel, /admin-panel, /settings, /memory, /forget, /dashboard, /ai-control, /automod và /moderate.");
    if (name !== "ask" && name !== "draw" && name !== "summary") {
      if (name === "status" && tier === "user") return reply("/status chỉ dành cho chủ bot và người quản lí bot.");
      const label = { owner: "Chủ bot", manager: "Người quản lí", user: "Người dùng" }[tier];
      try {
        const [policy, used] = isDM
          ? [null, 0]
          : await Promise.all([
            getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId, isDM: false }),
            new RequestBudget(env.LLM_USAGE_DB).usage(guildId),
          ]);
        const limitLabel = (policy?.dailyQuotaLimit ?? 2000).toLocaleString("vi-VN");
        const quota = isDM ? "DM riêng: không tính quota server."
          : `Server: ${used}/${limitLabel} request AI hôm nay (00:00 giờ Việt Nam).`;
        return reply(`${label}. ${quota} ${tier === "user" ? "Request của bạn tính vào quota server." : "Bạn được miễn quota, không trừ lượt server."}${name === "status" ? ` AI: ${configurationReady(env) ? "đủ cấu hình" : "chưa đủ cấu hình"}; Delta Force: dormant.` : ""}`);
      } catch { return reply("Chưa đọc được quota server. Thử lại sau nhé."); }
    }
    const isSummaryCmd = !gateway && name === "summary";
    const isDrawCmd = !gateway && name === "draw";
    const options = Array.isArray(data.data?.options) ? data.data.options : [];
    const focusOpt = isSummaryCmd ? options.find((x: { name?: string }) => x?.name === "focus")?.value : undefined;
    const prompt = isSummaryCmd
      ? `Hãy tóm tắt ngắn gọn cuộc trò chuyện hiện tại trong trí nhớ theo gạch đầu dòng: (1) Chủ đề chính, (2) Các điểm đã thống nhất/kết luận, (3) Việc cần làm hoặc câu hỏi còn mở.${typeof focusOpt === "string" && focusOpt.trim() ? ` Trọng tâm thêm: ${focusOpt.trim().slice(0, 300)}` : ""}`
      : (continuationPrompt ?? (gateway ? data.prompt : options.find((x: { name?: string }) => x?.name === "prompt")?.value));
    if (gateway && isDM && /^\/?panel$/i.test(String(prompt).trim())) {
      if (tier !== "owner") return new Response("Owner only", { status: 403 });
      if (!snowflake(data.channelId) || !snowflake(data.messageId)) return new Response("Invalid request", { status: 400 });
      try { await sendChannelPayload(data.channelId, await panelView(env), env.DISCORD_BOT_TOKEN, fetcher); return new Response(null, { status: 202 }); }
      catch { return new Response("Panel unavailable", { status: 503 }); }
    }
    if (gateway && isDM && /^\/?(?:admin-panel|manager-panel)$/i.test(String(prompt).trim())) {
      if (!snowflake(data.channelId) || !snowflake(data.messageId)) return new Response("Invalid request", { status: 400 });
      try {
        const view = tier === "owner" ? await panelView(env) : await adminPanelView(env, userId);
        if (!view) return new Response("Forbidden", { status: 403 });
        await sendChannelPayload(data.channelId, view, env.DISCORD_BOT_TOKEN, fetcher);
        return new Response(null, { status: 202 });
      } catch { return new Response("Panel unavailable", { status: 503 }); }
    }
    const channelId = gateway ? data.channelId : data.channel_id;
    const id = gateway ? data.messageId : data.id;
    if (!snowflake(id) || typeof prompt !== "string" || !prompt.trim() || prompt.length > 4000
      || (isDrawCmd && (prompt.trim().length < 3 || prompt.trim().length > 500))
      || (!isDM && !snowflake(guildId)) || (channelId !== undefined && !snowflake(channelId))
      || (gateway && !snowflake(channelId)) || (!gateway && (!snowflake(data.application_id)
        || typeof data.token !== "string" || !data.token || data.token.length > 512))) {
      return new Response("Invalid request", { status: 400 });
    }
    if (!configurationReady(env) || (gateway && !env.DISCORD_BOT_TOKEN)) {
      return gateway ? new Response("Not ready", { status: 503 }) : reply("Bot chưa cấu hình đủ AI/queue. Nhờ chủ bot kiểm tra /ready.");
    }
    if (/^\s*(?:dft|delta force)\b/i.test(prompt)) {
      const content = "Delta Force đang tạm ngừng triển khai, chờ được cấp API.";
      if (!gateway) return reply(content);
      try { await createChannelMessage(channelId, content, env.DISCORD_BOT_TOKEN, fetcher, id); return new Response(null, { status: 202 }); }
      catch { return new Response("Retry later", { status: 503 }); }
    }
    const replyToMessageId = gateway && snowflake(data.replyToMessageId) ? data.replyToMessageId : undefined;
    const isThread = gateway ? data.isThread === true : [10, 11, 12].includes(data.channel?.type);
    const rawSpeaker = gateway
      ? (typeof data.speakerName === "string" ? data.speakerName : undefined)
      : (data.member?.nick || data.member?.user?.global_name || data.member?.user?.username || data.user?.global_name || data.user?.username);
    const speakerName = typeof rawSpeaker === "string"
      ? rawSpeaker.replace(/[\r\n\t\[\]<>@#`]/g, " ").replace(/\s+/g, " ").trim().slice(0, 32) || undefined
      : undefined;

    const rawSenderUser = gateway
      ? (typeof data.senderUsername === "string" ? data.senderUsername : undefined)
      : (data.member?.user?.username || data.user?.username);
    const senderUsername = typeof rawSenderUser === "string"
      ? rawSenderUser.replace(/[\r\n\t\[\]<>@#`]/g, " ").replace(/\s+/g, " ").trim().slice(0, 32) || undefined
      : undefined;
    const targets = gateway
      ? sanitizeDiscordTargets(data.targets)
      : (!isDM
        ? sanitizeDiscordTargets(
          [...String(prompt).matchAll(/<@!?(\d{1,20})>/g)].map(m => ({ id: m[1], source: "mention" })),
        )
        : []);

    let rawImages = gateway ? sanitizeDiscordImageRefs(data.images) : [];
    let rawFiles: FileAttachmentRef[] = gateway ? sanitizeDiscordFileRefs(data.files) : [];
    let audio = gateway ? sanitizeDiscordAudioRef(data.audio) : undefined;
    const replyContextText = gateway && typeof data.replyContextText === "string"
      ? data.replyContextText.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim().slice(0, 1200) || undefined
      : undefined;

    // Resolve optional `file` attachment on Discord slash `/ask`
    if (!gateway && name === "ask") {
      const fileOptId = options.find((x: { name?: string }) => x?.name === "file")?.value;
      const resolvedAttachment = typeof fileOptId === "string" && data.data?.resolved?.attachments
        ? data.data.resolved.attachments[fileOptId] as { url?: unknown; filename?: unknown; content_type?: unknown; size?: unknown; duration_secs?: unknown } | undefined
        : undefined;
      if (resolvedAttachment && typeof resolvedAttachment.url === "string") {
        const mime = typeof resolvedAttachment.content_type === "string" ? resolvedAttachment.content_type : undefined;
        const fname = typeof resolvedAttachment.filename === "string" ? resolvedAttachment.filename : undefined;
        if (normalizeImageMime(mime) || (!mime && inferImageMimeFromFilename(fname ?? resolvedAttachment.url))) {
          rawImages = sanitizeDiscordImageRefs([{ url: resolvedAttachment.url, mimeType: mime ?? inferImageMimeFromFilename(fname ?? resolvedAttachment.url) }]);
        } else if (mime && mime.toLowerCase().startsWith("audio/")) {
          audio = sanitizeDiscordAudioRef({
            url: resolvedAttachment.url,
            mimeType: mime,
            durationSeconds: typeof resolvedAttachment.duration_secs === "number" ? resolvedAttachment.duration_secs : undefined,
          });
        } else {
          rawFiles = sanitizeDiscordFileRefs([{
            url: resolvedAttachment.url,
            filename: fname,
            mimeType: mime,
            size: resolvedAttachment.size,
          }]);
        }
      }
    }

    const scope = isDM ? `dm:${userId}` : guildId;
    const requestKey = await hashGatewayMessageId(`${scope}:${gateway ? "gateway" : "interaction"}:${id}`);
    const budget = new RequestBudget(env.LLM_USAGE_DB);
    try {
      const policy = await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId, channelId, isDM });
      if (!policy.allowed) {
        const content = policy.blocked
          ? "Server này đang bị chủ bot chặn sử dụng AI."
          : "AI đang tạm dừng hoặc không được phép dùng trong kênh này. Các lệnh cấu hình/quản trị vẫn hoạt động.";
        if (!gateway) return reply(content);
        await createChannelMessage(channelId, content, env.DISCORD_BOT_TOKEN, fetcher, id);
        return new Response(null, { status: 202 });
      }
      const convStore = new Conversations(env.LLM_USAGE_DB);
      const conversation = await convStore.binding(
        {
          platform: "discord",
          guildId,
          channelId,
          isThread,
          isDM,
          userId,
          messageId: gateway ? id : undefined,
          replyToMessageId,
          speakerName,
        },
        policy.memoryEnabled,
        policy.sharedContextMode,
      );
      if (isSummaryCmd) {
        const existingTurns = conversation && policy.memoryEnabled ? await convStore.history(conversation) : [];
        if (!existingTurns.length) {
          return v2InteractionResponse([
            v2Container([
              v2Text("## 📝 Chưa có nội dung để tóm tắt\nChưa có lịch sử hội thoại nào trong trí nhớ của kênh/thread này. Hãy bật `/memory on` (hoặc bật chế độ nhiều người chat trong `/settings`) rồi trao đổi trước nhé."),
            ], V2_ACCENT.amber),
          ]);
        }
      }
      const admission = await budget.admit(requestKey, scope, tier !== "user", new Date(), conversation, policy.dailyQuotaLimit);
      if (admission === "busy") {
        const content = "Phiên này đang có 3 câu hỏi chờ/xử lý. Đợi Yuuka trả lời rồi gửi tiếp nhé; câu hỏi này chưa nhận và không tính quota.";
        if (!gateway) return reply(content);
        await createChannelMessage(channelId, content, env.DISCORD_BOT_TOKEN, fetcher, id);
        return new Response(null, { status: 202 });
      }
      if (admission === "limited") {
        const msg = limitedMessage(policy.dailyQuotaLimit);
        if (!gateway) return reply(msg);
        await createChannelMessage(channelId, msg, env.DISCORD_BOT_TOKEN, fetcher, id);
        return new Response(null, { status: 202 });
      }
      const shouldEnqueue = admission === "accepted" || (await budget.get(requestKey))?.status === "queued";
      if (shouldEnqueue) {
        const images = !isDrawCmd && policy.visionEnabled ? rawImages : [];
        const files = !isDrawCmd ? rawFiles : [];
        const job: LLMQueueMessage = {
          platform: "discord",
          requestKey,
          prompt: prompt.trim(),
          userId,
          isDM,
          ...(gateway ? { messageId: id } : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(guildId ? { guildId } : {}),
          ...(channelId ? { channelId } : {}),
          ...(!gateway ? { applicationId: data.application_id, interactionToken: data.token } : {}),
          ...(speakerName ? { speakerName } : {}),
          ...(senderUsername ? { senderUsername } : {}),
          ...(targets.length ? { targets } : {}),
          ...(conversation?.shared ? { sharedTopic: true } : {}),
          ...(conversation?.rootMessageId ? { rootMessageId: conversation.rootMessageId } : {}),
          ...(images.length ? { images } : {}),
          ...(files.length ? { files } : {}),
          ...(!isDrawCmd && audio ? { audio } : {}),
          ...(!isDrawCmd && replyContextText ? { replyContextText } : {}),
          ...(isDrawCmd ? { drawMode: true } : {}),
        };
        try {
          await env.LLM_QUEUE!.send(job);
        } catch (error) {
          if (!gateway) {
            await budget.abandon(requestKey).catch(() => undefined);
          }
          throw error;
        }
        if (gateway) await addMessageReaction(channelId, id, "⏳", env.DISCORD_BOT_TOKEN, fetcher);
      }
      return gateway ? new Response(null, { status: admission === "duplicate" ? 409 : 202 }) : json({ type: 5 });
    } catch { return gateway ? new Response("Retry later", { status: 503 }) : reply("Chưa thể nhận yêu cầu lúc này. Thử lại sau nhé."); }
  };
}

const handler = createHandler();
export default {
  fetch: handler,
  queue: handleLLMQueueMessage,
  scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): void {
    const now = Date.now();
    const cutoff = now - 48 * 60 * 60 * 1000;
    const antispamCutoff = now - 24 * 60 * 60 * 1000;
    const auditCutoff = now - 90 * 24 * 60 * 60 * 1000;
    ctx.waitUntil(env.LLM_USAGE_DB.batch([
      env.LLM_USAGE_DB.prepare("DELETE FROM ai_job_chunks WHERE request_key IN (SELECT request_key FROM ai_jobs WHERE created_at < ?)").bind(cutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM ai_jobs WHERE created_at < ?").bind(cutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM daily_ai_requests WHERE NOT EXISTS (SELECT 1 FROM ai_jobs WHERE ai_jobs.guild_id = daily_ai_requests.guild_id AND ai_jobs.day = daily_ai_requests.day)"),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_admin_actions WHERE expires_at < ?").bind(cutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_panel_confirmations WHERE expires_at < ?").bind(cutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_panel_actions WHERE expires_at < ?").bind(cutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_nl_mod_confirmations WHERE expires_at < ?").bind(cutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_antispam_counters WHERE window_start < ?").bind(antispamCutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_settings_drafts WHERE expires_at <= ?").bind(now),
      env.LLM_USAGE_DB.prepare("DELETE FROM ai_conversation_turns WHERE expires_at <= ?").bind(now),
      env.LLM_USAGE_DB.prepare("DELETE FROM ai_conversation_buttons WHERE expires_at <= ?").bind(now),
      env.LLM_USAGE_DB.prepare("DELETE FROM ai_conversation_locks WHERE lease_until < ?").bind(now),
      env.LLM_USAGE_DB.prepare("DELETE FROM ai_message_topics WHERE created_at < ?").bind(cutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_panel_audit WHERE created_at < ?").bind(auditCutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_admin_audit WHERE created_at < ?").bind(auditCutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_settings_audit WHERE created_at < ?").bind(auditCutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_guild_audit WHERE created_at < ?").bind(auditCutoff),
      env.LLM_USAGE_DB.prepare("DELETE FROM bot_moderation_audit WHERE created_at < ?").bind(auditCutoff),
    ]).then(() => undefined));
  },
};
