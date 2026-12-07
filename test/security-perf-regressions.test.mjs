import { afterEach, describe, expect, it, vi } from "vitest";
import { APIProvider, validateBaseURL } from "../src/api-provider";
import { Conversations } from "../src/conversations";
import { chunkNonce } from "../src/discord-rest";
import { createHandler } from "../src/index";
import { handleLLMQueueMessage } from "../src/llm-queue";
import { RequestBudget } from "../src/request-budget";
import { redactSecrets } from "../src/safety";
import { DiscordStreamChunker } from "../src/stream-chunker";
import { startGateway } from "../gateway/discord-gateway.mjs";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const dbs = [];
const ctx = { waitUntil() {}, passThroughOnException() {} };
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

describe("security and performance audit regressions", () => {
  it("S8: rejects private/loopback LLM_BASE_URL and STAGING_WORKER_URL hosts", () => {
    for (const bad of [
      "https://127.0.0.1/v1",
      "https://localhost/v1",
      "https://169.254.169.254/v1",
      "https://10.0.0.1/v1",
      "https://192.168.1.5/v1",
      "https://172.16.0.1/v1",
      "https://[::1]/v1",
    ]) {
      expect(() => validateBaseURL(bad)).toThrow("public HTTPS URL");
      expect(() => startGateway({
        DISCORD_BOT_TOKEN: "tok",
        DISCORD_BOT_USER_ID: "123",
        STAGING_WORKER_URL: bad,
        GATEWAY_SHARED_SECRET: "TEST-gateway-hmac-7ea64b9ff08b42d6a3d952",
        GATEWAY_VALIDATE_ONLY: "1",
      })).toThrow("STAGING_WORKER_URL must be HTTPS");
    }
  });

  it("S3 & S6: redacts Discord/Telegram tokens, preserves 19-digit snowflake nonce uniqueness, and keeps timed flush holdback", () => {
    const fakeDiscord = ["MTIzNDU2Nzg5MDEyMzQ1Njc4", "Gh1234", "abcdefghijklmnopqrstuvwxyz123456"].join(".");
    const fakeTelegram = ["123456789", "AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPP123"].join(":");
    const out = redactSecrets(`d=${fakeDiscord} t=${fakeTelegram}`, {
      TELEGRAM_BOT_TOKEN: fakeTelegram,
      TELEGRAM_WEBHOOK_SECRET: "secret-hook-value-1234567890",
    });
    expect(out).not.toContain(fakeDiscord);
    expect(out).not.toContain(fakeTelegram);
    expect(out).toBe("d=[REDACTED] t=[REDACTED]");

    const n1 = chunkNonce("1234567890123456789", 0);
    const n2 = chunkNonce("1234567890123456780", 0);
    expect(n1).not.toBe(n2);
    expect(n1.length).toBeLessThanOrEqual(25);

    let now = 0;
    const chunker = new DiscordStreamChunker({
      limit: 2000,
      minTimedFlushChars: 100,
      flushIntervalMs: 1000,
      holdbackChars: 40,
      now: () => now,
    });
    chunker.push("Hello world. ".repeat(12) + "sk-1234567890abcdef1234");
    now = 5000;
    const res = chunker.push("56");
    expect(res.chunks).toHaveLength(1);
    expect(res.chunks[0]).not.toContain("sk-1234");
  });

  it("S4: aborts SSE immediately on mid-stream refusal or content_filter without emitting subsequent deltas", async () => {
    const encoder = new TextEncoder();
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Bắt đầu " } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { refusal: "Policy violation" }, finish_reason: "content_filter" }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "SHOULD_NOT_EMIT" } }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const fetcher = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    }), { headers: { "Content-Type": "text/event-stream" } }));
    const provider = new APIProvider({ LLM_API_KEY: "key", LLM_MODEL: "m" }, fetcher);
    const emitted = [];
    await expect(provider.stream({ prompt: "hi" }, {
      onDelta: async (d) => { emitted.push(d); },
    })).rejects.toThrow("LLM safety refusal");
    expect(emitted.join("")).toBe("Bắt đầu ");
    expect(emitted.join("")).not.toContain("SHOULD_NOT_EMIT");
  });

  it("S2: abandons non-gateway job when LLM_QUEUE.send fails and abandons lock-exhausted queue jobs at attempt >= 13", async () => {
    const db = new SQLiteD1();
    dbs.push(db);
    const env = {
      LLM_USAGE_DB: db,
      LLM_QUEUE: { send: vi.fn(async () => { throw new Error("queue down"); }) },
      LLM_API_KEY: "key",
      LLM_MODEL: "m",
      DISCORD_PUBLIC_KEY: "0".repeat(64),
    };
    const handler = createHandler({ verify: async () => true });
    const req = new Request("https://worker.test/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: 2,
        id: "777",
        application_id: "111",
        token: "tok",
        guild_id: "333",
        channel_id: "444",
        member: { user: { id: "555" } },
        data: { name: "ask", options: [{ name: "prompt", value: "hi" }] },
      }),
    });
    const res = await handler(req, env, ctx);
    expect(res.status).toBe(200);
    const jobRow = db.sqlite.prepare("SELECT status, outcome FROM ai_jobs").get();
    expect(jobRow).toEqual({ status: "completed", outcome: "delivery_exhausted" });

    // Lock-exhausted queue job at attempt 13 abandons cleanly instead of deadlocking forever
    const budget = new RequestBudget(db);
    const conversations = new Conversations(db);
    await budget.admit("locked-job", "333", false, new Date(), { sessionKey: "sess-1", epoch: null });
    await conversations.lock("sess-1", "other-holder");
    const ack = vi.fn();
    const retry = vi.fn();
    await handleLLMQueueMessage(
      { messages: [{ body: { requestKey: "locked-job", prompt: "hi", guildId: "333", channelId: "444", userId: "555" }, ack, retry, attempts: 13 }] },
      env,
      {},
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect((await budget.get("locked-job"))?.outcome).toBe("delivery_exhausted");
  });

  it("S7: /forget and budget.abandon() wipe all chunk contents from ai_job_chunks", async () => {
    const db = new SQLiteD1();
    dbs.push(db);
    const budget = new RequestBudget(db);
    const conversations = new Conversations(db);
    await budget.admit("wipe-1", "333", false, new Date(), { sessionKey: "sess-wipe", epoch: 1 });
    await budget.recordChunk("wipe-1", 0, "sensitive-chunk-body", true);
    await budget.markChunkSent("wipe-1", 0, "msg-1");
    await conversations.forget("sess-wipe");
    expect(db.sqlite.prepare("SELECT content FROM ai_job_chunks WHERE request_key = 'wipe-1'").get().content).toBe("");

    await budget.admit("wipe-2", "333");
    await budget.recordChunk("wipe-2", 0, "another-sensitive-chunk", true);
    await budget.markChunkSent("wipe-2", 0, "msg-2");
    await budget.abandon("wipe-2");
    expect(db.sqlite.prepare("SELECT content FROM ai_job_chunks WHERE request_key = 'wipe-2'").get().content).toBe("");
  });

  it("S1/P0: /ready executes in a single D1 batch call", async () => {
    const db = new SQLiteD1();
    dbs.push(db);
    const batchSpy = vi.spyOn(db, "batch");
    const env = {
      LLM_USAGE_DB: db,
      LLM_QUEUE: { send: vi.fn() },
      LLM_API_KEY: "key",
      LLM_MODEL: "m",
    };
    const handler = createHandler();
    const res = await handler(new Request("https://worker.test/ready"), env, ctx);
    expect(res.status).toBe(200);
    expect(batchSpy).toHaveBeenCalledTimes(1);
  });
});
