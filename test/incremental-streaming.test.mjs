import { afterEach, describe, expect, it, vi } from "vitest";
import { APIProvider, MAX_RESPONSE_BYTES, MAX_SSE_LINE_BYTES } from "../src/api-provider";
import { Conversations, conversationKey } from "../src/conversations";
import { chunkNonce } from "../src/discord-rest";
import { failureDetails } from "../src/failure-details";
import { configurationReady } from "../src/index";
import {
  AI_PAUSED,
  MEMORY_CHANGED,
  STREAM_INTERRUPTED_STOP,
  STREAM_LIMIT_STOP,
  STREAM_SAFETY_STOP,
  handleLLMQueueMessage,
} from "../src/llm-queue";
import { AI_JOB_LEASE_MS, RequestBudget } from "../src/request-budget";
import { REFUSAL } from "../src/safety";
import { DiscordStreamChunker } from "../src/stream-chunker";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const dbs = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

const sseEvent = (value) => `data: ${JSON.stringify(value)}\n\n`;
const deltaFrame = (content, finish_reason = null, extra = {}) =>
  sseEvent({ choices: [{ delta: { content, ...extra }, finish_reason }] });
const sseResponse = (frames, { done = true } = {}) => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      if (done) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
};

async function makeFixture(overrides = {}) {
  const db = new SQLiteD1();
  dbs.push(db);
  const budget = new RequestBudget(db);
  const env = {
    LLM_USAGE_DB: db,
    LLM_QUEUE: { send: vi.fn() },
    DISCORD_BOT_TOKEN: "fixture-bot-token",
    LLM_API_KEY: "fixture-secret-api-key",
    LLM_MODEL: "fixture-chat-model",
    BOT_OWNER_IDS: "101",
    ...overrides.env,
  };
  const requestKey = overrides.requestKey ?? "stream-job-1";
  const guildId = overrides.isDM ? `dm:${overrides.userId ?? "101"}` : (overrides.guildId ?? "333");
  await budget.admit(requestKey, guildId, overrides.exempt ?? false, new Date(), overrides.conversation);
  const job = {
    requestKey,
    prompt: overrides.prompt ?? "Hãy viết hướng dẫn dài và chi tiết về kiến trúc hàng đợi.",
    userId: overrides.userId ?? "555",
    channelId: overrides.channelId ?? "444",
    ...(overrides.isDM ? { isDM: true } : { guildId: overrides.guildId ?? "333" }),
    ...(overrides.messageId === null ? {} : { messageId: overrides.messageId ?? "999" }),
    ...(overrides.interaction ? { applicationId: "222", interactionToken: "fixture-webhook-token" } : {}),
  };
  const makeBatch = (attempts = 1) => ({
    messages: [{ body: job, attempts, ack: vi.fn(), retry: vi.fn() }],
  });
  return { db, budget, env, job, makeBatch };
}

describe("DiscordStreamChunker (mocked unit behavior)", () => {
  it("coalesces many tiny tokens instead of emitting token-by-token and respects 2000-char limit", () => {
    let clock = 1000;
    const chunker = new DiscordStreamChunker({ now: () => clock });
    const emitted = [];
    for (let i = 0; i < 600; i += 1) {
      const { chunks } = chunker.push(`word${i} `);
      emitted.push(...chunks);
    }
    emitted.push(...chunker.flush());
    expect(emitted.length).toBeGreaterThanOrEqual(2);
    expect(emitted.length).toBeLessThanOrEqual(4);
    for (const chunk of emitted) {
      expect(chunk.length).toBeGreaterThan(0);
      expect(chunk.length).toBeLessThanOrEqual(2000);
    }
  });

  it("flushes coherent text on time interval for slow streams without chopping mid-word", () => {
    let clock = 0;
    const chunker = new DiscordStreamChunker({ now: () => clock, flushIntervalMs: 4000, minTimedFlushChars: 100 });
    expect(chunker.push("Đoạn một giải thích rõ ràng. ".repeat(4)).chunks).toEqual([]);
    clock = 4500;
    const { chunks } = chunker.push("Đoạn hai đang viết dở");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain("Đoạn một");
    expect(chunks[0]).not.toContain("đang viết dở");
    const tail = chunker.flush();
    expect(tail).toHaveLength(1);
    expect(tail[0]).toContain("Đoạn hai đang viết dở");
  });

  it("closes and reopens markdown code fences cleanly across chunk boundaries", () => {
    const chunker = new DiscordStreamChunker({ limit: 300, flushTargetChars: 240, holdbackChars: 20 });
    const code = "```ts\n" + Array.from({ length: 25 }, (_, i) => `const line_${i} = "value_${i}";`).join("\n") + "\n```";
    const emitted = [...chunker.push(code).chunks, ...chunker.flush()];
    expect(emitted.length).toBeGreaterThanOrEqual(2);
    for (const chunk of emitted) {
      expect(chunk.length).toBeLessThanOrEqual(300);
      expect((chunk.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(emitted[1].startsWith("```ts\n")).toBe(true);
  });

  it("enforces maxOutputChars and maxChunks resource bounds", () => {
    const chunker = new DiscordStreamChunker({ limit: 200, flushTargetChars: 150, maxChunks: 3, maxOutputChars: 500 });
    const res = chunker.push("alpha beta ".repeat(200));
    expect(res.limitReached).toBe(true);
    const total = [...res.chunks, ...chunker.flush()];
    expect(total.length).toBeLessThanOrEqual(3);
  });
});

describe("Incremental SSE streaming pipeline (mocked provider & Discord)", () => {
  it("streams a >320 KiB raw SSE response without SAFETY_MODEL or 256 KiB cap, preserving order, reply semantics, nonces, and single quota charge", async () => {
    const s = await makeFixture();
    expect(configurationReady(s.env)).toBe(true);

    const frames = [];
    for (let i = 0; i < 400; i += 1) {
      frames.push(deltaFrame("", null, { reasoning_content: "r".repeat(600) }));
      frames.push(deltaFrame(`Đoạn ${String(i).padStart(3, "0")}: nội dung mẫu dài nhưng vô hại để kiểm thử stream.\n`));
    }
    frames.push(deltaFrame("Kết thúc.", "stop"));
    const wireBytes = frames.reduce((sum, f) => sum + Buffer.byteLength(f), 0);
    expect(wireBytes).toBeGreaterThan(MAX_RESPONSE_BYTES);

    const llmFetch = vi.fn(async () => sseResponse(frames));
    const provider = new APIProvider(s.env, llmFetch, async () => undefined);
    const discordCalls = [];
    const discordFetch = vi.fn(async (_url, init) => {
      if (init.method === "POST") {
        discordCalls.push(JSON.parse(init.body));
        return Response.json({ id: String(10_000 + discordCalls.length) });
      }
      return new Response(null, { status: 204 });
    });

    const batch = s.makeBatch();
    await handleLLMQueueMessage(batch, s.env, {}, {
      provider,
      fetch: discordFetch,
      chunkDelayMs: 0,
    });

    expect(llmFetch).toHaveBeenCalledOnce();
    expect(discordCalls.length).toBeGreaterThanOrEqual(10);
    for (let i = 0; i < discordCalls.length; i += 1) {
      expect(discordCalls[i].content.length).toBeLessThanOrEqual(2000);
      expect(discordCalls[i].allowed_mentions).toEqual({ parse: [] });
      expect(discordCalls[i].nonce).toBe(chunkNonce(s.job.requestKey, i));
      expect(discordCalls[i].enforce_nonce).toBe(true);
    }
    expect(discordCalls[0].message_reference).toEqual({ message_id: "999", fail_if_not_exists: false });
    for (let i = 1; i < discordCalls.length; i += 1) {
      expect(discordCalls[i].message_reference).toBeUndefined();
    }
    const combined = discordCalls.map(x => x.content).join("\n");
    expect(combined).toContain("Đoạn 000:");
    expect(combined).toContain("Đoạn 399:");
    expect(combined).toContain("Kết thúc.");
    expect(combined.indexOf("Đoạn 000:")).toBeLessThan(combined.indexOf("Đoạn 399:"));

    const deletes = discordFetch.mock.calls.filter(([, init]) => init.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0][0]).toContain("/messages/999/reactions/%E2%8F%B3/@me");
    const rows = await s.budget.allChunks(s.job.requestKey);
    expect(rows).toHaveLength(discordCalls.length);
    expect(rows.every(r => r.status === "sent" && r.safety_checked === 1)).toBe(true);
    expect((await s.budget.get(s.job.requestKey))).toMatchObject({
      status: "completed",
      outcome: "answered",
      stream_state: "stream_finished",
      sent_chunks: discordCalls.length,
    });
    expect(await s.budget.usage("333")).toBe(1);
    expect(batch.messages[0].ack).toHaveBeenCalledOnce();
  });

  it("paces consecutive Discord chunk sends and handles Discord HTTP 429 Retry-After without duplicating earlier chunks", async () => {
    const s = await makeFixture();
    const frames = [
      deltaFrame("Đoạn A ".repeat(350) + "\n\n"),
      deltaFrame("Đoạn B ".repeat(350) + "\n\n"),
      deltaFrame("Đoạn C kết thúc.", "stop"),
    ];
    const provider = new APIProvider(s.env, async () => sseResponse(frames), async () => undefined);
    const wait = vi.fn(async () => undefined);
    let postAttempt = 0;
    const acceptedNonces = [];
    const discordFetch = vi.fn(async (_url, init) => {
      if (init.method === "POST") {
        postAttempt += 1;
        if (postAttempt === 2) {
          return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
        }
        acceptedNonces.push(JSON.parse(init.body).nonce);
        return Response.json({ id: String(20_000 + postAttempt) });
      }
      return new Response(null, { status: 204 });
    });

    await handleLLMQueueMessage(s.makeBatch(), s.env, {}, {
      provider,
      fetch: discordFetch,
      chunkDelayMs: 350,
      wait,
    });

    expect(wait).toHaveBeenCalledWith(1000);
    expect(wait.mock.calls.some(([ms]) => ms > 0 && ms <= 350)).toBe(true);
    expect(new Set(acceptedNonces).size).toBe(acceptedNonces.length);
    expect(acceptedNonces.map(n => Number(n.split(":").at(-1)))).toEqual(
      Array.from({ length: acceptedNonces.length }, (_, i) => i),
    );
  });

  it("redacts configured LLM_API_KEY and legacy SAFETY_API_KEY even when split across consecutive SSE deltas", async () => {
    const s = await makeFixture({ env: { SAFETY_API_KEY: "legacy-guard-secret-987654" } });
    const secret = s.env.LLM_API_KEY;
    const legacy = s.env.SAFETY_API_KEY;
    const half = Math.floor(secret.length / 2);
    const frames = [
      deltaFrame("Khóa 1: " + secret.slice(0, half)),
      deltaFrame(secret.slice(half) + " | Khóa 2: " + legacy.slice(0, 10)),
      deltaFrame(legacy.slice(10) + " kết thúc.", "stop"),
    ];
    const provider = new APIProvider(s.env, async () => sseResponse(frames), async () => undefined);
    const sent = [];
    const discordFetch = vi.fn(async (_url, init) => {
      if (init.method === "POST") sent.push(JSON.parse(init.body).content);
      return new Response(null, { status: 204 });
    });

    await handleLLMQueueMessage(s.makeBatch(), s.env, {}, { provider, fetch: discordFetch, chunkDelayMs: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("[REDACTED]");
    expect(sent[0]).not.toContain(secret);
    expect(sent[0]).not.toContain(legacy);
  });

  it("handles provider-native safety refusal both before first chunk and mid-stream without saving memory", async () => {
    // 1. Before any chunk sent -> REFUSAL
    const sBefore = await makeFixture({ requestKey: "refusal-before" });
    const beforeFrames = [sseEvent({ choices: [{ delta: { refusal: "blocked" }, finish_reason: "content_filter" }] })];
    const beforeSent = [];
    await handleLLMQueueMessage(sBefore.makeBatch(), sBefore.env, {}, {
      provider: new APIProvider(sBefore.env, async () => sseResponse(beforeFrames), async () => undefined),
      fetch: vi.fn(async (_u, init) => { if (init.method === "POST") beforeSent.push(JSON.parse(init.body).content); return new Response(null, { status: 204 }); }),
      chunkDelayMs: 0,
    });
    expect(beforeSent).toEqual([REFUSAL]);
    expect((await sBefore.budget.get("refusal-before"))).toMatchObject({ status: "completed", outcome: "blocked_output" });

    // 2. Mid-stream after chunk 0 already sent -> STREAM_SAFETY_STOP, no memory saved
    const sMid = await makeFixture({ requestKey: "refusal-mid" });
    const conversations = new Conversations(sMid.db);
    const sessionKey = await conversationKey({ guildId: "333", channelId: "444", userId: "555", isDM: false });
    sMid.db.sqlite.prepare("INSERT OR REPLACE INTO bot_ai_settings(scope_id, memory_enabled) VALUES ('333', 1)").run();
    await conversations.setEnabled(sessionKey, true);
    const binding = await conversations.binding({ guildId: "333", channelId: "444", userId: "555", isDM: false }, true);
    sMid.db.sqlite.prepare("UPDATE ai_jobs SET session_key = ?, conversation_epoch = ? WHERE request_key = ?")
      .run(binding.sessionKey, binding.epoch, "refusal-mid");

    const midFrames = [
      deltaFrame("Phần đầu đã gửi. ".repeat(120) + "\n\n"),
      sseEvent({ choices: [{ delta: { refusal: "provider stopped" }, finish_reason: "content_filter" }] }),
    ];
    const midSent = [];
    await handleLLMQueueMessage(sMid.makeBatch(), sMid.env, {}, {
      provider: new APIProvider(sMid.env, async () => sseResponse(midFrames), async () => undefined),
      fetch: vi.fn(async (_u, init) => { if (init.method === "POST") midSent.push(JSON.parse(init.body).content); return new Response(null, { status: 204 }); }),
      chunkDelayMs: 0,
    });
    expect(midSent.length).toBeGreaterThanOrEqual(2);
    expect(midSent.at(-1)).toBe(STREAM_SAFETY_STOP);
    expect((await sMid.budget.get("refusal-mid"))).toMatchObject({ status: "completed", outcome: "blocked_output" });
    expect(sMid.db.sqlite.prepare("SELECT * FROM ai_conversation_turns").all()).toHaveLength(0);
  });

  it("does NOT blindly retry provider when SSE drops mid-stream after partial delivery", async () => {
    const s = await makeFixture();
    const frames = [
      deltaFrame("Đoạn đầu đã gửi thành công. ".repeat(90) + "\n\n"),
      deltaFrame("Đoạn hai đang dở thì rớt kết nối"),
    ];
    const llmFetch = vi.fn(async () => sseResponse(frames, { done: false }));
    const provider = new APIProvider(s.env, llmFetch, async () => undefined);
    const sent = [];
    const discordFetch = vi.fn(async (_url, init) => {
      if (init.method === "POST") sent.push(JSON.parse(init.body).content);
      return new Response(null, { status: 204 });
    });

    await handleLLMQueueMessage(s.makeBatch(), s.env, {}, { provider, fetch: discordFetch, chunkDelayMs: 0 });
    expect(llmFetch).toHaveBeenCalledOnce();
    expect(sent.length).toBe(2);
    expect(sent[0]).toContain("Đoạn đầu đã gửi thành công");
    expect(sent[1]).toBe(STREAM_INTERRUPTED_STOP);
    expect((await s.budget.get(s.job.requestKey))).toMatchObject({ status: "completed", outcome: "stream_interrupted" });
    expect(await s.budget.usage("333")).toBe(1);
  });

  it("recovers from Discord delivery failure on chunk 0 or chunk 1 mid-stream without re-calling LLM or duplicating sent chunks", async () => {
    // 1. Failure on chunk 1 after chunk 0 succeeded
    const s = await makeFixture({ requestKey: "fail-chunk-1" });
    const frames = [
      deltaFrame("Chunk 0 nội dung đầu tiên. ".repeat(90) + "\n\n"),
      deltaFrame("Chunk 1 nội dung tiếp theo. ".repeat(90) + "\n\n"),
      deltaFrame("Chunk 2 đoạn cuối.", "stop"),
    ];
    const llmFetch = vi.fn(async () => sseResponse(frames));
    const provider = new APIProvider(s.env, llmFetch, async () => undefined);

    const delivered = [];
    let failOnceOnChunk1 = true;
    const discordFetch = vi.fn(async (_url, init) => {
      if (init.method === "POST") {
        const body = JSON.parse(init.body);
        if (body.nonce === chunkNonce(s.job.requestKey, 1) && failOnceOnChunk1) {
          failOnceOnChunk1 = false;
          return new Response(null, { status: 500 });
        }
        delivered.push(body);
        return Response.json({ id: String(30_000 + delivered.length) });
      }
      return new Response(null, { status: 204 });
    });

    const deps = { provider, fetch: discordFetch, chunkDelayMs: 0 };
    await expect(handleLLMQueueMessage(s.makeBatch(1), s.env, {}, deps)).rejects.toThrow("cached safe result");
    expect(delivered).toHaveLength(1);
    expect(delivered[0].nonce).toBe(chunkNonce(s.job.requestKey, 0));

    const retryBatch = s.makeBatch(2);
    await handleLLMQueueMessage(retryBatch, s.env, {}, deps);
    expect(llmFetch).toHaveBeenCalledOnce();
    expect(delivered.map(d => d.nonce)).toEqual([
      chunkNonce(s.job.requestKey, 0),
      chunkNonce(s.job.requestKey, 1),
      chunkNonce(s.job.requestKey, 2),
    ]);
    expect(delivered[2].content).toBe(STREAM_INTERRUPTED_STOP);
    expect(await s.budget.usage("333")).toBe(1);
    expect(retryBatch.messages[0].ack).toHaveBeenCalledOnce();

    // 2. Failure on chunk 0 mid-stream (before [DONE]) marks stream_interrupted and appends stop notice
    const s0 = await makeFixture({ requestKey: "fail-chunk-0-mid" });
    const llm0 = vi.fn(async () => sseResponse(frames));
    let failChunk0 = true;
    const delivered0 = [];
    const discord0 = vi.fn(async (_u, init) => {
      if (init.method === "POST") {
        if (failChunk0) { failChunk0 = false; return new Response(null, { status: 500 }); }
        delivered0.push(JSON.parse(init.body));
      }
      return new Response(null, { status: 204 });
    });
    const deps0 = { provider: new APIProvider(s0.env, llm0, async () => undefined), fetch: discord0, chunkDelayMs: 0 };
    await expect(handleLLMQueueMessage(s0.makeBatch(1), s0.env, {}, deps0)).rejects.toThrow("cached safe result");
    expect((await s0.budget.get("fail-chunk-0-mid"))).toMatchObject({ status: "generated", stream_state: "stream_interrupted", outcome: "stream_interrupted" });
    await handleLLMQueueMessage(s0.makeBatch(2), s0.env, {}, deps0);
    expect(llm0).toHaveBeenCalledOnce();
    expect(delivered0.map(d => d.nonce)).toEqual([chunkNonce("fail-chunk-0-mid", 0), chunkNonce("fail-chunk-0-mid", 1)]);
    expect(delivered0[1].content).toBe(STREAM_INTERRUPTED_STOP);
  });

  it("recovers cleanly after simulated Worker crash/lease expiry mid-stream without repeating sent chunks or calling LLM again", async () => {
    const s = await makeFixture();
    await s.budget.claim(s.job.requestKey, "generating", 1_000);
    await s.budget.setStreamState(s.job.requestKey, "streaming", "answered", 1_000);
    await s.budget.recordChunk(s.job.requestKey, 0, "Đã gửi đoạn 0.", true, 1_000);
    await s.budget.markChunkSent(s.job.requestKey, 0, "50001", 1_000);
    await s.budget.recordChunk(s.job.requestKey, 1, "Đã gửi đoạn 1.", true, 1_000);
    await s.budget.markChunkSent(s.job.requestKey, 1, "50002", 1_000);
    s.db.sqlite.prepare("UPDATE ai_jobs SET lease_until = 1 WHERE request_key = ?").run(s.job.requestKey);

    const llmFetch = vi.fn();
    const provider = new APIProvider(s.env, llmFetch, async () => undefined);
    const delivered = [];
    const discordFetch = vi.fn(async (_url, init) => {
      if (init.method === "POST") delivered.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    });

    await handleLLMQueueMessage(s.makeBatch(2), s.env, {}, { provider, fetch: discordFetch, chunkDelayMs: 0 });
    expect(llmFetch).not.toHaveBeenCalled();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].nonce).toBe(chunkNonce(s.job.requestKey, 2));
    expect(delivered[0].content).toBe(STREAM_INTERRUPTED_STOP);
    expect((await s.budget.get(s.job.requestKey))).toMatchObject({ status: "completed", outcome: "stream_interrupted" });
    expect(await s.budget.usage("333")).toBe(1);
  });

  it("enforces realistic stream ceilings (line size limit & maxChunks/maxOutputChars) without OOM or infinite loops", async () => {
    const hugeLine = "data: " + "a".repeat(MAX_SSE_LINE_BYTES + 100) + "\n\n";
    const err = await new APIProvider(
      { LLM_API_KEY: "PRIVATE_KEY", LLM_MODEL: "m" },
      async () => new Response(hugeLine, { headers: { "Content-Type": "text/event-stream" } }),
    ).stream({ prompt: "hello" }, { onDelta: () => undefined }).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(failureDetails(err)).toEqual({ failure: "provider_stream_line_too_large" });

    const s = await makeFixture({ requestKey: "stream-limit-job" });
    const frames = Array.from({ length: 12 }, (_, i) => deltaFrame(`Đoạn ${i}: ` + "nội dung ".repeat(60) + "\n\n"));
    frames.push(deltaFrame("Phần vượt giới hạn.", "stop"));
    const provider = new APIProvider(s.env, async () => sseResponse(frames), async () => undefined);
    const sent = [];
    const discordFetch = vi.fn(async (_url, init) => {
      if (init.method === "POST") sent.push(JSON.parse(init.body).content);
      return new Response(null, { status: 204 });
    });

    await handleLLMQueueMessage(s.makeBatch(), s.env, {}, {
      provider,
      fetch: discordFetch,
      chunkDelayMs: 0,
      streamChunkerOptions: { limit: 400, flushTargetChars: 300, maxChunks: 2, maxOutputChars: 800 },
    });
    expect(sent.at(-1)).toBe(STREAM_LIMIT_STOP);
    expect(sent.length).toBeLessThanOrEqual(3);
    expect((await s.budget.get(s.job.requestKey))).toMatchObject({ status: "completed", outcome: "stream_limit_reached" });
  });

  it("stops mid-stream cleanly on AI pause or /forget, and streams interaction webhooks with buttons on the final chunk", async () => {
    const sPause = await makeFixture({ requestKey: "pause-mid-stream" });
    const pauseFrames = [
      deltaFrame("Đoạn trước khi pause. ".repeat(100) + "\n\n"),
      deltaFrame("Đoạn sau khi pause không được gửi. ".repeat(100), "stop"),
    ];
    const pauseSent = [];
    const pauseDiscord = vi.fn(async (_url, init) => {
      if (init.method === "POST") {
        pauseSent.push(JSON.parse(init.body).content);
        sPause.db.sqlite.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id, ai_enabled) VALUES ('global', 0)").run();
      }
      return new Response(null, { status: 204 });
    });
    await handleLLMQueueMessage(sPause.makeBatch(), sPause.env, {}, {
      provider: new APIProvider(sPause.env, async () => sseResponse(pauseFrames), async () => undefined),
      fetch: pauseDiscord,
      chunkDelayMs: 0,
    });
    expect(pauseSent.join("\n")).not.toContain("không được gửi");
    expect(pauseSent.at(-1)).toBe(AI_PAUSED);

    const db = new SQLiteD1();
    dbs.push(db);
    const store = new Conversations(db);
    const context = { guildId: "333", channelId: "444", userId: "555", isDM: false };
    const sessionKey = await conversationKey(context);
    db.sqlite.prepare("INSERT OR REPLACE INTO bot_ai_settings(scope_id, memory_enabled) VALUES ('333', 1)").run();
    await store.setEnabled(sessionKey, true);
    const binding = await store.binding(context, true);
    const budget = new RequestBudget(db);
    await budget.admit("interaction-stream", "333", false, new Date(), binding);
    const env = { LLM_USAGE_DB: db, LLM_API_KEY: "key", LLM_MODEL: "m" };
    const webhookCalls = [];
    const webhookFetch = vi.fn(async (url, init) => {
      webhookCalls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
      return new Response(null, { status: 200 });
    });
    const frames = [
      deltaFrame("Đoạn webhook 1. ".repeat(120) + "\n\n"),
      deltaFrame("Đoạn webhook 2 kết thúc.", "stop"),
    ];
    await handleLLMQueueMessage(
      {
        messages: [{
          body: {
            requestKey: "interaction-stream",
            prompt: "Giải thích dài",
            guildId: "333",
            channelId: "444",
            userId: "555",
            applicationId: "222",
            interactionToken: "tok",
          },
          ack: vi.fn(),
          retry: vi.fn(),
        }],
      },
      env,
      {},
      {
        provider: new APIProvider(env, async () => sseResponse(frames), async () => undefined),
        fetch: webhookFetch,
        chunkDelayMs: 0,
      },
    );
    expect(webhookCalls.length).toBeGreaterThanOrEqual(2);
    expect(webhookCalls[0].method).toBe("PATCH");
    expect(webhookCalls[0].url).toContain("/messages/@original");
    expect(webhookCalls[0].body.components).toBeUndefined();
    expect(webhookCalls.at(-1).method).toBe("POST");
    expect(webhookCalls.at(-1).body.components).toBeDefined();
    expect(db.sqlite.prepare("SELECT * FROM ai_conversation_turns").all()).toHaveLength(1);
  });

  it("handles concurrent streaming requests from different users without interference", async () => {
    const db = new SQLiteD1();
    dbs.push(db);
    const budget = new RequestBudget(db);
    const env = { LLM_USAGE_DB: db, DISCORD_BOT_TOKEN: "tok", LLM_API_KEY: "key", LLM_MODEL: "m" };
    await budget.admit("conc-1", "333", false, new Date(), { sessionKey: "s1", epoch: null });
    await budget.admit("conc-2", "333", false, new Date(), { sessionKey: "s2", epoch: null });

    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let startedCount = 0;
    let bothStarted;
    const ready = new Promise(resolve => { bothStarted = resolve; });

    const llmFetch = vi.fn(async (_url, init) => {
      const prompt = JSON.parse(init.body).messages.at(-1).content;
      startedCount += 1;
      if (startedCount === 2) bothStarted();
      await gate;
      return sseResponse([
        deltaFrame(`User ${prompt} chunk 0. `.repeat(100) + "\n\n"),
        deltaFrame(`User ${prompt} chunk 1.`, "stop"),
      ]);
    });
    const byChannel = { "444": [], "445": [] };
    const discordFetch = vi.fn(async (url, init) => {
      if (init.method === "POST") {
        const channel = String(url).includes("/444/") ? "444" : "445";
        byChannel[channel].push(JSON.parse(init.body).content);
      }
      return new Response(null, { status: 204 });
    });
    const deps = {
      provider: new APIProvider(env, llmFetch, async () => undefined),
      fetch: discordFetch,
      chunkDelayMs: 0,
    };

    const p1 = handleLLMQueueMessage({
      messages: [{ body: { requestKey: "conc-1", prompt: "A", guildId: "333", channelId: "444", userId: "555", messageId: "701" }, ack: vi.fn() }],
    }, env, {}, deps);
    const p2 = handleLLMQueueMessage({
      messages: [{ body: { requestKey: "conc-2", prompt: "B", guildId: "333", channelId: "445", userId: "556", messageId: "702" }, ack: vi.fn() }],
    }, env, {}, deps);

    await ready;
    release();
    await Promise.all([p1, p2]);

    expect(byChannel["444"].join("\n")).toContain("User A chunk 0");
    expect(byChannel["444"].join("\n")).toContain("User A chunk 1");
    expect(byChannel["444"].join("\n")).not.toContain("User B");
    expect(byChannel["445"].join("\n")).toContain("User B chunk 0");
    expect(byChannel["445"].join("\n")).toContain("User B chunk 1");
    expect(byChannel["445"].join("\n")).not.toContain("User A");
    expect(await budget.usage("333")).toBe(2);
  });

  it("blocks /forget mid-stream and suppresses memory persistence without repeating prior chunks", async () => {
    const db = new SQLiteD1();
    dbs.push(db);
    const store = new Conversations(db);
    const context = { guildId: "333", channelId: "444", userId: "555", isDM: false };
    const sessionKey = await conversationKey(context);
    db.sqlite.prepare("INSERT OR REPLACE INTO bot_ai_settings(scope_id, memory_enabled) VALUES ('333', 1)").run();
    await store.setEnabled(sessionKey, true);
    const binding = await store.binding(context, true);
    const budget = new RequestBudget(db);
    await budget.admit("forget-mid", "333", false, new Date(), binding);
    const env = { LLM_USAGE_DB: db, DISCORD_BOT_TOKEN: "tok", LLM_API_KEY: "key", LLM_MODEL: "m" };

    const frames = [
      deltaFrame("Đoạn một trước forget. ".repeat(100) + "\n\n"),
      deltaFrame("Đoạn hai sau forget không được gửi. ".repeat(100), "stop"),
    ];
    const sent = [];
    const discordFetch = vi.fn(async (_url, init) => {
      if (init.method === "POST") {
        sent.push(JSON.parse(init.body).content);
        await store.forget(sessionKey);
      }
      return new Response(null, { status: 204 });
    });

    await handleLLMQueueMessage(
      { messages: [{ body: { requestKey: "forget-mid", prompt: "hi", guildId: "333", channelId: "444", userId: "555", messageId: "801" }, ack: vi.fn() }] },
      env,
      {},
      {
        provider: new APIProvider(env, async () => sseResponse(frames), async () => undefined),
        fetch: discordFetch,
        chunkDelayMs: 0,
      },
    );
    expect(sent.join("\n")).not.toContain("sau forget");
    expect(sent.at(-1)).toBe(MEMORY_CHANGED);
    expect(db.sqlite.prepare("SELECT * FROM ai_conversation_turns").all()).toHaveLength(0);
  });

  it("ensures lease duration covers generation window plus delivery margin", () => {
    expect(AI_JOB_LEASE_MS).toBe(870_000);
  });

  it("fails over stalled upstream stream before first byte when LLM_FIRST_BYTE_TIMEOUT_MS is set and succeeds on retry", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetcher = vi.fn((_url, init) => {
        calls += 1;
        if (calls === 1) {
          // Simulates a hung upstream slot that never sends HTTP headers
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
          });
        }
        return Promise.resolve(sseResponse([deltaFrame("Nhanh gọn nè!", "stop")]));
      });
      const provider = new APIProvider(
        {
          LLM_API_KEY: "fixture-key",
          LLM_MODEL: "fixture-model",
          LLM_FIRST_BYTE_TIMEOUT_MS: "5000",
        },
        fetcher,
        async () => undefined,
      );
      const chunks = [];
      const pending = provider.stream({ prompt: "hello" }, { onDelta: d => { chunks.push(d); } });
      await vi.advanceTimersByTimeAsync(5_100);
      const result = await pending;
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(chunks.join("")).toBe("Nhanh gọn nè!");
      expect(result.attempts).toBe(2);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
