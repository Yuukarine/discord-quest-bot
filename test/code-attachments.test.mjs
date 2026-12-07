import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractCodeAttachments,
  PLATFORM_MAX_FILE_BYTES,
  StreamingCodeFenceExtractor,
} from "../src/code-attachments";
import { handleLLMQueueMessage } from "../src/llm-queue";
import { RequestBudget } from "../src/request-budget";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const dbs = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

const longTsCode = Array.from({ length: 30 }, (_, i) => `export const line${i} = ${i};`).join("\n");

describe("code-as-file attachments", () => {
  it("keeps short code blocks inline and extracts long blocks (>=25 lines or >=1200 chars) with secret redaction", () => {
    const shortInput = "Ví dụ ngắn:\n```js\nconsole.log('ok');\n```";
    const shortRes = extractCodeAttachments(shortInput, { platform: "discord" });
    expect(shortRes.attachments).toEqual([]);
    expect(shortRes.text).toBe(shortInput);

    const secretCode = `${longTsCode}\nconst key = "sk-1234567890abcdef123456";`;
    const longInput = `Giải pháp:\n\`\`\`ts\n${secretCode}\n\`\`\`\nXong nhé!`;
    const longRes = extractCodeAttachments(longInput, {
      platform: "discord",
      env: { LLM_API_KEY: "super-secret-token" },
    });
    expect(longRes.attachments).toHaveLength(1);
    expect(longRes.attachments[0]).toMatchObject({
      filename: "code-1.ts",
      language: "ts",
      lineCount: 31,
    });
    expect(longRes.attachments[0].content).not.toContain("sk-1234567890abcdef123456");
    expect(longRes.attachments[0].content).toContain("[REDACTED]");
    expect(longRes.text).toContain("code-1.ts");
    expect(longRes.text).not.toContain("export const line0");
  });

  it("enforces platform file byte limits (Discord 10 MiB / Telegram 50 MiB) and skips oversized blocks", () => {
    expect(PLATFORM_MAX_FILE_BYTES.discord).toBe(10 * 1024 * 1024);
    expect(PLATFORM_MAX_FILE_BYTES.telegram).toBe(50 * 1024 * 1024);
    const input = `\`\`\`py\n${"x = 1\n".repeat(100)}\`\`\``;
    const capped = extractCodeAttachments(input, { platform: "discord", maxFileBytes: 256 });
    expect(capped.attachments).toEqual([]);
    expect(capped.skippedOversize).toBe(1);
    expect(capped.text).toContain("```py");
  });

  it("extracts long code blocks incrementally across split SSE deltas without losing prose", () => {
    const extractor = new StreamingCodeFenceExtractor({ platform: "discord" });
    const parts = [
      "Mình viết file `",
      "`",
      "`ts\n",
      longTsCode.slice(0, 200),
      longTsCode.slice(200),
      "\n``",
      "`\nChạy bằng npm test.",
    ];
    let text = "";
    const files = [];
    for (const p of parts) {
      const seg = extractor.push(p);
      text += seg.text + (seg.trailingText ?? "");
      files.push(...seg.attachments);
    }
    const tail = extractor.flush();
    text += tail.text;
    files.push(...tail.attachments);

    expect(files).toHaveLength(1);
    expect(files[0].filename).toBe("code-1.ts");
    expect(files[0].content).toContain("export const line29 = 29;");
    expect(text).toContain("Mình viết file");
    expect(text).toContain("code-1.ts");
    expect(text).toContain("Chạy bằng npm test.");
  });

  it("delivers long code blocks as Discord multipart file attachments without splitting post-fence words", async () => {
    const db = new SQLiteD1();
    dbs.push(db);
    const budget = new RequestBudget(db);
    await budget.admit("code-file-discord", "333");
    const env = {
      LLM_USAGE_DB: db,
      LLM_API_KEY: "fixture-key",
      LLM_MODEL: "fixture-model",
      DISCORD_BOT_TOKEN: "fixture-bot-token",
    };

    const requests = [];
    const fetcher = vi.fn(async (url, init) => {
      requests.push({ url, init });
      return Response.json({ id: "9001" });
    });
    const provider = {
      async complete() { return ""; },
      async stream(_req, hooks) {
        await hooks.onDelta("Đây là mã nguồn:\n```ts\n");
        await hooks.onDelta(`${longTsCode}\n`);
        await hooks.onDelta("```\n\nV");
        await hooks.onDelta("ài điểm đáng nói!");
        return { emittedChars: 900, streamed: true };
      },
    };
    const ack = vi.fn();
    await handleLLMQueueMessage(
      { messages: [{ body: { requestKey: "code-file-discord", prompt: "viết code", guildId: "333", channelId: "555", userId: "303" }, ack, attempts: 1 }] },
      env,
      {},
      { fetch: fetcher, provider, chunkDelayMs: 0 },
    );

    expect(ack).toHaveBeenCalledOnce();
    const multipartReq = requests.find(r => r.init?.body instanceof FormData);
    expect(multipartReq).toBeDefined();
    const form = multipartReq.init.body;
    const payload = JSON.parse(String(form.get("payload_json")));
    expect(payload.content).toContain("code-1.ts");
    expect(payload.content.endsWith("V")).toBe(false);
    expect(payload.attachments).toEqual([{ id: 0, filename: "code-1.ts" }]);
    const uploaded = form.get("files[0]");
    expect(uploaded).toBeTruthy();
    expect(await uploaded.text()).toContain("export const line29 = 29;");

    const jsonReq = requests.find(r => typeof r.init?.body === "string");
    expect(JSON.parse(jsonReq.init.body).content).toBe("Vài điểm đáng nói!");
  });
});
