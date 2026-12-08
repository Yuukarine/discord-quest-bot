import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveInPlaceMentions, sanitizeSpeakerName } from "../gateway/discord-gateway.mjs";
import { Conversations, formatSpeakerLabel } from "../src/conversations";
import { createHandler } from "../src/index";
import { handleLLMQueueMessage } from "../src/llm-queue";
import { signGatewayRequest } from "../src/gateway-auth";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const dbs = [];
const ctx = { waitUntil() {}, passThroughOnException() {} };
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

const GW_SECRET = "TEST-gateway-hmac-multiuser-context-9876543210";
const TG_SECRET = "tg-webhook-secret-multiuser-1234567890";

function makeEnv(overrides = {}) {
  const db = new SQLiteD1();
  dbs.push(db);
  return {
    BOT_OWNER_IDS: "1001",
    DISCORD_BOT_TOKEN: ["MTIzNDU2Nzg5MDEyMzQ1Njc4", "TEST01", "fixture_token_value"].join("."),
    GATEWAY_SHARED_SECRET: GW_SECRET,
    LLM_USAGE_DB: db,
    LLM_QUEUE: { send: vi.fn(async () => undefined) },
    LLM_API_KEY: "fixture-llm-key",
    LLM_MODEL: "fixture-model",
    TELEGRAM_BOT_TOKEN: ["123456789", "TEST_TG_BOT_TOKEN_FIXTURE"].join(":"),
    TELEGRAM_WEBHOOK_SECRET: TG_SECRET,
    TELEGRAM_OWNER_IDS: "1001",
    TELEGRAM_BOT_USERNAME: "YuukaTestBot",
    ...overrides,
  };
}

async function signedGatewayPost(payload, secret = GW_SECRET) {
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signGatewayRequest(secret, ts, body);
  return new Request("https://worker.test/gateway/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Gateway-Timestamp": ts,
      "X-Gateway-Signature": sig,
    },
    body,
  });
}

function tgPost(update) {
  return new Request("https://worker.test/telegram/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": TG_SECRET,
    },
    body: JSON.stringify(update),
  });
}

describe("Phase-1 multi-user context synchronization", () => {
  it("resolves in-place mentions cleanly without destroying grammar or allowing @everyone/@here spoofing", () => {
    const mentioned = new Map([
      ["2002", { id: "2002", displayName: "Minh [Dev]\nAdmin" }],
      ["2003", { id: "2003", username: "everyone" }],
      ["2004", { id: "2004", globalName: "here" }],
    ]);
    const cleaned = resolveInPlaceMentions(
      "<@9999> giải thích đoạn code của <@2002> và <@!2003> với <@2004> và <@2005> nhé",
      "9999",
      mentioned,
    );
    expect(cleaned).toBe("giải thích đoạn code của @Minh Dev Admin và @u:2003 với @u:2004 và @u:2005 nhé");
    expect(sanitizeSpeakerName("[Owner]\r\n<@1001>#bot")).toBe("Owner 1001 bot");
  });

  it("produces spoof-proof speaker labels bound to stable userId suffix", () => {
    expect(formatSpeakerLabel("9876543212001", "[Owner]\nFake")).toBe("u:2001 (Owner Fake)");
    expect(formatSpeakerLabel("9876543212001", "")).toBe("u:2001");
    expect(formatSpeakerLabel(undefined, "Alice")).toBeUndefined();
  });

  it("synchronizes User A and User B in a Discord Thread with spoof-proof speaker tags when shared_context_mode = reply_and_thread", async () => {
    const env = makeEnv();
    env.LLM_USAGE_DB.sqlite.prepare(
      "INSERT INTO bot_ai_settings(scope_id, ai_enabled, memory_enabled, shared_context_mode) VALUES ('333', 1, 1, 'reply_and_thread')",
    ).run();

    const discordFetch = vi.fn(async () => Response.json({ id: "8001" }));
    const handler = createHandler({ fetch: discordFetch });

    // User A asks inside Thread channel 777
    const resA = await handler(await signedGatewayPost({
      messageId: "5001",
      channelId: "777",
      guildId: "333",
      userId: "2001",
      speakerName: "Alice",
      isThread: true,
      prompt: "API auth bị lỗi 401",
    }), env, ctx);
    expect(resA.status).toBe(202);
    const jobA = env.LLM_QUEUE.send.mock.calls[0][0];
    expect(jobA.sharedTopic).toBe(true);

    const seenReqs = [];
    const provider = {
      async complete(req) {
        seenReqs.push(req);
        return seenReqs.length === 1 ? "Kiểm tra header Authorization." : "Đúng rồi, thêm Bearer prefix.";
      },
    };
    await handleLLMQueueMessage({ messages: [{ body: jobA, ack: vi.fn(), attempts: 1 }] }, env, ctx, {
      fetch: discordFetch,
      provider,
      chunkDelayMs: 0,
    });
    expect(seenReqs[0].prompt).toBe("[u:2001 (Alice)]: API auth bị lỗi 401");

    // User B asks in the SAME Thread channel 777 -> receives User A's tagged turn!
    const resB = await handler(await signedGatewayPost({
      messageId: "5002",
      channelId: "777",
      guildId: "333",
      userId: "2002",
      speakerName: "Bob",
      isThread: true,
      prompt: "Mình đã thêm Bearer rồi mà vẫn lỗi",
    }), env, ctx);
    expect(resB.status).toBe(202);
    const jobB = env.LLM_QUEUE.send.mock.calls[1][0];
    await handleLLMQueueMessage({ messages: [{ body: jobB, ack: vi.fn(), attempts: 1 }] }, env, ctx, {
      fetch: discordFetch,
      provider,
      chunkDelayMs: 0,
    });

    expect(seenReqs[1].prompt).toBe("[u:2002 (Bob)]: Mình đã thêm Bearer rồi mà vẫn lỗi");
    expect(seenReqs[1].history).toEqual([
      { role: "user", content: "[u:2001 (Alice)]: API auth bị lỗi 401" },
      { role: "assistant", content: "Kiểm tra header Authorization." },
    ]);
  });

  it("links User B replying to Bot's last chunk via durable D1 Reply-Chain Graph (survives restarts & indexes only first+last chunks)", async () => {
    const env = makeEnv();
    env.LLM_USAGE_DB.sqlite.prepare(
      "INSERT INTO bot_ai_settings(scope_id, ai_enabled, memory_enabled, shared_context_mode) VALUES ('333', 1, 1, 'reply_and_thread')",
    ).run();

    let nextBotMsgId = 9001;
    const discordFetch = vi.fn(async (url, init) => {
      if (String(url).includes("/reactions/")) return new Response(null, { status: 204 });
      if (init?.method === "POST") return Response.json({ id: String(nextBotMsgId++) });
      return new Response(null, { status: 200 });
    });
    const handler = createHandler({ fetch: discordFetch });

    // User A asks in a regular guild channel (not a thread)
    await handler(await signedGatewayPost({
      messageId: "6001",
      channelId: "555",
      guildId: "333",
      userId: "2001",
      speakerName: "Alice",
      prompt: "Tóm tắt Docker compose giúp mình",
    }), env, ctx);
    const jobA = env.LLM_QUEUE.send.mock.calls[0][0];

    // Bot streams a 3-chunk response -> bot message IDs 9001 (first), 9002 (middle), 9003 (last)
    const providerA = {
      async complete() { return ""; },
      async stream(_req, hooks) {
        await hooks.onDelta("Phần 1 dài để tách chunk.\n\n");
        await hooks.onDelta("Phần 2 ở giữa cũng dài.\n\n");
        await hooks.onDelta("Phần 3 cuối cùng nè.");
        return { emittedChars: 90, streamed: true };
      },
    };
    await handleLLMQueueMessage({ messages: [{ body: jobA, ack: vi.fn(), attempts: 1 }] }, env, ctx, {
      fetch: discordFetch,
      provider: providerA,
      streamChunkerOptions: { limit: 35, firstFlushMinChars: 10, minChars: 10, maxChars: 35 },
      chunkDelayMs: 0,
    });

    // Verify lightweight indexing: user message 6001 + first bot chunk 9001 + last bot chunk indexed, middle chunks NOT indexed!
    const lastBotMsgId = String(nextBotMsgId - 1);
    const topicRows = env.LLM_USAGE_DB.sqlite.prepare(
      "SELECT message_id, speaker_id FROM ai_message_topics WHERE channel_id = '555' ORDER BY message_id",
    ).all();
    const indexedIds = topicRows.map(r => r.message_id);
    expect(indexedIds).toEqual(["6001", "9001", lastBotMsgId]);
    expect(indexedIds).not.toContain("9002");

    // User B replies directly to bot's LAST chunk -> fresh handler/Conversations instance resolves exact same topic!
    await handler(await signedGatewayPost({
      messageId: "6002",
      channelId: "555",
      guildId: "333",
      userId: "2002",
      speakerName: "Bob",
      replyToMessageId: lastBotMsgId,
      prompt: "Còn phần volume thì sao?",
    }), env, ctx);
    const jobB = env.LLM_QUEUE.send.mock.calls[1][0];
    const reqsB = [];
    const providerB = {
      async complete(req) { reqsB.push(req); return "Dùng named volumes."; },
    };
    await handleLLMQueueMessage({ messages: [{ body: jobB, ack: vi.fn(), attempts: 1 }] }, env, ctx, {
      fetch: discordFetch,
      provider: providerB,
      chunkDelayMs: 0,
    });

    expect(reqsB[0].history).toHaveLength(2);
    expect(reqsB[0].history[0].content).toBe("[u:2001 (Alice)]: Tóm tắt Docker compose giúp mình");
    expect(reqsB[0].prompt).toBe("[u:2002 (Bob)]: Còn phần volume thì sao?");
  });

  it("keeps users strictly isolated when shared_context_mode = off and in DMs", async () => {
    const env = makeEnv();
    env.LLM_USAGE_DB.sqlite.prepare(
      "INSERT INTO bot_ai_settings(scope_id, ai_enabled, memory_enabled, shared_context_mode) VALUES ('333', 1, 1, 'off')",
    ).run();

    const store = new Conversations(env.LLM_USAGE_DB);
    const bA = await store.binding({ platform: "discord", guildId: "333", channelId: "777", isThread: true, userId: "2001", messageId: "1" }, true, "off");
    const bB = await store.binding({ platform: "discord", guildId: "333", channelId: "777", isThread: true, userId: "2002", messageId: "2", replyToMessageId: "1" }, true, "off");
    expect(bA.shared).toBe(false);
    expect(bB.shared).toBe(false);
    expect(bA.sessionKey).not.toBe(bB.sessionKey);

    const dmA = await store.binding({ platform: "discord", channelId: "888", isDM: true, userId: "2001", messageId: "3" }, true, "reply_and_thread");
    const dmB = await store.binding({ platform: "discord", channelId: "888", isDM: true, userId: "2002", messageId: "4", replyToMessageId: "3" }, true, "reply_and_thread");
    expect(dmA.shared).toBe(false);
    expect(dmB.shared).toBe(false);
    expect(dmA.sessionKey).not.toBe(dmB.sessionKey);
  });

  it("supports Telegram Forum Topic shared context and forwards message_thread_id on replies", async () => {
    const env = makeEnv();
    env.LLM_USAGE_DB.sqlite.prepare(
      "INSERT INTO bot_ai_settings(scope_id, ai_enabled, memory_enabled, shared_context_mode) VALUES ('tg:-100555', 1, 1, 'reply_and_thread')",
    ).run();

    const tgCalls = [];
    const tgFetch = vi.fn(async (url, init) => {
      tgCalls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
      return Response.json({ ok: true, result: { message_id: 700 + tgCalls.length } });
    });
    const handler = createHandler({ fetch: tgFetch });

    // User A in Telegram Forum Topic 42 (wake-word without tag/reply)
    await handler(tgPost({
      update_id: 1,
      message: {
        message_id: 101,
        message_thread_id: 42,
        from: { id: 3001, is_bot: false, first_name: "Lan" },
        chat: { id: -100555, type: "supergroup" },
        text: "Yuuka Lỗi nginx 502",
      },
    }), env, ctx);
    const jobA = env.LLM_QUEUE.send.mock.calls[0][0];
    expect(jobA).toMatchObject({ platform: "telegram", threadId: "42", sharedTopic: true, speakerName: "Lan" });

    const seen = [];
    const provider = {
      async complete(req) { seen.push(req); return "Kiểm tra upstream port."; },
    };
    await handleLLMQueueMessage({ messages: [{ body: jobA, ack: vi.fn(), attempts: 1 }] }, env, ctx, {
      fetch: tgFetch,
      provider,
      chunkDelayMs: 0,
    });
    expect(tgCalls.filter(c => c.url.endsWith("/sendMessage")).at(-1).body.message_thread_id).toBe(42);

    // User B in same Forum Topic 42 -> inherits User A's context
    await handler(tgPost({
      update_id: 2,
      message: {
        message_id: 102,
        message_thread_id: 42,
        from: { id: 3002, is_bot: false, first_name: "Nam" },
        chat: { id: -100555, type: "supergroup" },
        text: "Yuuka Upstream đang chạy port 8080",
      },
    }), env, ctx);
    const jobB = env.LLM_QUEUE.send.mock.calls[1][0];
    await handleLLMQueueMessage({ messages: [{ body: jobB, ack: vi.fn(), attempts: 1 }] }, env, ctx, {
      fetch: tgFetch,
      provider,
      chunkDelayMs: 0,
    });
    expect(seen[1].history).toEqual([
      { role: "user", content: "[u:3001 (Lan)]: Lỗi nginx 502" },
      { role: "assistant", content: "Kiểm tra upstream port." },
    ]);
  });

  it("enforces per-guild vision_enabled = 0 and code_file_enabled = 0 switches", async () => {
    const env = makeEnv();
    env.LLM_USAGE_DB.sqlite.prepare(
      "INSERT INTO bot_ai_settings(scope_id, ai_enabled, memory_enabled, vision_enabled, code_file_enabled) VALUES ('333', 1, 0, 0, 0)",
    ).run();
    const { RequestBudget } = await import("../src/request-budget");
    await new RequestBudget(env.LLM_USAGE_DB).admit("rk-feat-off", "333");

    const calls = [];
    const fetcher = vi.fn(async (url, init) => {
      calls.push({ url: String(url), isForm: init?.body instanceof FormData, body: init?.body });
      return Response.json({ id: "8888" });
    });

    const longJs = Array.from({ length: 30 }, (_, i) => `console.log(${i});`).join("\n");
    const seen = [];
    const provider = {
      async complete(req) {
        seen.push(req);
        return `Đây là code:\n\`\`\`js\n${longJs}\n\`\`\``;
      },
    };

    await handleLLMQueueMessage({
      messages: [{
        body: {
          platform: "discord",
          requestKey: "rk-feat-off",
          prompt: "Xem ảnh và viết code",
          guildId: "333",
          channelId: "555",
          userId: "2001",
          images: [{ url: "https://cdn.discordapp.com/attachments/1/2/a.png", mimeType: "image/png" }],
        },
        ack: vi.fn(),
        attempts: 1,
      }],
    }, env, ctx, { fetch: fetcher, provider, chunkDelayMs: 0 });

    // Vision disabled -> image URL was NOT fetched and req.images is undefined
    expect(calls.some(c => c.url.includes("cdn.discordapp.com"))).toBe(false);
    expect(seen[0].images).toBeUndefined();
    expect(seen[0].prompt).toContain("tắt");
    // Code-as-file disabled -> sent as JSON text, NOT FormData file attachment
    expect(calls.every(c => !c.isForm)).toBe(true);
  });
});
