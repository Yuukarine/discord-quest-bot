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
  it("misses twice then validates a reply; Discord retry makes no further AI calls or quota charges", async () => {
    const s = await fixture();
    const upstream = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "" } }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "Câu trả lời đã xác nhận định dạng." }, finish_reason: "stop" }] }));
    const provider = new APIProvider({ LLM_API_KEY: "fixture", LLM_MODEL: "model" }, upstream, async () => undefined);
    const guard = { allows: vi.fn().mockResolvedValue(true) };
    const discord = vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const deps = { provider, guard, fetch: discord };
    await expect(handleLLMQueueMessage(s.batch, s.env, {}, deps)).rejects.toThrow("cached safe result");
    expect((await s.budget.get("question-1")).status).toBe("generated");
    expect(await s.budget.usage("333")).toBe(1);
    await handleLLMQueueMessage(s.batch, s.env, {}, deps);
    await handleLLMQueueMessage(s.batch, s.env, {}, deps);
    expect(upstream).toHaveBeenCalledTimes(3);
    expect(guard.allows).toHaveBeenCalledTimes(2);
    expect(discord).toHaveBeenCalledTimes(2);
    expect(await s.budget.usage("333")).toBe(1);
    expect((await s.budget.get("question-1")).status).toBe("completed");
    expect(JSON.parse(discord.mock.calls[1][1].body).content).toBe("Câu trả lời đã xác nhận định dạng.");
  });
  it("stops an exhausted chat retry cycle, reports an AI error not a guard error, and counts the question once", async () => {
    const s = await fixture();
    const upstream = vi.fn().mockImplementation(async () => new Response(null, { status: 503 }));
    const provider = new APIProvider({ LLM_API_KEY: "fixture", LLM_MODEL: "model" }, upstream, async () => undefined);
    const discord = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const guard = { allows: vi.fn().mockResolvedValue(true) };
    await handleLLMQueueMessage(s.batch, s.env, {}, { provider, guard, fetch: discord });
    expect(upstream).toHaveBeenCalledTimes(3);
    expect(guard.allows).toHaveBeenCalledTimes(1);
    expect(JSON.parse(discord.mock.calls[0][1].body).content).toBe(AI_UNAVAILABLE);
    expect(await s.budget.usage("333")).toBe(1);
    expect((await s.budget.get("question-1")).status).toBe("completed");
  });
});
