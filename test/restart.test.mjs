import { afterEach, describe, expect, it, vi } from "vitest";
import { APIProvider } from "../src/api-provider";
import { createHandler, verifyDiscordRequest } from "../src/index";
import { handleLLMQueueMessage } from "../src/llm-queue";
import { RequestBudget, vietnamDate } from "../src/request-budget";
import { REFUSAL, GUARD_UNAVAILABLE, SafetyGuard, safetyMode } from "../src/safety";
import { signGatewayRequest } from "../src/gateway-auth";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const databases = [];
const database = () => { const db = new SQLiteD1(); databases.push(db); return db; };
afterEach(() => { for (const db of databases.splice(0)) db.close(); vi.restoreAllMocks(); });
const envFor = () => ({ LLM_USAGE_DB: database(), LLM_QUEUE: { send: vi.fn().mockResolvedValue(undefined) },
  LLM_API_KEY: "test-secret-key", LLM_MODEL: "test-model", SAFETY_MODEL: "guard-model", DISCORD_BOT_TOKEN: "discord-token", GATEWAY_SHARED_SECRET: "TEST-gateway-hmac-7ea64b9ff08b42d6a3d952" });
const interaction = (id = "111", prompt = "hello") => ({ id, type: 2, application_id: "222", token: "test-webhook-token", guild_id: "333", channel_id: "444", member: { user: { id: "555" }, permissions: "0" }, data: { name: "ask", options: [{ name: "prompt", value: prompt }] } });
const post = data => new Request("https://worker.test/", { method: "POST", body: JSON.stringify(data) });
const ctx = { waitUntil() {} };

describe("new API transport", () => {
  it.each([
    ["chat/completions", { choices: [{ message: { content: "hello" } }] }],
    ["responses", { output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }] }],
    ["messages", { content: [{ type: "text", text: "hello" }] }],
  ])("supports %s without old providers", async (format, response) => {
    const fetcher = vi.fn().mockResolvedValue(Response.json(response));
    const p = new APIProvider({ LLM_API_KEY: "fixture", LLM_MODEL: "chosen-model", LLM_API_FORMAT: format }, fetcher);
    expect(await p.complete({ prompt: "hi" })).toBe("hello");
    expect(fetcher.mock.calls[0][0]).toBe(`https://api.vilao.ai/v1/${format}`);
    const body = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(body.model).toBe("chosen-model"); expect(body.tools).toBeUndefined();
    expect(fetcher.mock.calls[0][1].redirect).toBe("error");
  });
  it("requires explicit model/key and rejects insecure base URLs or unknown formats", () => {
    for (const bad of [{}, { LLM_API_KEY: "key" }, { LLM_API_KEY: "key", LLM_MODEL: "m", LLM_BASE_URL: "http://localhost/v1" },
      { LLM_API_KEY: "key", LLM_MODEL: "m", LLM_API_FORMAT: "images/generations" }]) expect(() => new APIProvider(bad)).toThrow();
  });
  it.each([{}, { choices: [{ message: { content: "" } }] }, { choices: [{ message: { content: "EOF" } }] }])("rejects malformed completions", async response => {
    await expect(new APIProvider({ LLM_API_KEY: "key", LLM_MODEL: "m" }, async () => Response.json(response)).complete({ prompt: "hi" })).rejects.toThrow();
  });
  it("rejects oversized response streams", async () => {
    await expect(new APIProvider({ LLM_API_KEY: "key", LLM_MODEL: "m" }, async () => new Response("x".repeat(262145))).complete({ prompt: "hi" })).rejects.toThrow("too large");
  });
});
describe("daily 1000 logical request quota", () => {
  it("atomically admits exactly 1000 of 1005 concurrent attempts", async () => {
    const db = database(), b = new RequestBudget(db);
    const results = await Promise.all(Array.from({ length: 1005 }, (_, i) => b.admit(`key-${i}`, "333")));
    expect(results.filter(x => x === "accepted")).toHaveLength(1000);
    expect(results.filter(x => x === "limited")).toHaveLength(5);
    expect(db.sqlite.prepare("SELECT request_count FROM daily_ai_requests").get().request_count).toBe(1000);
    expect(await b.admit("key-0", "333")).toBe("duplicate");
  });
  it("resets at midnight Vietnam time and retries count once", async () => {
    const b = new RequestBudget(database());
    const before = new Date("2026-12-04T16:59:59Z"), after = new Date("2026-12-04T17:00:00Z");
    expect(vietnamDate(before)).toBe("2026-12-04"); expect(vietnamDate(after)).toBe("2026-12-05");
    expect(await b.admit("same", "333", false, before)).toBe("accepted"); expect(await b.admit("same", "333", false, after)).toBe("duplicate");
    expect(await b.admit("new", "333", false, after)).toBe("accepted");
  });
});
describe("safety boundary", () => {
  it("is strict by default; channel exceptions are guild-scoped; no DM bypass", () => {
    const config = { RELAXED_GUILD_IDS: "1", RELAXED_CHANNEL_IDS: "2:3" };
    expect(safetyMode(config, { guildId: "1" })).toBe("relaxed");
    expect(safetyMode(config, { guildId: "2", channelId: "3" })).toBe("relaxed");
    expect(safetyMode(config, { guildId: "4", channelId: "3" })).toBe("strict");
    expect(safetyMode(config, { channelId: "3" })).toBe("strict");
  });
  it("requires a configured guard and never permits core-blocked categories", async () => {
    expect(() => new SafetyGuard({})).toThrow();
    const guard = new SafetyGuard({}, { complete: async () => '{"allow":true,"category":"child_sexual"}' });
    expect(await guard.allows("fixture", "relaxed", "output")).toBe(false);
  });
  it.each(["not json", '{"allow":true,"category":"unknown"}', '{"allow":"yes","category":"safe"}'])("fails closed on invalid classifier data", async result => {
    await expect(new SafetyGuard({}, { complete: async () => result }).allows("fixture", "strict", "input")).rejects.toThrow();
  });
  it("only relaxes adult language, not fundamental safety", async () => {
    const g = new SafetyGuard({}, { complete: async () => '{"allow":true,"category":"adult_language"}' });
    expect(await g.allows("fixture", "strict", "input")).toBe(false);
    expect(await g.allows("fixture", "relaxed", "input")).toBe(true);
  });
});
describe("Worker ingress", () => {
  it("separates health from readiness; ping works without API credentials", async () => {
    const h = createHandler({ verify: async () => true });
    expect((await h(new Request("https://worker.test/health"), {}, ctx)).status).toBe(200);
    expect((await h(new Request("https://worker.test/ready"), {}, ctx)).status).toBe(503);
    const data = interaction(); data.data.name = "ping";
    expect((await (await h(post(data), {}, ctx)).json()).data.content).toBe("Pong!");
  });
  it("queues signed context and deduplicates logical requests", async () => {
    const env = envFor(), h = createHandler({ verify: async () => true });
    expect(await (await h(post(interaction()), env, ctx)).json()).toEqual({ type: 5 });
    expect(env.LLM_QUEUE.send.mock.calls[0][0]).toMatchObject({ guildId: "333", channelId: "444", prompt: "hello" });
    await h(post(interaction()), env, ctx);
    expect(env.LLM_USAGE_DB.sqlite.prepare("SELECT request_count FROM daily_ai_requests").get().request_count).toBe(1);
  });
  it("rejects request 1001 without queueing and keeps Delta Force dormant", async () => {
    const env = envFor(), h = createHandler({ verify: async () => true }), b = new RequestBudget(env.LLM_USAGE_DB);
    for (let i = 0; i < 1000; i++) await b.admit(`x-${i}`, "333");
    expect((await (await h(post(interaction()), env, ctx)).json()).data.content).toContain("1.000");
    expect((await (await h(post(interaction("999", "dft daily")), env, ctx)).json()).data.content).toContain("chờ được cấp API");
    expect(env.LLM_QUEUE.send).not.toHaveBeenCalled();
  });
  it("does not dispatch removed tool commands", async () => {
    const env = envFor(), h = createHandler({ verify: async () => true });
    for (const name of ["weather", "wiki", "loadout", "popular", "daily", "auction", "map"]) {
      const data = interaction(); data.data.name = name;
      expect((await (await h(post(data), env, ctx)).json()).data.content).toContain("ngừng triển khai");
    }
    expect(env.LLM_QUEUE.send).not.toHaveBeenCalled();
  });
  it("rejects forged requests, invalid bodies, oversized prompts and unsupported routes", async () => {
    const env = envFor();
    expect((await createHandler()(post(interaction()), env, ctx)).status).toBe(401);
    const h = createHandler({ verify: async () => true });
    expect((await h(post(interaction("111", "x".repeat(4001))), env, ctx)).status).toBe(400);
    expect((await h(post(interaction("111", "x".repeat(33000))), env, ctx)).status).toBe(413);
    expect((await h(new Request("https://worker.test/unknown", { method: "POST" }), env, ctx)).status).toBe(404);
  });
  it("authenticates Gateway and retains guild context", async () => {
    const env = { ...envFor(), BOT_OWNER_IDS: "555" }, h = createHandler(), timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ messageId: "111", userId: "555", guildId: "333", channelId: "444", prompt: "hello" });
    const request = new Request("https://worker.test/gateway/messages", { method: "POST", body,
      headers: { "x-gateway-timestamp": timestamp, "x-gateway-signature": await signGatewayRequest(env.GATEWAY_SHARED_SECRET, timestamp, body) } });
    expect((await h(request, env, ctx)).status).toBe(202);
    expect(env.LLM_QUEUE.send.mock.calls[0][0]).toMatchObject({ guildId: "333", channelId: "444" });
  });
  it("verifies real Discord Ed25519 signatures and blocks stale replays", async () => {
    const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const hex = bytes => Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");
    const publicKey = hex(await crypto.subtle.exportKey("raw", keys.publicKey));
    for (const offset of [0, -600]) {
      const timestamp = String(Math.floor(Date.now()/1000) + offset), body = '{}';
      const signature = hex(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(timestamp+body)));
      const request = new Request("https://worker.test", { headers: { "x-signature-ed25519": signature, "x-signature-timestamp": timestamp } });
      expect(await verifyDiscordRequest(request, publicKey, body)).toBe(offset === 0);
    }
  });
});
describe("safe Queue delivery", () => {
  async function setup() {
    const env = envFor(); await new RequestBudget(env.LLM_USAGE_DB).admit("job", "333");
    const batch = { messages: [{ body: { requestKey: "job", prompt: "hello", channelId: "444", guildId: "333" }, ack: vi.fn(), retry: vi.fn() }] };
    const provider = { complete: vi.fn().mockResolvedValue("Safe reply.") };
    const guard = { allows: vi.fn().mockResolvedValue(true) };
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    return { env, batch, provider, guard, fetcher };
  }
  it("guards both directions; delivery retry reuses safe result and does not re-call AI", async () => {
    const s = await setup(); s.fetcher.mockResolvedValueOnce(new Response(null, { status: 500 }));
    const deps = { provider: s.provider, guard: s.guard, fetch: s.fetcher };
    await expect(handleLLMQueueMessage(s.batch, s.env, ctx, deps)).rejects.toThrow("cached safe result");
    await handleLLMQueueMessage(s.batch, s.env, ctx, deps);
    await handleLLMQueueMessage(s.batch, s.env, ctx, deps);
    expect(s.provider.complete).toHaveBeenCalledTimes(1); expect(s.guard.allows).toHaveBeenCalledTimes(2);
    expect(s.fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(s.fetcher.mock.calls[1][1].body).allowed_mentions).toEqual({ parse: [] });
  });
  it.each(["input", "output", "error"])("blocks %s-stage failure without leaking raw content", async stage => {
    const s = await setup();
    if (stage === "error") s.guard.allows.mockRejectedValue(new Error("private details"));
    else if (stage === "input") s.guard.allows.mockResolvedValue(false);
    else s.guard.allows.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await handleLLMQueueMessage(s.batch, s.env, ctx, { provider: s.provider, guard: s.guard, fetch: s.fetcher });
    expect(JSON.parse(s.fetcher.mock.calls[0][1].body).content).toBe(stage === "error" ? GUARD_UNAVAILABLE : REFUSAL);
    expect(s.provider.complete).toHaveBeenCalledTimes(stage === "output" ? 1 : 0);
  });
  it("redacts configured secrets before checking and sending output", async () => {
    const s = await setup(); s.provider.complete.mockResolvedValue(`leak ${s.env.LLM_API_KEY}`);
    await handleLLMQueueMessage(s.batch, s.env, ctx, { provider: s.provider, guard: s.guard, fetch: s.fetcher });
    expect(JSON.parse(s.fetcher.mock.calls[0][1].body).content).toBe("leak [REDACTED]");
  });
  it("concurrent duplicate deliveries cannot acquire a second generation lease", async () => {
    const s = await setup();
    await Promise.all([handleLLMQueueMessage(s.batch, s.env, ctx, { provider: s.provider, guard: s.guard, fetch: s.fetcher }),
      handleLLMQueueMessage(s.batch, s.env, ctx, { provider: s.provider, guard: s.guard, fetch: s.fetcher })]);
    expect(s.provider.complete).toHaveBeenCalledTimes(1); expect(s.fetcher).toHaveBeenCalledTimes(1);
  });
});
