import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Events, GatewayIntentBits } from "discord.js";
import { extractWakeWordPrompt as extractGatewayWakeWord } from "../gateway/gateway-core.mjs";
import { extractWakeWordPrompt as extractTsWakeWord } from "../src/discord-message-gateway";
import {
  extractDiscordAudioRef,
  extractDiscordFileRefs,
  gatewayClientOptions,
  startGateway,
} from "../gateway/discord-gateway.mjs";
import { commandDefinitions } from "../scripts/register-commands.mjs";
import {
  extractTelegramWakeWordPrompt,
  handleTelegramWebhook,
  TELEGRAM_COMMANDS,
} from "../src/telegram";
import { fetchAndExtractFiles, parsePdfAndExtract } from "../src/file-attachments";
import { isImageGenerationIntent } from "../src/image-gen";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const BOT_TOKEN = "999:TEST-TELEGRAM-TOKEN";
const WEBHOOK_SECRET = "TEST-tg-wake-word-secret-1234567890";
const GW_ENV = {
  DISCORD_BOT_TOKEN: "TEST-discord-token",
  DISCORD_BOT_USER_ID: "123456789",
  STAGING_WORKER_URL: "https://staging.example.workers.dev",
  GATEWAY_SHARED_SECRET: "TEST-gateway-hmac-7ea64b9ff08b42d6a3d952",
  ENABLE_MESSAGE_CONTENT_INTENT: "1",
};

class FakeClient extends EventEmitter {
  user = { id: "123456789" };
  login = vi.fn(async () => { this.emit(Events.ClientReady); });
  destroy = vi.fn(async () => undefined);
}

const activeRuntimes = [];
const dbs = [];
afterEach(async () => {
  await Promise.all(activeRuntimes.splice(0).map(r => r.shutdown()));
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

function makeEnv() {
  const db = new SQLiteD1();
  dbs.push(db);
  return {
    BOT_OWNER_IDS: "101",
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_OWNER_IDS: "1001",
    TELEGRAM_BOT_USERNAME: "YuukaTestBot",
    LLM_USAGE_DB: db,
    LLM_QUEUE: { send: vi.fn().mockResolvedValue(undefined) },
    LLM_API_KEY: "test-key",
    LLM_MODEL: "test-model",
  };
}

const tgReq = (update) => new Request("https://worker.test/telegram/webhook", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
  },
  body: JSON.stringify(update),
});

function buildSamplePdf(streamText, compress = false) {
  const rawStream = Buffer.from(streamText, "latin1");
  const body = compress ? deflateSync(rawStream) : rawStream;
  const header = Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Length ${body.length}${compress ? " /Filter /FlateDecode" : ""} >>\nstream\n`,
    "latin1",
  );
  const footer = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
  return new Uint8Array(Buffer.concat([header, body, footer]));
}

describe("Waku-style Yuuka wake-word parsing (Discord Gateway + TS + Telegram parity)", () => {
  const positiveCases = [
    ["Yuuka hôm nay ăn gì?", "hôm nay ăn gì?"],
    ["yuuka, giải thích Docker đi", "giải thích Docker đi"],
    ["Yuuka: giúp mình fix lỗi này", "giúp mình fix lỗi này"],
    ["Yuuka ơi, xem giúp bài này với", "xem giúp bài này với"],
    ["Ê Yuuka cái này làm sao?", "cái này làm sao?"],
    ["Hey Yuuka! viết hàm sort đi", "viết hàm sort đi"],
    ["Alo yuuka - kiểm tra giúp mình", "kiểm tra giúp mình"],
    ["Yuuka", ""],
    ["Yuuka ơi", ""],
    ["Hôm nay ăn gì vậy Yuuka?", "Hôm nay ăn gì vậy?"],
    ["Cái này sửa sao Yuuka ơi!", "Cái này sửa sao"],
    ["Xem hộ ảnh này với, Yuuka", "Xem hộ ảnh này với"],
  ];

  const negativeCases = [
    "Hôm nay trời đẹp quá",
    "Hôm qua mình test con Yuuka thấy trả lời nhanh phết",
    "Yuukarine ơi đi chơi không",
    "Chào Yuukarine?",
    "yuuka-bot đang chạy ổn định",
    "yuuka-discord-gateway đã lên Render",
    "Check file src/yuuka nhé",
    "yuuka_ai là tên repo",
    "/ask Yuuka ơi",
    "/start",
    "/help",
    "",
    "   ",
  ];

  it("matches direct leading/trailing Yuuka addressing identically across all 3 runtimes", () => {
    for (const [input, expected] of positiveCases) {
      expect(extractGatewayWakeWord(input)).toBe(expected);
      expect(extractTsWakeWord(input)).toBe(expected);
      expect(extractTelegramWakeWordPrompt(input)).toBe(expected);
    }
  });

  it("avoids false triggers on usernames, hyphenated names, mid-sentence mentions, and slash commands", () => {
    for (const input of negativeCases) {
      expect(extractGatewayWakeWord(input)).toBeNull();
      expect(extractTsWakeWord(input)).toBeNull();
      expect(extractTelegramWakeWordPrompt(input)).toBeNull();
    }
  });
});

describe("Auto-detection of all data types & intents (PDF, audio, stickers, unsupported files, natural drawing)", () => {
  it("extracts text from both plain and FlateDecode-compressed PDFs and notes image-only scanned PDFs", async () => {
    const plainPdf = buildSamplePdf("BT /F1 12 Tf (Hello Yuuka PDF) Tj T* (Line two) Tj ET", false);
    const plainRes = await parsePdfAndExtract(plainPdf, "notes.pdf");
    expect(plainRes.kind).toBe("pdf");
    expect(plainRes.content).toContain("Hello Yuuka PDF");
    expect(plainRes.content).toContain("Line two");

    const flatePdf = buildSamplePdf("BT /F1 12 Tf (Compressed Report 2026) Tj ET", true);
    const flateRes = await parsePdfAndExtract(flatePdf, "report.pdf");
    expect(flateRes.kind).toBe("pdf");
    expect(flateRes.content).toContain("Compressed Report 2026");

    const scannedPdf = new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<< /Subtype /Image /Length 4 >>\nstream\nabcd\nendstream\n%%EOF");
    const scanRes = await parsePdfAndExtract(scannedPdf, "scan.pdf");
    expect(scanRes.kind).toBe("pdf");
    expect(scanRes.content).toContain("ảnh scan");

    // End-to-end fetchAndExtractFiles with PDF + secret redaction
    const secretPdf = buildSamplePdf("BT (API key: sk-1234567890abcdef123456) Tj ET", true);
    const fetched = await fetchAndExtractFiles(
      [{ url: "https://cdn.discordapp.com/attachments/1/2/spec.pdf", filename: "spec.pdf", mimeType: "application/pdf" }],
      {
        fetcher: vi.fn(async () => new Response(secretPdf, { headers: { "Content-Type": "application/pdf" } })),
        env: { LLM_API_KEY: "sk-1234567890abcdef123456" },
      },
    );
    expect(fetched).toHaveLength(1);
    expect(fetched[0].kind).toBe("pdf");
    expect(fetched[0].content).toContain("[REDACTED]");
    expect(fetched[0].content).not.toContain("sk-1234567890abcdef123456");
  });

  it("auto-detects natural Vietnamese/English drawing requests while excluding diagrams/code", () => {
    expect(isImageGenerationIntent("vẽ con mèo phi hành gia trên sao Hỏa")).toBe(true);
    expect(isImageGenerationIntent("vẽ cô gái anime tóc xanh dưới mưa")).toBe(true);
    expect(isImageGenerationIntent("tạo avatar phong cách cyberpunk")).toBe(true);
    expect(isImageGenerationIntent("draw a futuristic neon city")).toBe(true);
    expect(isImageGenerationIntent("vẽ sơ đồ kiến trúc hệ thống")).toBe(false);
    expect(isImageGenerationIntent("vẽ biểu đồ doanh thu bằng matplotlib")).toBe(false);
    expect(isImageGenerationIntent("vẽ mermaid flowchart đăng nhập")).toBe(false);
  });

  it("auto-detects Discord PDF, filename-inferred audio (.mp3), and unsupported attachment metadata (.mp4)", () => {
    const files = extractDiscordFileRefs(new Map([
      ["1", { url: "https://cdn.discordapp.com/attachments/1/2/doc.pdf", name: "doc.pdf", contentType: "application/pdf", size: 2048 }],
      ["2", { url: "https://cdn.discordapp.com/attachments/1/2/note.mp3", name: "note.mp3", contentType: "application/octet-stream", size: 2048 }],
    ]));
    expect(files).toHaveLength(1);
    expect(files[0].filename).toBe("doc.pdf");

    const audio = extractDiscordAudioRef(new Map([
      ["2", { url: "https://cdn.discordapp.com/attachments/1/2/note.mp3", name: "note.mp3", contentType: "application/octet-stream", size: 2048 }],
    ]));
    expect(audio).toEqual({ url: "https://cdn.discordapp.com/attachments/1/2/note.mp3", mimeType: "audio/mpeg" });
  });
});

describe("Discord Gateway wake-word & Render MessageContent configuration", () => {
  it("enables ENABLE_MESSAGE_CONTENT_INTENT=1 in render.yaml and adds MessageContent intent when set", () => {
    const yaml = readFileSync(new URL("../render.yaml", import.meta.url), "utf8");
    expect(yaml).toContain("ENABLE_MESSAGE_CONTENT_INTENT");
    expect(gatewayClientOptions({ ENABLE_MESSAGE_CONTENT_INTENT: "1" }).intents).toContain(GatewayIntentBits.MessageContent);
  });

  it("dispatches guild 'Yuuka ...' without mention/reply, resolves other mentions, pulls replied-to ZIP, notices unsupported .mp4, and ignores false positives", async () => {
    const client = new FakeClient();
    const deliver = vi.fn(async () => "success");
    const deliverAntiSpam = vi.fn(async () => undefined);
    const runtime = startGateway(GW_ENV, {
      createClient: () => client,
      deliver,
      deliverAntiSpam,
      typing: vi.fn(async () => undefined),
      processSignals: new EventEmitter(),
    });
    activeRuntimes.push(runtime);
    await runtime.ready;

    // 1. Direct leading wake-word with another user's mention inside (NO bot mention, NO reply)
    client.emit(Events.MessageCreate, {
      id: "8001",
      channelId: "789",
      guildId: "321",
      content: "Yuuka chào <@555> giúp mình",
      author: { id: "999", username: "minh", bot: false, system: false },
      mentions: { users: new Map([["555", { id: "555", displayName: "Lan" }]]) },
      system: false,
      webhookId: null,
    });

    // 2. Wake-word only ("Yuuka") replying to another user's message containing a ZIP archive
    client.emit(Events.MessageCreate, {
      id: "8002",
      channelId: "789",
      guildId: "321",
      content: "Yuuka ơi",
      author: { id: "999", username: "minh", bot: false, system: false },
      reference: { messageId: "7999" },
      fetchReference: vi.fn(async () => ({
        id: "7999",
        author: { id: "555", username: "lan" },
        content: "Mình mới nén source lên nè",
        attachments: new Map([
          ["a1", { url: "https://cdn.discordapp.com/attachments/1/2/src.zip", name: "src.zip", contentType: "application/zip", size: 4096 }],
        ]),
      })),
      system: false,
      webhookId: null,
    });

    // 3. Standalone greeting "Yuuka ơi" with no media/reply -> greets naturally
    client.emit(Events.MessageCreate, {
      id: "8003",
      channelId: "789",
      guildId: "321",
      content: "Yuuka ơi",
      author: { id: "999", username: "minh", bot: false, system: false },
      system: false,
      webhookId: null,
    });

    // 4. Unsupported video attachment with "Yuuka xem giúp" -> preserves clear unsupported metadata note
    client.emit(Events.MessageCreate, {
      id: "8006",
      channelId: "789",
      guildId: "321",
      content: "Yuuka xem clip này giúp mình",
      author: { id: "999", username: "minh", bot: false, system: false },
      attachments: new Map([
        ["v1", { url: "https://cdn.discordapp.com/attachments/1/2/demo.mp4", name: "demo.mp4", contentType: "video/mp4", size: 1024 }],
      ]),
      system: false,
      webhookId: null,
    });

    // 5. Non-trigger messages -> must NOT call deliver
    client.emit(Events.MessageCreate, {
      id: "8004",
      channelId: "789",
      guildId: "321",
      content: "Hôm qua test con Yuuka thấy ok đó",
      author: { id: "999", username: "minh", bot: false, system: false },
      system: false,
      webhookId: null,
    });
    client.emit(Events.MessageCreate, {
      id: "8005",
      channelId: "789",
      guildId: "321",
      content: "Yuukarine ơi chơi game không",
      author: { id: "999", username: "minh", bot: false, system: false },
      system: false,
      webhookId: null,
    });

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(4));
    const byId = Object.fromEntries(deliver.mock.calls.map(([arg]) => {
      const parsed = JSON.parse(arg.body);
      return [parsed.messageId, parsed];
    }));

    expect(byId["8001"].prompt).toBe("chào @Lan giúp mình");
    expect(byId["8002"].prompt).toBe("Đọc và phân tích nội dung tệp đính kèm này giúp mình.");
    expect(byId["8002"].files).toEqual([
      { url: "https://cdn.discordapp.com/attachments/1/2/src.zip", filename: "src.zip", mimeType: "application/zip", size: 4096 },
    ]);
    expect(byId["8002"].replyContextText).toContain("lan: Mình mới nén source lên nè");
    expect(byId["8003"].prompt).toBe("Yuuka ơi");
    expect(byId["8006"].replyContextText).toContain("demo.mp4 (video/mp4)");
    expect(byId["8004"]).toBeUndefined();
    expect(byId["8005"]).toBeUndefined();
  });
});

describe("Telegram zero-command groups, auto-detected media types & DM-only admin menus", () => {
  it("auto-detects text, photos, static stickers, PDFs, audio documents, and unsupported videos in Telegram groups while ignoring ALL group slash commands", async () => {
    const env = makeEnv();
    const fetcher = vi.fn(async () => Response.json({ ok: true, result: { message_id: 99 } }));

    // 1. Leading wake-word in supergroup
    await handleTelegramWebhook(tgReq({
      update_id: 1,
      message: {
        message_id: 10,
        from: { id: 3001, is_bot: false, first_name: "An" },
        chat: { id: -100777, type: "supergroup" },
        text: "Yuuka hôm nay thời tiết sao?",
      },
    }), env, fetcher);

    // 2. Trailing wake-word in supergroup
    await handleTelegramWebhook(tgReq({
      update_id: 2,
      message: {
        message_id: 11,
        from: { id: 3001, is_bot: false, first_name: "An" },
        chat: { id: -100777, type: "supergroup" },
        text: "Docker Compose khác Dockerfile chỗ nào Yuuka?",
      },
    }), env, fetcher);

    // 3. "Yuuka" caption on a photo with no text body -> photo fallback
    await handleTelegramWebhook(tgReq({
      update_id: 3,
      message: {
        message_id: 12,
        from: { id: 3002, is_bot: false, first_name: "Bình" },
        chat: { id: -100777, type: "supergroup" },
        caption: "Yuuka ơi",
        photo: [{ file_id: "AgACAgUAAxkBAA99999999", file_size: 4096 }],
      },
    }), env, fetcher);

    // 4. Reply to static WebP sticker with "Yuuka nhân vật nào đây"
    await handleTelegramWebhook(tgReq({
      update_id: 4,
      message: {
        message_id: 13,
        from: { id: 3003, is_bot: false, first_name: "Cường" },
        chat: { id: -100777, type: "supergroup" },
        text: "Yuuka nhân vật nào đây",
        reply_to_message: {
          message_id: 9,
          from: { id: 3001, is_bot: false, first_name: "An" },
          sticker: { file_id: "CAACAgUAAxkBAA12345678", file_size: 20000, is_animated: false, is_video: false },
        },
      },
    }), env, fetcher);

    // 5. Audio file sent as document (.mp3) with "Yuuka nghe hộ"
    await handleTelegramWebhook(tgReq({
      update_id: 5,
      message: {
        message_id: 14,
        from: { id: 3004, is_bot: false, first_name: "Dũng" },
        chat: { id: -100777, type: "supergroup" },
        caption: "Yuuka nghe hộ",
        document: { file_id: "BQACAgUAAxkBAA12345678", file_name: "meeting.mp3", mime_type: "application/octet-stream", file_size: 12000 },
      },
    }), env, fetcher);

    // 6. PDF document with "Yuuka tóm tắt"
    await handleTelegramWebhook(tgReq({
      update_id: 6,
      message: {
        message_id: 15,
        from: { id: 3005, is_bot: false, first_name: "Hà" },
        chat: { id: -100777, type: "supergroup" },
        caption: "Yuuka tóm tắt file này",
        document: { file_id: "BQACAgUAAxkBAA87654321", file_name: "baocao.pdf", mime_type: "application/pdf", file_size: 25000 },
      },
    }), env, fetcher);

    // 7. Unsupported video attachment with "Yuuka xem clip"
    await handleTelegramWebhook(tgReq({
      update_id: 7,
      message: {
        message_id: 16,
        from: { id: 3006, is_bot: false, first_name: "Khoa" },
        chat: { id: -100777, type: "supergroup" },
        caption: "Yuuka xem clip",
        video: { file_name: "clip.mp4", mime_type: "video/mp4", file_size: 500000 },
      },
    }), env, fetcher);

    // 8. ALL group slash commands + non-trigger messages must be completely ignored
    for (const [i, text] of [
      "/start",
      "/help",
      "/ask câu hỏi cũ",
      "/draw mèo",
      "/summary",
      "/settings",
      "/kb list",
      "/memory on",
      "/forget",
      "/quota",
      "/status",
      "/panel",
      "/clean 5",
      "/moderate mute 123 10",
      "/ping",
      "/profile",
      "Yuukarine ơi đi ăn",
      "Hôm nay test con Yuuka mượt quá",
    ].entries()) {
      await handleTelegramWebhook(tgReq({
        update_id: 20 + i,
        message: {
          message_id: 40 + i,
          from: { id: 1001, is_bot: false, first_name: "Owner" },
          chat: { id: -100777, type: "supergroup" },
          text,
        },
      }), env, fetcher);
    }

    expect(env.LLM_QUEUE.send).toHaveBeenCalledTimes(7);
    expect(env.LLM_QUEUE.send.mock.calls[0][0].prompt).toBe("hôm nay thời tiết sao?");
    expect(env.LLM_QUEUE.send.mock.calls[1][0].prompt).toBe("Docker Compose khác Dockerfile chỗ nào?");
    expect(env.LLM_QUEUE.send.mock.calls[2][0]).toMatchObject({
      prompt: "Mô tả hoặc phân tích hình ảnh này giúp mình.",
      images: [{ telegramFileId: "AgACAgUAAxkBAA99999999", mimeType: "image/jpeg" }],
    });
    expect(env.LLM_QUEUE.send.mock.calls[3][0]).toMatchObject({
      prompt: "nhân vật nào đây",
      images: [{ telegramFileId: "CAACAgUAAxkBAA12345678", mimeType: "image/webp" }],
    });
    expect(env.LLM_QUEUE.send.mock.calls[4][0]).toMatchObject({
      prompt: "nghe hộ",
      audio: { telegramFileId: "BQACAgUAAxkBAA12345678", mimeType: "audio/mpeg" },
    });
    expect(env.LLM_QUEUE.send.mock.calls[5][0]).toMatchObject({
      prompt: "tóm tắt file này",
      files: [{ telegramFileId: "BQACAgUAAxkBAA87654321", filename: "baocao.pdf", mimeType: "application/pdf", size: 25000 }],
    });
    expect(env.LLM_QUEUE.send.mock.calls[6][0].replyContextText).toContain("clip.mp4 (video/mp4)");
  });

  it("enforces zero server/group commands and keeps strictly 7 DM-only Owner/Admin commands on both platforms", () => {
    const discordGlobal = commandDefinitions("global");
    const discordGuild = commandDefinitions("guild");
    const tgCmds = TELEGRAM_COMMANDS.map(c => c.command);

    expect(discordGuild).toEqual([]);
    expect(discordGlobal).toHaveLength(7);
    expect(discordGlobal.every(c => c.contexts.length === 1 && c.contexts[0] === 1 && c.integration_types.length === 1 && c.integration_types[0] === 0)).toBe(true);
    expect(tgCmds).toEqual(["panel", "admin_panel", "ai_control", "dashboard", "status", "memory", "forget"]);
  });
});
