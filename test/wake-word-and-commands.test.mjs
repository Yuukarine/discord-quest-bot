import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Events, GatewayIntentBits } from "discord.js";
import { extractWakeWordPrompt as extractGatewayWakeWord } from "../gateway/gateway-core.mjs";
import { extractWakeWordPrompt as extractTsWakeWord } from "../src/discord-message-gateway";
import { gatewayClientOptions, startGateway } from "../gateway/discord-gateway.mjs";
import { commandDefinitions } from "../scripts/register-commands.mjs";
import {
  extractTelegramWakeWordPrompt,
  handleTelegramWebhook,
  TELEGRAM_COMMANDS,
} from "../src/telegram";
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

describe("Discord Gateway wake-word & Render MessageContent configuration", () => {
  it("enables ENABLE_MESSAGE_CONTENT_INTENT=1 in render.yaml and adds MessageContent intent when set", () => {
    const yaml = readFileSync(new URL("../render.yaml", import.meta.url), "utf8");
    expect(yaml).toContain("ENABLE_MESSAGE_CONTENT_INTENT");
    expect(gatewayClientOptions({ ENABLE_MESSAGE_CONTENT_INTENT: "1" }).intents).toContain(GatewayIntentBits.MessageContent);
  });

  it("dispatches guild 'Yuuka ...' without mention/reply, resolves other mentions, pulls replied-to ZIP, and ignores false positives", async () => {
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

    // 4. Non-trigger messages -> must NOT call deliver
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

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(3));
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
    expect(byId["8004"]).toBeUndefined();
    expect(byId["8005"]).toBeUndefined();
  });
});

describe("Telegram wake-word & streamlined command sets across platforms", () => {
  it("triggers Telegram group replies via 'Yuuka ...' without @mention/reply, supports media/reply fallback, and ignores retired commands", async () => {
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

    // 3. "Yuuka" caption on a photo with no text body -> uses photo fallback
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

    // 4. Retired commands + non-trigger messages must be completely ignored
    for (const [i, text] of [
      "/start",
      "/help",
      "/ask câu hỏi cũ",
      "/ping",
      "/profile",
      "Yuukarine ơi đi ăn",
      "Hôm nay test con Yuuka mượt quá",
    ].entries()) {
      await handleTelegramWebhook(tgReq({
        update_id: 10 + i,
        message: {
          message_id: 20 + i,
          from: { id: 3003, is_bot: false, first_name: "Chi" },
          chat: { id: -100777, type: "supergroup" },
          text,
        },
      }), env, fetcher);
    }

    expect(env.LLM_QUEUE.send).toHaveBeenCalledTimes(3);
    expect(env.LLM_QUEUE.send.mock.calls[0][0].prompt).toBe("hôm nay thời tiết sao?");
    expect(env.LLM_QUEUE.send.mock.calls[1][0].prompt).toBe("Docker Compose khác Dockerfile chỗ nào?");
    expect(env.LLM_QUEUE.send.mock.calls[2][0]).toMatchObject({
      prompt: "Mô tả hoặc phân tích hình ảnh này giúp mình.",
      images: [{ telegramFileId: "AgACAgUAAxkBAA99999999", mimeType: "image/jpeg" }],
    });
  });

  it("removes clutter commands (/ask, /ping, /profile, /start, /help) from both Discord & Telegram menus", () => {
    const discordGlobal = commandDefinitions("global").map(c => c.name);
    const discordGuild = commandDefinitions("guild").map(c => c.name);
    const tgCmds = TELEGRAM_COMMANDS.map(c => c.command);

    for (const removed of ["ask", "ping", "profile"]) {
      expect(discordGlobal).not.toContain(removed);
      expect(discordGuild).not.toContain(removed);
    }
    for (const removed of ["start", "help", "ask", "ping", "profile"]) {
      expect(tgCmds).not.toContain(removed);
    }
    expect(discordGlobal).toHaveLength(14);
    expect(discordGuild).toHaveLength(11);
    expect(tgCmds).toHaveLength(14);
  });
});
