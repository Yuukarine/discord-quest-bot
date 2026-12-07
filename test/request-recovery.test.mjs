import { afterEach, describe, expect, it, vi } from "vitest";
import { APIProvider } from "../src/api-provider";
import { handleLLMQueueMessage, AI_UNAVAILABLE } from "../src/llm-queue";
import { RequestBudget } from "../src/request-budget";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const databases = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
async function fixture() {
  const db = new SQLiteD1(); databases.push(db);
  const env = { LLM_USAGE_DB: db, DISCORD_BOT_TOKEN: "fixture-token" };
  const budget = new RequestBudget(db);
  await budget.admit("question-1", "333");
  const batch = { messages: [{ body: { requestKey: "question-1", prompt: "Một câu hỏi", channelId: "444", guildId: "333", userId: "555" }, ack: vi.fn(), retry: vi.fn() }] };
  return { db, env, budget, batch };
}

describe("one question, bounded API recovery, cached Discord delivery", () => {
  it("replies to the original message, sends later chunks as continuations, and clears the loading reaction", async () => {
    const s = await fixture(); s.batch.messages[0].body.messageId = "111";
    const provider = { complete: vi.fn().mockResolvedValue("x".repeat(4001)) };
    const discord = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    await handleLLMQueueMessage(s.batch, s.env, {}, { provider, fetch: discord, chunkDelayMs: 0 });
    const sends = discord.mock.calls.filter(([, init]) => init.method === "POST");
    expect(sends.length).toBe(3);
    expect(JSON.parse(sends[0][1].body)).toMatchObject({ message_reference: { message_id: "111", fail_if_not_exists: false } });
    expect(JSON.parse(sends[1][1].body).message_reference).toBeUndefined();
    expect(JSON.parse(sends[2][1].body).message_reference).toBeUndefined();
    expect(discord.mock.calls.at(-1)[1]).toMatchObject({ method: "DELETE" });
    expect(discord.mock.calls.at(-1)[0]).toContain("/messages/111/reactions/%E2%8F%B3/@me");
    expect(provider.complete).toHaveBeenCalledOnce();
    expect(await s.budget.usage("333")).toBe(1);
  });
  it("misses twice then validates a reply; Discord retry makes no further AI calls or quota charges", async () => {
    const s = await fixture();
    const upstream = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "" } }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "Câu trả lời đã xác nhận định dạng." }, finish_reason: "stop" }] }));
    const provider = new APIProvider({ LLM_API_KEY: "fixture", LLM_MODEL: "model" }, upstream, async () => undefined);
    const discord = vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const deps = { provider, fetch: discord, chunkDelayMs: 0 };
    await expect(handleLLMQueueMessage(s.batch, s.env, {}, deps)).rejects.toThrow("cached safe result");
    expect((await s.budget.get("question-1")).status).toBe("generated");
    expect(await s.budget.usage("333")).toBe(1);
    await handleLLMQueueMessage(s.batch, s.env, {}, deps);
    await handleLLMQueueMessage(s.batch, s.env, {}, deps);
    expect(upstream).toHaveBeenCalledTimes(3);
    expect(discord).toHaveBeenCalledTimes(2);
    expect(await s.budget.usage("333")).toBe(1);
    expect((await s.budget.get("question-1")).status).toBe("completed");
    expect(JSON.parse(discord.mock.calls[1][1].body).content).toBe("Câu trả lời đã xác nhận định dạng.");
  });
  it("stops an exhausted chat retry cycle, reports an AI error, and counts the question once", async () => {
    const s = await fixture();
    const upstream = vi.fn().mockImplementation(async () => new Response(null, { status: 503 }));
    const provider = new APIProvider({ LLM_API_KEY: "fixture", LLM_MODEL: "model" }, upstream, async () => undefined);
    const discord = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    await handleLLMQueueMessage(s.batch, s.env, {}, { provider, fetch: discord, chunkDelayMs: 0 });
    expect(upstream).toHaveBeenCalledTimes(3);
    expect(JSON.parse(discord.mock.calls[0][1].body).content).toBe(AI_UNAVAILABLE);
    expect(await s.budget.usage("333")).toBe(1);
    expect((await s.budget.get("question-1")).status).toBe("completed");
  });
  it("lets distinct user sessions call the provider concurrently", async () => {
    const s = await fixture();
    await s.budget.admit("question-2", "333", false, new Date(), { sessionKey: "session-user-2", epoch: null });
    await s.db.prepare("UPDATE ai_jobs SET session_key = 'session-user-1' WHERE request_key = 'question-1'").run();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let bothStarted;
    const started = new Promise(resolve => { bothStarted = resolve; });
    const provider = { complete: vi.fn(async ({ prompt }) => {
      if (provider.complete.mock.calls.length === 2) bothStarted();
      await gate;
      return `answer:${prompt}`;
    }) };
    const makeBatch = (requestKey, userId) => ({ messages: [{ body: {
      requestKey, prompt: requestKey, channelId: "444", guildId: "333", userId,
    }, ack: vi.fn(), retry: vi.fn() }] });
    const one = handleLLMQueueMessage(makeBatch("question-1", "555"), s.env, {}, { provider, fetch: vi.fn(async () => new Response(null, { status: 204 })), chunkDelayMs: 0 });
    const two = handleLLMQueueMessage(makeBatch("question-2", "556"), s.env, {}, { provider, fetch: vi.fn(async () => new Response(null, { status: 204 })), chunkDelayMs: 0 });
    await started;
    expect(provider.complete).toHaveBeenCalledTimes(2);
    release();
    await Promise.all([one, two]);
  });
});
