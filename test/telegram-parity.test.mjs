import { afterEach, describe, expect, it, vi } from "vitest";
import { getExtendedAIPolicy } from "../src/bot-settings";
import { createHandler } from "../src/index";
import { handleLLMQueueMessage } from "../src/llm-queue";
import { getManagerProfile, hasCapability, MANAGER_PRESETS } from "../src/permissions";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const dbs = [];
const ctx = { waitUntil() {}, passThroughOnException() {} };
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

const SECRET = "tg-webhook-secret-parity-9876543210";

function makeEnv(overrides = {}) {
  const db = new SQLiteD1();
  dbs.push(db);
  return {
    BOT_OWNER_IDS: "101",
    DISCORD_BOT_TOKEN: ["MTIzNDU2Nzg5MDEyMzQ1Njc4", "TEST01", "fixture_token_value"].join("."),
    LLM_USAGE_DB: db,
    LLM_QUEUE: { send: vi.fn(async () => undefined) },
    LLM_API_KEY: "fixture-llm-key",
    LLM_MODEL: "fixture-model",
    TELEGRAM_BOT_TOKEN: ["123456789", "TEST_TG_PARITY_FIXTURE"].join(":"),
    TELEGRAM_WEBHOOK_SECRET: SECRET,
    TELEGRAM_OWNER_IDS: "1001",
    TELEGRAM_BOT_USERNAME: "yuukarine_ai_bot",
    ...overrides,
  };
}

function seedTgManager(env, tgId = "2002", preset = "moderator", caps = [...MANAGER_PRESETS[preset]], scopes = "*") {
  const now = Date.now();
  const key = `tg:${tgId}`;
  env.LLM_USAGE_DB.sqlite.prepare("INSERT OR IGNORE INTO bot_managers(user_id, granted_by, created_at) VALUES (?, 'tg:1001', ?)").run(key, now);
  env.LLM_USAGE_DB.sqlite.prepare(
    `INSERT INTO bot_manager_profiles(user_id, preset, capabilities, allowed_scopes, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET preset = excluded.preset, capabilities = excluded.capabilities, allowed_scopes = excluded.allowed_scopes, updated_at = excluded.updated_at`,
  ).run(key, preset, JSON.stringify(caps), scopes === "*" ? "*" : JSON.stringify(scopes), now);
}

const postUpdate = (update) => new Request("https://worker.test/telegram/webhook", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": SECRET },
  body: JSON.stringify(update),
});

function createRecorder(extraHandler) {
  const calls = [];
  const fetcher = vi.fn(async (url, init) => {
    const s = String(url);
    const body = init?.body instanceof FormData ? init.body : JSON.parse(String(init?.body ?? "{}"));
    calls.push({ url: s, method: s.split("/").pop(), body });
    if (extraHandler) {
      const custom = await extraHandler(s, body, init);
      if (custom) return custom;
    }
    return Response.json({ ok: true, result: { message_id: 500 + calls.length } });
  });
  const lastView = () => [...calls].reverse().find(c => c.method === "sendMessage" || c.method === "editMessageText")?.body;
  const allButtons = (view) => (view?.reply_markup?.inline_keyboard ?? []).flat();
  return { calls, fetcher, lastView, allButtons };
}

describe("Telegram full Discord-parity features", () => {
  it("navigates all 6 Telegram-only Owner DM tabs, exposes Mini App button, blocks Discord leakage, and edits manager capabilities/preset/ceiling/scopes with 120s confirm", async () => {
    const env = makeEnv();
    seedTgManager(env, "2002", "moderator");
    // Seed a Discord manager & Discord guild to verify ZERO leakage into Telegram panel!
    env.LLM_USAGE_DB.sqlite.prepare("INSERT OR IGNORE INTO bot_managers(user_id, granted_by, created_at) VALUES ('999888', '101', ?)").run(Date.now());
    env.LLM_USAGE_DB.sqlite.prepare("INSERT INTO bot_ai_settings(scope_id, ai_enabled) VALUES ('777666', 1)").run();
    const rec = createRecorder();
    const handler = createHandler({ fetch: rec.fetcher });

    // Owner opens /panel in DM
    await handler(postUpdate({
      update_id: 1,
      message: { message_id: 10, from: { id: 1001, is_bot: false }, chat: { id: 1001, type: "private" }, text: "/panel" },
    }), env, ctx);
    const root = rec.lastView();
    expect(root.text).toContain("Bảng Quản Lý Telegram");
    const rootBtns = rec.allButtons(root);
    expect(rootBtns.some(b => b.web_app?.url === "https://worker.test/telegram/app")).toBe(true);
    expect(rootBtns.filter(b => b.callback_data).every(b => Buffer.byteLength(b.callback_data, "utf8") <= 64)).toBe(true);

    // Visit every single one of the 6 Telegram-only tabs via editMessageText
    for (const tab of ["ov", "mg", "sv", "po", "au", "bc"]) {
      await handler(postUpdate({
        update_id: 2,
        callback_query: {
          id: `cb-${tab}`,
          from: { id: 1001, is_bot: false },
          message: { message_id: 501, chat: { id: 1001, type: "private" } },
          data: `tgp:tab:${tab}`,
        },
      }), env, ctx);
      const view = rec.lastView();
      expect(view.text.length).toBeGreaterThan(20);
      expect(view.text).not.toContain("999888");
      expect(view.text).not.toContain("777666");
      expect(rec.allButtons(view).filter(b => b.callback_data).every(b => Buffer.byteLength(b.callback_data, "utf8") <= 64)).toBe(true);
    }

    // Open Manager Detail -> click Observer preset -> confirm 120s
    await handler(postUpdate({
      update_id: 3,
      callback_query: {
        id: "cb-mg",
        from: { id: 1001, is_bot: false },
        message: { message_id: 501, chat: { id: 1001, type: "private" } },
        data: "tgp:mp:tg:2002:o",
      },
    }), env, ctx);
    const confirmPreset = rec.allButtons(rec.lastView()).find(b => b.callback_data?.startsWith("tgp:ac:"));
    expect(confirmPreset).toBeTruthy();
    // Not mutated before confirm
    expect((await getManagerProfile(env.LLM_USAGE_DB, "tg:2002")).preset).toBe("moderator");

    await handler(postUpdate({
      update_id: 4,
      callback_query: {
        id: "cb-mg-c",
        from: { id: 1001, is_bot: false },
        message: { message_id: 501, chat: { id: 1001, type: "private" } },
        data: confirmPreset.callback_data,
      },
    }), env, ctx);
    expect((await getManagerProfile(env.LLM_USAGE_DB, "tg:2002")).preset).toBe("observer");

    // Toggle individual capability #3 (manage_guild_ai) on -> confirm
    await handler(postUpdate({
      update_id: 5,
      callback_query: {
        id: "cb-cap",
        from: { id: 1001, is_bot: false },
        message: { message_id: 501, chat: { id: 1001, type: "private" } },
        data: "tgp:mc:tg:2002:3",
      },
    }), env, ctx);
    const confirmCap = rec.allButtons(rec.lastView()).find(b => b.callback_data?.startsWith("tgp:ac:"));
    await handler(postUpdate({
      update_id: 6,
      callback_query: {
        id: "cb-cap-c",
        from: { id: 1001, is_bot: false },
        message: { message_id: 501, chat: { id: 1001, type: "private" } },
        data: confirmCap.callback_data,
      },
    }), env, ctx);
    expect(await hasCapability(env, env.LLM_USAGE_DB, "tg:2002", "manage_guild_ai")).toBe(true);

    // Owner locks global ceiling on cap #3 (manage_guild_ai) -> immediately disables it for Manager!
    await handler(postUpdate({
      update_id: 7,
      callback_query: {
        id: "cb-ceil",
        from: { id: 1001, is_bot: false },
        message: { message_id: 501, chat: { id: 1001, type: "private" } },
        data: "tgp:cs:3",
      },
    }), env, ctx);
    const confirmCeil = rec.allButtons(rec.lastView()).find(b => b.callback_data?.startsWith("tgp:ac:"));
    await handler(postUpdate({
      update_id: 8,
      callback_query: {
        id: "cb-ceil-c",
        from: { id: 1001, is_bot: false },
        message: { message_id: 501, chat: { id: 1001, type: "private" } },
        data: confirmCeil.callback_data,
      },
    }), env, ctx);
    expect(await hasCapability(env, env.LLM_USAGE_DB, "tg:2002", "manage_guild_ai")).toBe(false);

    // /setscope tg:2002 tg:-100555 -> confirm
    await handler(postUpdate({
      update_id: 9,
      message: { message_id: 11, from: { id: 1001, is_bot: false }, chat: { id: 1001, type: "private" }, text: "/setscope tg:2002 tg:-100555" },
    }), env, ctx);
    const confirmScope = rec.allButtons(rec.lastView()).find(b => b.callback_data?.startsWith("tgp:ac:"));
    await handler(postUpdate({
      update_id: 10,
      callback_query: {
        id: "cb-sc",
        from: { id: 1001, is_bot: false },
        message: { message_id: 505, chat: { id: 1001, type: "private" } },
        data: confirmScope.callback_data,
      },
    }), env, ctx);
    expect((await getManagerProfile(env.LLM_USAGE_DB, "tg:2002")).allowedScopes).toEqual(["tg:-100555"]);
  });

  it("blocks slash commands in Telegram groups via webhook while preserving DM /ai_control, /dashboard, and handleTgExtendedCommand RBAC/CAS controls", async () => {
    const env = makeEnv();
    seedTgManager(env, "2002", "custom", ["manage_guild_memory", "view_dashboard", "emergency_pause_global"], ["tg:-100555"]);
    const rec = createRecorder();
    const handler = createHandler({ fetch: rec.fetcher });

    // Group slash commands are silently ignored by the webhook (zero commands in group chats!)
    for (const [idx, cmd] of ["/settings", "/dashboard", "/clean 5", "/moderate mute 3003 15", "/kb list", "/draw cat"].entries()) {
      const res = await handler(postUpdate({
        update_id: 1 + idx,
        message: { message_id: 20 + idx, from: { id: 2002, is_bot: false }, chat: { id: -100555, type: "supergroup", title: "Nhóm Kỹ Thuật" }, text: cmd },
      }), env, ctx);
      expect(res.status).toBe(200);
    }
    expect(rec.calls).toHaveLength(0);
    expect(env.LLM_QUEUE.send).not.toHaveBeenCalled();

    // Underlying settings draft + CAS Save panel helper still enforces granular capabilities when invoked directly
    const { handleTgExtendedCommand } = await import("../src/telegram-panel");
    const sView = await handleTgExtendedCommand("settings", "", {
      env,
      userId: "2002",
      chatId: "-100555",
      scope: "tg:-100555",
      isDM: false,
      appOrigin: "https://worker.test",
      fetcher: rec.fetcher,
    });
    const btns = rec.allButtons({ reply_markup: sView?.replyMarkup });
    expect(btns.some(b => b.callback_data?.startsWith("tgset:a:"))).toBe(false); // no manage_guild_ai
    const memBtn = btns.find(b => b.callback_data?.startsWith("tgset:m:"));
    expect(memBtn).toBeTruthy();

    // Toggle Memory on -> Toggle Shared Context on -> Save via callback
    await handler(postUpdate({
      update_id: 10,
      callback_query: { id: "s1", from: { id: 2002, is_bot: false }, message: { message_id: 501, chat: { id: -100555, type: "supergroup" } }, data: memBtn.callback_data },
    }), env, ctx);
    const sharedBtn = rec.allButtons(rec.lastView()).find(b => b.callback_data?.startsWith("tgset:h:"));
    await handler(postUpdate({
      update_id: 11,
      callback_query: { id: "s2", from: { id: 2002, is_bot: false }, message: { message_id: 501, chat: { id: -100555, type: "supergroup" } }, data: sharedBtn.callback_data },
    }), env, ctx);
    const saveBtn = rec.allButtons(rec.lastView()).find(b => b.callback_data?.startsWith("tgset:s:"));
    await handler(postUpdate({
      update_id: 12,
      callback_query: { id: "s3", from: { id: 2002, is_bot: false }, message: { message_id: 501, chat: { id: -100555, type: "supergroup" } }, data: saveBtn.callback_data },
    }), env, ctx);

    const pol = await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "tg:-100555", channelId: "-100555", platform: "telegram" });
    expect(pol.memoryEnabled).toBe(true);
    expect(pol.sharedContextMode).toBe("reply_and_thread");

    // Out-of-scope group denied in panel helper
    const deniedView = await handleTgExtendedCommand("settings", "", {
      env,
      userId: "2002",
      chatId: "-100999",
      scope: "tg:-100999",
      isDM: false,
      appOrigin: "https://worker.test",
      fetcher: rec.fetcher,
    });
    expect(deniedView?.text).toContain("Chỉ Chủ bot");

    // /dashboard in DM is Owner-only (Manager uses /admin_panel for scoped groups)
    await handler(postUpdate({
      update_id: 13,
      message: { message_id: 22, from: { id: 2002, is_bot: false }, chat: { id: 2002, type: "private" }, text: "/dashboard" },
    }), env, ctx);
    expect(rec.lastView().text).toContain("chỉ dành cho Chủ bot");
    await handler(postUpdate({
      update_id: 18,
      message: { message_id: 24, from: { id: 1001, is_bot: false }, chat: { id: 1001, type: "private" }, text: "/dashboard" },
    }), env, ctx);
    expect(rec.lastView().text).toContain("Báo cáo Telegram 48 giờ");

    // /ai_control in DM: Manager with emergency_pause_global can pause Telegram ONLY, CANNOT resume, and Discord stays ON!
    await handler(postUpdate({
      update_id: 14,
      message: { message_id: 23, from: { id: 2002, is_bot: false }, chat: { id: 2002, type: "private" }, text: "/ai_control" },
    }), env, ctx);
    await handler(postUpdate({
      update_id: 15,
      callback_query: { id: "ai1", from: { id: 2002, is_bot: false }, message: { message_id: 506, chat: { id: 2002, type: "private" } }, data: "tgai:p" },
    }), env, ctx);
    const aiConfirm = rec.allButtons(rec.lastView()).find(b => b.callback_data?.startsWith("tgai:c:"));
    await handler(postUpdate({
      update_id: 16,
      callback_query: { id: "ai2", from: { id: 2002, is_bot: false }, message: { message_id: 506, chat: { id: 2002, type: "private" } }, data: aiConfirm.callback_data },
    }), env, ctx);
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { isDM: true, platform: "telegram" })).allowed).toBe(false);
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "333", platform: "discord" })).allowed).toBe(true);

    // Manager tries to resume -> blocked!
    await handler(postUpdate({
      update_id: 17,
      callback_query: { id: "ai3", from: { id: 2002, is_bot: false }, message: { message_id: 506, chat: { id: 2002, type: "private" } }, data: "tgai:r" },
    }), env, ctx);
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { isDM: true, platform: "telegram" })).allowed).toBe(false);
  });

  it("supports confirmed bot-only clean, dual-party confirmed moderate, DM /broadcast, and inline conversation forget button", async () => {
    const env = makeEnv();
    seedTgManager(env, "2002", "moderator", [...MANAGER_PRESETS.moderator], ["tg:-100555"]);
    env.LLM_USAGE_DB.sqlite.prepare("INSERT INTO bot_ai_settings(scope_id, ai_enabled, memory_enabled) VALUES ('tg:-100555', 1, 1)").run();
    // Seed 2 bot messages + 1 user message in ai_message_topics
    const now = Date.now();
    env.LLM_USAGE_DB.sqlite.prepare(
      "INSERT INTO ai_message_topics VALUES ('telegram','-100555','801','t1','800','bot',?), ('telegram','-100555','802','t1','800','3003',?), ('telegram','-100555','803','t1','800','bot',?)",
    ).run(now - 2000, now - 1000, now);

    const rec = createRecorder(async (url, body) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { id: 9999 } });
      if (url.endsWith("/getChatMember")) {
        if (body.user_id === 2002 || body.user_id === 9999) {
          return Response.json({ ok: true, result: { status: "administrator", can_restrict_members: true, can_delete_messages: true } });
        }
        return Response.json({ ok: true, result: { status: "member" } });
      }
      return null;
    });
    const handler = createHandler({ fetch: rec.fetcher });
    const { handleTgExtendedCommand } = await import("../src/telegram-panel");

    // 1. Confirmed clean 5 (panel helper + callback) -> deletes ONLY bot messages 801 & 803 (never user message 802!)
    const cleanView = await handleTgExtendedCommand("clean", "5", {
      env,
      userId: "2002",
      chatId: "-100555",
      scope: "tg:-100555",
      isDM: false,
      appOrigin: "https://worker.test",
      fetcher: rec.fetcher,
    });
    const cleanConfirm = rec.allButtons({ reply_markup: cleanView?.replyMarkup }).find(b => b.callback_data.startsWith("tgclean:c:"));
    await handler(postUpdate({
      update_id: 2,
      callback_query: { id: "cl1", from: { id: 2002, is_bot: false }, message: { message_id: 501, chat: { id: -100555, type: "supergroup" } }, data: cleanConfirm.callback_data },
    }), env, ctx);
    const deletedIds = rec.calls.filter(c => c.method === "deleteMessage").map(c => c.body.message_id).sort();
    expect(deletedIds).toEqual([801, 803]);

    // 2. Confirmed moderate mute 3003 15 (panel helper + callback) -> dual-party getChatMember + preview + confirm -> restrictChatMember + audit
    const modView = await handleTgExtendedCommand("moderate", "mute 3003 15", {
      env,
      userId: "2002",
      chatId: "-100555",
      scope: "tg:-100555",
      isDM: false,
      appOrigin: "https://worker.test",
      fetcher: rec.fetcher,
    });
    const modConfirm = rec.allButtons({ reply_markup: modView?.replyMarkup }).find(b => b.callback_data.startsWith("tgmod:c:"));
    expect(modConfirm).toBeTruthy();
    await handler(postUpdate({
      update_id: 4,
      callback_query: { id: "md1", from: { id: 2002, is_bot: false }, message: { message_id: 502, chat: { id: -100555, type: "supergroup" } }, data: modConfirm.callback_data },
    }), env, ctx);
    expect(rec.calls.some(c => c.method === "restrictChatMember" && c.body.user_id === 3003)).toBe(true);
    expect(env.LLM_USAGE_DB.sqlite.prepare("SELECT status FROM bot_guild_audit WHERE action = 'tg_mod_mute'").get().status).toBe("completed");

    // 3. Confirmed DM /broadcast tg:-100555 Xin chào (Manager allowed on tg:-100555, denied 'all')
    await handler(postUpdate({
      update_id: 5,
      message: { message_id: 32, from: { id: 2002, is_bot: false }, chat: { id: 2002, type: "private" }, text: "/broadcast all Hello" },
    }), env, ctx);
    expect(rec.lastView().text).toContain("Chỉ Chủ bot");

    await handler(postUpdate({
      update_id: 6,
      message: { message_id: 33, from: { id: 2002, is_bot: false }, chat: { id: 2002, type: "private" }, text: "/broadcast tg:-100555 Bảo trì xong" },
    }), env, ctx);
    const bcConfirm = rec.allButtons(rec.lastView()).find(b => b.callback_data?.startsWith("tga:ac:"));
    await handler(postUpdate({
      update_id: 7,
      callback_query: { id: "bc1", from: { id: 2002, is_bot: false }, message: { message_id: 503, chat: { id: 2002, type: "private" } }, data: bcConfirm.callback_data },
    }), env, ctx);
    expect(rec.calls.some(c => c.method === "sendMessage" && c.body.chat_id === "-100555" && c.body.text.includes("Bảo trì xong"))).toBe(true);

    // 4. Inline '🆕 Cuộc trò chuyện mới' button attached on memory-enabled Telegram AI answer & works on tap
    await handler(postUpdate({
      update_id: 8,
      message: { message_id: 34, from: { id: 1001, is_bot: false }, chat: { id: 1001, type: "private" }, text: "/memory on" },
    }), env, ctx);
    await handler(postUpdate({
      update_id: 9,
      message: { message_id: 35, from: { id: 1001, is_bot: false }, chat: { id: 1001, type: "private" }, text: "Ghi nhớ giúp mình" },
    }), env, ctx);
    const job = env.LLM_QUEUE.send.mock.calls[0][0];
    await handleLLMQueueMessage({ messages: [{ body: job, ack: vi.fn(), attempts: 1 }] }, env, ctx, {
      fetch: rec.fetcher,
      provider: { async complete() { return "Đã nhớ rồi nè!"; } },
      chunkDelayMs: 0,
    });
    const forgetBtn = rec.allButtons(rec.lastView()).find(b => b.callback_data?.startsWith("tgchat:f:"));
    expect(forgetBtn).toBeTruthy();
    await handler(postUpdate({
      update_id: 10,
      callback_query: { id: "fg1", from: { id: 1001, is_bot: false }, message: { message_id: 509, chat: { id: 1001, type: "private" } }, data: forgetBtn.callback_data },
    }), env, ctx);
    expect(rec.lastView().text).toContain("Đã xóa trí nhớ");
  });

  it("adds 👀 progress reaction on accepted Telegram messages, clears it after reply, and syncs multi-user shared group context via Reply-Chain", async () => {
    const env = makeEnv();
    env.LLM_USAGE_DB.sqlite.prepare(
      "INSERT INTO bot_ai_settings(scope_id, ai_enabled, memory_enabled, shared_context_mode) VALUES ('tg:-100555', 1, 1, 'reply_and_thread')",
    ).run();
    const rec = createRecorder();
    const handler = createHandler({ fetch: rec.fetcher });

    // User A asks in group -> triggers typing + 👀 reaction
    await handler(postUpdate({
      update_id: 100,
      message: {
        message_id: 700,
        from: { id: 3001, is_bot: false, first_name: "An" },
        chat: { id: -100555, type: "supergroup", title: "Nhóm Dev" },
        text: "Yuuka Dự án dùng Cloudflare D1 nhé",
      },
    }), env, ctx);

    const setReactCalls = () => rec.calls.filter(c => c.method === "setMessageReaction");
    expect(setReactCalls()).toEqual([
      expect.objectContaining({
        body: { chat_id: "-100555", message_id: 700, reaction: [{ type: "emoji", emoji: "👀" }] },
      }),
    ]);

    // Queue processes User A's job -> delivers reply & clears 👀 reaction (reaction: [])
    const jobA = env.LLM_QUEUE.send.mock.calls[0][0];
    await handleLLMQueueMessage({ messages: [{ body: jobA, ack: vi.fn(), attempts: 1 }] }, env, ctx, {
      fetch: rec.fetcher,
      provider: { async complete() { return "Ok mình đã ghi nhận dùng D1!"; } },
      chunkDelayMs: 0,
    });

    const clearCall = setReactCalls().at(-1);
    expect(clearCall.body).toEqual({ chat_id: "-100555", message_id: 700, reaction: [] });

    // Find bot's reply message_id recorded in ai_message_topics
    const botReplyId = rec.calls.find(c => c.method === "sendMessage" && c.body.chat_id === "-100555")
      ? String(500 + rec.calls.findIndex(c => c.method === "sendMessage" && c.body.chat_id === "-100555") + 1)
      : "503";

    // User B replies to Yuuka's answer -> inherits User A's topic_id & sees [u:3001 (An)] in history!
    await handler(postUpdate({
      update_id: 101,
      message: {
        message_id: 701,
        from: { id: 3002, is_bot: false, first_name: "Bình" },
        chat: { id: -100555, type: "supergroup", title: "Nhóm Dev" },
        reply_to_message: { message_id: Number(botReplyId), from: { id: 9999, is_bot: true, username: "yuukarine_ai_bot" } },
        text: "Vậy có cần thêm Redis không?",
      },
    }), env, ctx);

    const jobB = env.LLM_QUEUE.send.mock.calls[1][0];
    let seenHistory = [];
    await handleLLMQueueMessage({ messages: [{ body: jobB, ack: vi.fn(), attempts: 1 }] }, env, ctx, {
      fetch: rec.fetcher,
      provider: {
        async complete(req) {
          seenHistory = req.history ?? [];
          return "Không cần Redis khi đã có D1 nhé!";
        },
      },
      chunkDelayMs: 0,
    });

    expect(seenHistory.length).toBeGreaterThanOrEqual(2);
    expect(seenHistory[0].content).toContain("u:3001 (An)");
    expect(seenHistory[0].content).toContain("Cloudflare D1");
    expect(setReactCalls().at(-1).body).toEqual({ chat_id: "-100555", message_id: 701, reaction: [] });
  });
});
