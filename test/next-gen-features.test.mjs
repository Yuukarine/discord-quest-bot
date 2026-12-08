import { afterEach, describe, expect, it, vi } from "vitest";
import { commandDefinitions } from "../scripts/register-commands.mjs";
import { extractDiscordAudioRef } from "../gateway/discord-gateway.mjs";
import { Conversations } from "../src/conversations";
import { handleDashboardInteraction } from "../src/dashboard";
import { EPHEMERAL_V2_FLAGS } from "../src/discord-v2";
import { createHandler } from "../src/index";
import { searchKnowledgeBase, upsertKnowledgeEntry } from "../src/knowledge-base";
import { handleLLMQueueMessage } from "../src/llm-queue";
import { RequestBudget } from "../src/request-budget";
import { handleTelegramSetup, handleTelegramWebhook } from "../src/telegram";
import { detectAudioMagicMime, transcribeValidatedAudio, WHISPER_MODEL } from "../src/voice";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const dbs = [];
const ctx = { waitUntil() {}, passThroughOnException() {} };
const BOT_TOKEN = "123456789:TEST_NEXTGEN_FEATURES_TOKEN_123456";
const WEBHOOK_SECRET = "tg-nextgen-secret-0123456789abcdef";

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

function makeEnv(overrides = {}) {
  const db = new SQLiteD1();
  dbs.push(db);
  return {
    BOT_OWNER_IDS: "101",
    LLM_USAGE_DB: db,
    LLM_QUEUE: { send: vi.fn(async () => undefined) },
    LLM_API_KEY: "fixture-llm-secret-key",
    LLM_MODEL: "fixture-model",
    DISCORD_BOT_TOKEN: "discord-bot-fixture-token",
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_OWNER_IDS: "1001",
    TELEGRAM_BOT_USERNAME: "yuukarine_ai_bot",
    ...overrides,
  };
}

async function signInitData(user, botToken = BOT_TOKEN, authDate = Math.floor(Date.now() / 1000)) {
  const enc = new TextEncoder();
  const params = new URLSearchParams();
  params.set("auth_date", String(authDate));
  params.set("query_id", "AAHdF6IQAAAAAN0XohDhrOrc");
  params.set("user", JSON.stringify(user));
  const pairs = [];
  for (const [k, v] of params.entries()) pairs.push(`${k}=${v}`);
  pairs.sort();
  const secretKey = await crypto.subtle.importKey("raw", enc.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const derived = await crypto.subtle.sign("HMAC", secretKey, enc.encode(botToken));
  const checkKey = await crypto.subtle.importKey("raw", new Uint8Array(derived), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", checkKey, enc.encode(pairs.join("\n")));
  params.set("hash", Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2, "0")).join(""));
  return params.toString();
}

describe("Next-Gen 6-Feature Wave (Streaming Drafts, Menu Button/MiniApp 2.0, Whisper Voice, Components V2, KB RAG + Summary, User Apps + Inline)", () => {
  it("1. streams redacted live previews via Telegram sendMessageDraft before committing final sendMessage", async () => {
    const env = makeEnv();
    const budget = new RequestBudget(env.LLM_USAGE_DB);
    const reqKey = "abcdef0123456789abcdef0123456789";
    await budget.admit(reqKey, "tg:dm:1001", true);

    const calls = [];
    const fetcher = vi.fn(async (url, init) => {
      const method = String(url).split("/").pop();
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ method, body });
      return Response.json({ ok: true, result: { message_id: 501 } });
    });

    const provider = {
      complete: vi.fn(),
      stream: vi.fn(async (_req, hooks) => {
        await hooks.onDelta("Xin chào bạn, đây là bản xem trước trực tiếp ");
        await hooks.onDelta(`có chứa bí mật ${env.LLM_API_KEY} cần che.`);
        return { emittedChars: 80, streamed: true };
      }),
    };

    await handleLLMQueueMessage(
      {
        messages: [{
          body: {
            platform: "telegram",
            requestKey: reqKey,
            prompt: "Test streaming",
            userId: "1001",
            isDM: true,
            channelId: "1001",
            messageId: "77",
          },
          ack: vi.fn(),
          retry: vi.fn(),
        }],
      },
      env,
      ctx,
      { fetch: fetcher, provider, chunkDelayMs: 0 },
    );

    const draftCalls = calls.filter(c => c.method === "sendMessageDraft");
    expect(draftCalls.length).toBeGreaterThanOrEqual(1);
    expect(draftCalls[0].body.chat_id).toBe("1001");
    expect(draftCalls[0].body.draft_id).toBeGreaterThan(0);
    expect(draftCalls[0].body.text).not.toContain(env.LLM_API_KEY);

    const finalMsgs = calls.filter(c => c.method === "sendMessage");
    expect(finalMsgs.length).toBe(1);
    expect(finalMsgs[0].body.text).toContain("[REDACTED]");
  });

  it("2. configures persistent Mini App setChatMenuButton + inline_query in setup and exposes Mini App 2.0 fullscreen/homescreen controls", async () => {
    const env = makeEnv();
    const calls = [];
    const fetcher = vi.fn(async (url, init) => {
      const method = String(url).split("/").pop();
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ method, body });
      return Response.json({ ok: true, result: { id: 99, username: "yuukarine_ai_bot", url: "https://worker.test/telegram/webhook" } });
    });

    const setupRes = await handleTelegramSetup("https://worker.test/telegram/setup", env, fetcher);
    const setupJson = await setupRes.json();
    expect(setupJson.ok).toBe(true);
    expect(setupJson.menu_buttons_configured).toBe(1);
    expect(setupJson.commands_registered).toBe(7);
    expect(calls.some(c => c.method === "deleteMyCommands" && c.body?.scope?.type === "all_group_chats")).toBe(true);
    expect(calls.some(c => c.method === "setMyCommands" && c.body?.scope?.type === "all_private_chats")).toBe(true);
    expect(calls.some(c => c.method === "setWebhook" && c.body.allowed_updates.includes("inline_query"))).toBe(true);
    expect(calls.some(c => c.method === "setChatMenuButton" && c.body.chat_id === 1001 && c.body.menu_button?.web_app?.url === "https://worker.test/telegram/app")).toBe(true);

    const handler = createHandler();
    const htmlRes = await handler(new Request("https://worker.test/telegram/app"), env, ctx);
    const html = await htmlRes.text();
    expect(html).toContain("requestFullscreen");
    expect(html).toContain("addToHomeScreen");
    expect(html).toContain("Kho kiến thức / FAQ");
  });

  it("3. validates audio magic bytes, transcribes voice via Cloudflare Workers AI Whisper, and injects transcript into LLM prompt", async () => {
    const TINY_OGG = Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00]);
    expect(detectAudioMagicMime(TINY_OGG)).toBe("audio/ogg");
    expect(detectAudioMagicMime(new TextEncoder().encode("<html>bad</html>"))).toBeNull();

    const ai = {
      run: vi.fn(async (model, input) => {
        expect(model).toBe(WHISPER_MODEL);
        expect(typeof input.audio).toBe("string");
        return { text: "Hôm nay thời tiết Hà Nội thế nào?" };
      }),
    };
    const audioFetcher = vi.fn(async (url) => {
      if (String(url).includes("/getFile?")) {
        return Response.json({ ok: true, result: { file_path: "voice/note_1.ogg", file_size: 8 } });
      }
      return new Response(TINY_OGG, { headers: { "Content-Type": "audio/ogg" } });
    });

    const transcript = await transcribeValidatedAudio(
      { telegramFileId: "AwACAgUAAxkBAA12345678", mimeType: "audio/ogg", durationSeconds: 5 },
      { ai, fetcher: audioFetcher, telegramBotToken: BOT_TOKEN },
    );
    expect(transcript).toBe("Hôm nay thời tiết Hà Nội thế nào?");

    // Discord Gateway audio attachment extraction
    const dcAudio = extractDiscordAudioRef(new Map([
      ["1", { url: "https://cdn.discordapp.com/attachments/1/2/voice.ogg", contentType: "audio/ogg", size: 2048, duration: 12 }],
    ]));
    expect(dcAudio).toEqual({ url: "https://cdn.discordapp.com/attachments/1/2/voice.ogg", mimeType: "audio/ogg", durationSeconds: 12 });

    // End-to-end Telegram voice webhook -> enqueue job with audio ref
    const env = makeEnv({ AI: ai });
    const whRes = await handleTelegramWebhook(
      new Request("https://worker.test/telegram/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET },
        body: JSON.stringify({
          update_id: 1,
          message: {
            message_id: 42,
            from: { id: 1001, is_bot: false, first_name: "Boss" },
            chat: { id: 1001, type: "private" },
            voice: { file_id: "AwACAgUAAxkBAA12345678", duration: 6, mime_type: "audio/ogg", file_size: 1200 },
          },
        }),
      }),
      env,
      vi.fn(async () => Response.json({ ok: true, result: { message_id: 43 } })),
    );
    expect(whRes.status).toBe(200);
    expect(env.LLM_QUEUE.send).toHaveBeenCalledOnce();
    expect(env.LLM_QUEUE.send.mock.calls[0][0].audio).toMatchObject({
      telegramFileId: "AwACAgUAAxkBAA12345678",
      mimeType: "audio/ogg",
    });
  });

  it("4. renders Discord Components V2 (flags 32832, Container type 17, TextDisplay type 10) for /kb and /dashboard V2 view", async () => {
    const env = makeEnv();
    const handler = createHandler({ verify: async () => true });

    // /kb add via Discord interaction
    const addRes = await handler(
      new Request("https://worker.test/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: 2,
          id: "10001",
          application_id: "999",
          token: "tok",
          guild_id: "333",
          channel_id: "444",
          member: { user: { id: "101" } },
          data: {
            name: "kb",
            options: [{
              name: "add",
              type: 1,
              options: [
                { name: "title", value: "Lịch bảo trì server" },
                { name: "content", value: "Bảo trì định kỳ lúc 02:00 Chủ Nhật hàng tuần." },
              ],
            }],
          },
        }),
      }),
      env,
      ctx,
    );
    const addJson = await addRes.json();
    expect(addJson.data.flags).toBe(EPHEMERAL_V2_FLAGS);
    expect(addJson.data.components[0].type).toBe(17);
    expect(addJson.data.components[0].components[0].type).toBe(10);
    expect(addJson.data.components[0].components[0].content).toContain("Lịch bảo trì server");

    // /dashboard V2 toggle
    const dashV2 = await (await handleDashboardInteraction(
      { type: 3, user: { id: "101" }, data: { custom_id: "dashboard:v2:101:0" } },
      env,
    )).json();
    expect(dashV2.type).toBe(7);
    expect(dashV2.data.flags).toBe(EPHEMERAL_V2_FLAGS);
    expect(dashV2.data.components[0].type).toBe(17);
  });

  it("5. performs Vietnamese diacritic-normalized Knowledge Base RAG retrieval, Mini App KB CRUD, and /summary memory checks", async () => {
    const env = makeEnv();
    await upsertKnowledgeEntry(env.LLM_USAGE_DB, {
      scopeId: "tg:-100555",
      platform: "telegram",
      title: "Lịch bảo trì hệ thống",
      content: "Hệ thống bảo trì vào 02:00 sáng Chủ Nhật.",
      createdBy: "tg:1001",
    });

    // Diacritic-free query matches Vietnamese entry
    const matches = await searchKnowledgeBase(env.LLM_USAGE_DB, "tg:-100555", "cho hoi lich bao tri khi nao?");
    expect(matches).toHaveLength(1);
    expect(matches[0].title).toBe("Lịch bảo trì hệ thống");

    // Queue consumer injects KB RAG block into prompt automatically
    const budget = new RequestBudget(env.LLM_USAGE_DB);
    await budget.admit("kb-job-1", "tg:-100555", true);
    let capturedPrompt = "";
    const provider = {
      complete: vi.fn(async (req) => { capturedPrompt = req.prompt; return "Bảo trì lúc 02:00 sáng Chủ Nhật nhé!"; }),
    };
    await handleLLMQueueMessage(
      {
        messages: [{
          body: {
            platform: "telegram",
            requestKey: "kb-job-1",
            prompt: "Lịch bảo trì khi nào vậy?",
            userId: "1001",
            isDM: false,
            guildId: "tg:-100555",
            channelId: "-100555",
            messageId: "88",
          },
          ack: vi.fn(),
          retry: vi.fn(),
        }],
      },
      env,
      ctx,
      { provider, fetch: vi.fn(async () => Response.json({ ok: true, result: { message_id: 89 } })), chunkDelayMs: 0 },
    );
    expect(capturedPrompt).toContain("Kiến thức nội bộ của nhóm/server");
    expect(capturedPrompt).toContain("02:00 sáng Chủ Nhật");

    // Telegram Mini App KB API CRUD
    const handler = createHandler();
    const ownerInit = await signInitData({ id: 1001, first_name: "Boss" });
    const listRes = await handler(new Request("https://worker.test/telegram/app/api/kb/list", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Origin": "https://worker.test", "X-Telegram-Init-Data": ownerInit },
      body: JSON.stringify({ scopeId: "tg:-100555" }),
    }), env, ctx);
    const listJson = await listRes.json();
    expect(listJson.ok).toBe(true);
    expect(listJson.entries).toHaveLength(1);

    // /summary refuses cleanly when no memory exists, and enqueues when memory exists
    const tgReplies = [];
    const tgFetch = vi.fn(async (_u, init) => {
      const b = JSON.parse(String(init?.body ?? "{}"));
      if (b.text) tgReplies.push(b.text);
      return Response.json({ ok: true, result: { message_id: 90 } });
    });
    await handleTelegramWebhook(
      new Request("https://worker.test/telegram/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET },
        body: JSON.stringify({
          update_id: 2,
          message: { message_id: 91, from: { id: 1001, is_bot: false }, chat: { id: 1001, type: "private" }, text: "/summary" },
        }),
      }),
      env,
      tgFetch,
    );
    expect(tgReplies.at(-1)).toContain("Chưa có lịch sử hội thoại");

    // Seed memory turn and verify /summary enqueues summary job
    const conv = new Conversations(env.LLM_USAGE_DB);
    const bind = await conv.binding({ platform: "telegram", isDM: true, channelId: "1001", userId: "1001" }, true, "off");
    await conv.setEnabled(bind.sessionKey, true);
    const activeBind = await conv.binding({ platform: "telegram", isDM: true, channelId: "1001", userId: "1001" }, true, "off");
    await conv.remember(activeBind, "seed-req-1", "Chốt họp 9h sáng mai nhé", "Ok đã ghi nhớ lịch 9h sáng mai!", Date.now(), { platform: "telegram", isDM: true });

    await handleTelegramWebhook(
      new Request("https://worker.test/telegram/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET },
        body: JSON.stringify({
          update_id: 3,
          message: { message_id: 92, from: { id: 1001, is_bot: false }, chat: { id: 1001, type: "private" }, text: "/summary" },
        }),
      }),
      env,
      tgFetch,
    );
    expect(env.LLM_QUEUE.send).toHaveBeenCalledOnce();
    expect(env.LLM_QUEUE.send.mock.calls[0][0].prompt).toContain("tóm tắt ngắn gọn");
  });

  it("6. keeps Discord commands strictly DM-only for Owner/Managers and returns empty Telegram inline_query results", async () => {
    const defs = commandDefinitions("global");
    const byName = n => defs.find(c => c.name === n);
    for (const removed of ["ask", "draw", "summary", "kb", "settings", "ping", "profile"]) {
      expect(byName(removed)).toBeUndefined();
    }
    expect(byName("panel")).toMatchObject({ integration_types: [0], contexts: [1] });
    expect(byName("admin-panel")).toMatchObject({ integration_types: [0], contexts: [1] });
    expect(defs.every(c => c.contexts.length === 1 && c.contexts[0] === 1)).toBe(true);

    // Discord context=2 User-Installed App interaction for Owner succeeds
    const env = makeEnv();
    const handler = createHandler({ verify: async () => true });
    const ctx2Owner = await handler(
      new Request("https://worker.test/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: 2, context: 2, id: "200", application_id: "999", token: "t", user: { id: "101" }, data: { name: "ping" } }),
      }),
      env,
      ctx,
    );
    expect((await ctx2Owner.json()).data.content).toBe("Pong!");

    // Telegram inline_query returns empty results (no popup cards / no spinner when tagging @bot)
    const inlineCalls = [];
    const inlineFetch = vi.fn(async (url, init) => {
      inlineCalls.push({ method: String(url).split("/").pop(), body: JSON.parse(String(init?.body ?? "{}")) });
      return Response.json({ ok: true, result: true });
    });
    const iqRes = await handleTelegramWebhook(
      new Request("https://worker.test/telegram/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET },
        body: JSON.stringify({
          update_id: 99,
          inline_query: { id: "iq-123", from: { id: 5555, is_bot: false }, query: "giải thích DNS" },
        }),
      }),
      env,
      inlineFetch,
    );
    expect(iqRes.status).toBe(200);
    expect(inlineCalls[0].method).toBe("answerInlineQuery");
    expect(inlineCalls[0].body.is_personal).toBe(true);
    expect(inlineCalls[0].body.cache_time).toBe(0);
    expect(inlineCalls[0].body.results).toEqual([]);
  });
});
