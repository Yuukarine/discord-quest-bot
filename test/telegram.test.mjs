import { afterEach, describe, expect, it, vi } from "vitest";
import { createHandler } from "../src/index";
import { handleLLMQueueMessage } from "../src/llm-queue";
import { RequestBudget } from "../src/request-budget";
import { telegramUserTier } from "../src/telegram";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const dbs = [];
const ctx = { waitUntil() {}, passThroughOnException() {} };
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

const SECRET = "tg-webhook-secret-9f8e7d6c5b4a3210";
const makeEnv = (overrides = {}) => {
  const db = new SQLiteD1();
  dbs.push(db);
  return {
    LLM_USAGE_DB: db,
    LLM_QUEUE: { send: vi.fn(async () => undefined) },
    LLM_API_KEY: "fixture-llm-key",
    LLM_MODEL: "fixture-model",
    TELEGRAM_BOT_TOKEN: ["123456789", "TEST_TG_BOT_TOKEN_FIXTURE"].join(":"),
    TELEGRAM_WEBHOOK_SECRET: SECRET,
    TELEGRAM_OWNER_IDS: "1001",
    TELEGRAM_BOT_USERNAME: "YuukaTestBot",
    ...overrides,
  };
};

const tgPost = (update, secret = SECRET) => new Request("https://worker.test/telegram/webhook", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    ...(secret ? { "X-Telegram-Bot-Api-Secret-Token": secret } : {}),
  },
  body: JSON.stringify(update),
});

describe("parallel Telegram bot adapter", () => {
  it("stays dormant (503) when Telegram token/secret are unset and rejects bad secret (401)", async () => {
    const unconfigured = makeEnv({ TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_WEBHOOK_SECRET: undefined });
    const handler = createHandler();
    expect((await handler(tgPost({ update_id: 1 }), unconfigured, ctx)).status).toBe(503);

    const configured = makeEnv();
    expect((await handler(tgPost({ update_id: 1 }, "wrong-secret-1234567890"), configured, ctx)).status).toBe(401);
    expect((await handler(tgPost({ update_id: 1 }, null), configured, ctx)).status).toBe(401);
  });

  it("enforces owner/manager/user RBAC, blocks regular user DMs, and supports owner DM inline grant/revoke confirmation", async () => {
    const env = makeEnv();
    const sent = [];
    const fetcher = vi.fn(async (url, init) => {
      sent.push({ url: String(url), body: init?.body instanceof FormData ? init.body : JSON.parse(String(init?.body ?? "{}")) });
      return Response.json({ ok: true, result: { message_id: 77 } });
    });
    const handler = createHandler({ fetch: fetcher });

    // Non-owner/non-manager DM is rejected without queueing AI
    const userDmRes = await handler(tgPost({
      update_id: 1,
      message: { message_id: 10, from: { id: 3003, is_bot: false }, chat: { id: 3003, type: "private" }, text: "hello" },
    }), env, ctx);
    expect(userDmRes.status).toBe(200);
    expect(env.LLM_QUEUE.send).not.toHaveBeenCalled();
    expect(sent.at(-1).body.text).toContain("DM chỉ dành cho chủ bot");

    // Owner DM /grant 2002 opens inline confirmation button (does not grant until confirmed)
    await handler(tgPost({
      update_id: 2,
      message: { message_id: 11, from: { id: 1001, is_bot: false }, chat: { id: 1001, type: "private" }, text: "/grant 2002" },
    }), env, ctx);
    expect(await telegramUserTier(env, env.LLM_USAGE_DB, "2002")).toBe("user");
    const confirmData = sent.at(-1).body.reply_markup.inline_keyboard[0][0].callback_data;
    expect(confirmData).toMatch(/^tgpanel:confirm:[0-9a-f]{32}$/);

    // Clicking Confirm in owner DM grants manager role and records audit row
    await handler(tgPost({
      update_id: 3,
      callback_query: {
        id: "cb-1",
        from: { id: 1001, is_bot: false },
        message: { chat: { id: 1001, type: "private" } },
        data: confirmData,
      },
    }), env, ctx);
    expect(await telegramUserTier(env, env.LLM_USAGE_DB, "2002")).toBe("manager");
    const audit = env.LLM_USAGE_DB.sqlite.prepare("SELECT actor_id, action, target_id FROM bot_admin_audit").all();
    expect(audit).toEqual([{ actor_id: "tg:1001", action: "grant_manager", target_id: "tg:2002" }]);

    // Appointed manager can now DM and enqueue AI without charging group quota
    await handler(tgPost({
      update_id: 4,
      message: { message_id: 12, from: { id: 2002, is_bot: false }, chat: { id: 2002, type: "private" }, text: "Chào Yuuka" },
    }), env, ctx);
    expect(env.LLM_QUEUE.send).toHaveBeenCalledOnce();
    expect(env.LLM_QUEUE.send.mock.calls[0][0]).toMatchObject({
      platform: "telegram",
      isDM: true,
      userId: "2002",
      channelId: "2002",
      prompt: "Chào Yuuka",
    });
  });

  it("enforces 2000/day Telegram group quota, extracts photos, and delivers streamed text + code sendDocument", async () => {
    const env = makeEnv();
    const budget = new RequestBudget(env.LLM_USAGE_DB);
    const groupScope = "tg:-100555";
    for (let i = 0; i < 1999; i++) await budget.admit(`tg-fill-${i}`, groupScope);

    const calls = [];
    const fetcher = vi.fn(async (url, init) => {
      calls.push({ url: String(url), body: init?.body });
      return Response.json({ ok: true, result: { message_id: 88 } });
    });
    const handler = createHandler({ fetch: fetcher });

    // Request 2000 with photo succeeds via @mention and enqueues telegram job with photo ref
    await handler(tgPost({
      update_id: 10,
      message: {
        message_id: 20,
        from: { id: 3003, is_bot: false },
        chat: { id: -100555, type: "supergroup" },
        caption: "@YuukaTestBot xem ảnh này",
        photo: [{ file_id: "AgACAgUAAxkBAA11111111", file_size: 5000 }],
      },
    }), env, ctx);
    expect(env.LLM_QUEUE.send).toHaveBeenCalledOnce();
    const job = env.LLM_QUEUE.send.mock.calls[0][0];
    expect(job).toMatchObject({
      platform: "telegram",
      guildId: groupScope,
      channelId: "-100555",
      images: [{ telegramFileId: "AgACAgUAAxkBAA11111111", mimeType: "image/jpeg" }],
    });

    // Request 2001 from regular user via "Yuuka ..." wake-word is rejected at 2.000 limit
    await handler(tgPost({
      update_id: 11,
      message: {
        message_id: 21,
        from: { id: 3003, is_bot: false },
        chat: { id: -100555, type: "supergroup" },
        text: "Yuuka quá hạn",
      },
    }), env, ctx);
    expect(env.LLM_QUEUE.send).toHaveBeenCalledOnce();
    expect(JSON.parse(String(calls.at(-1).body)).text).toContain("2.000");

    // Queue consumer delivers Telegram text + sendDocument for long code block
    const longPy = Array.from({ length: 28 }, (_, i) => `print(${i})`).join("\n");
    const tgCalls = [];
    const queueFetch = vi.fn(async (url, init) => {
      const s = String(url);
      if (s.includes("/getFile?")) return Response.json({ ok: true, result: { file_path: "photos/p.jpg", file_size: 16 } });
      if (s.includes("/file/bot")) return new Response(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), { headers: { "Content-Type": "image/jpeg" } });
      tgCalls.push({ url: s, body: init?.body });
      return Response.json({ ok: true, result: { message_id: 99 } });
    });
    const provider = {
      async complete() { return ""; },
      async stream(req, hooks) {
        expect(req.images).toHaveLength(1);
        await hooks.onDelta(`Code nè:\n\`\`\`python\n${longPy}\n\`\`\`\nXong!`);
        return { emittedChars: 300, streamed: true };
      },
    };
    const ack = vi.fn();
    await handleLLMQueueMessage({ messages: [{ body: job, ack, attempts: 1 }] }, env, {}, { fetch: queueFetch, provider, chunkDelayMs: 0 });
    expect(ack).toHaveBeenCalledOnce();
    expect(tgCalls.some(c => c.url.endsWith("/sendMessage"))).toBe(true);
    const docCall = tgCalls.find(c => c.url.endsWith("/sendDocument"));
    expect(docCall).toBeDefined();
    expect(docCall.body instanceof FormData).toBe(true);
    expect(await docCall.body.get("document").text()).toContain("print(27)");
  });

  it("ignores retired clutter commands (/start, /help, /ask, /ping, /profile) and registers streamlined commands/webhook via HMAC /telegram/setup", async () => {
    const gwSecret = "TEST-gateway-hmac-tg-setup-98765432101234";
    const env = makeEnv({ GATEWAY_SHARED_SECRET: gwSecret });
    const calls = [];
    const fetcher = vi.fn(async (url, init) => {
      const s = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ url: s, body });
      if (s.endsWith("/getMe")) return Response.json({ ok: true, result: { id: 9048640968, username: "yuukarine_ai_bot", first_name: "Yuuka AI", can_join_groups: true, can_read_all_group_messages: false } });
      if (s.endsWith("/getWebhookInfo")) return Response.json({ ok: true, result: { url: "https://worker.test/telegram/webhook", pending_update_count: 0, allowed_updates: ["message", "callback_query"] } });
      return Response.json({ ok: true, result: { message_id: 55 } });
    });
    const handler = createHandler({ fetch: fetcher });

    // Retired clutter commands produce no self-intro reply and never enqueue LLM jobs
    for (const [idx, cmd] of ["/start", "/help", "/ask test", "/ping", "/profile"].entries()) {
      const res = await handler(tgPost({
        update_id: 20 + idx,
        message: { message_id: 40 + idx, from: { id: 1001, is_bot: false }, chat: { id: 1001, type: "private" }, text: cmd },
      }), env, ctx);
      expect(res.status).toBe(200);
    }
    expect(env.LLM_QUEUE.send).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);

    // Unsigned /telegram/setup is rejected (401)
    const unauth = await handler(new Request("https://worker.test/telegram/setup", { method: "POST", body: "{}" }), env, ctx);
    expect(unauth.status).toBe(401);

    // Signed /telegram/setup configures concise description, 14 streamlined commands, and webhook
    const { signGatewayRequest } = await import("../src/gateway-auth");
    const setupBody = JSON.stringify({ kind: "telegram_setup" });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signGatewayRequest(gwSecret, ts, setupBody);
    const setupRes = await handler(new Request("https://worker.test/telegram/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gateway-Timestamp": ts, "X-Gateway-Signature": sig },
      body: setupBody,
    }), env, ctx);
    expect(setupRes.status).toBe(200);
    const setupJson = await setupRes.json();
    expect(setupJson.ok).toBe(true);
    expect(setupJson.bot.username).toBe("yuukarine_ai_bot");
    expect(setupJson.commands_registered).toBe(7);
    expect(calls.some(c => c.url.endsWith("/deleteMyCommands") && c.body?.scope?.type === "all_group_chats")).toBe(true);
    expect(calls.some(c => c.url.endsWith("/setMyCommands") && c.body?.scope?.type === "all_private_chats" && c.body.commands.length === 7)).toBe(true);
    expect(calls.some(c => c.url.endsWith("/setWebhook") && c.body.secret_token === SECRET)).toBe(true);
  });
});
