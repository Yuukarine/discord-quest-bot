import { afterEach, describe, expect, it, vi } from "vitest";
import { handleDashboardInteraction } from "../src/dashboard";
import workerDefault, { createHandler } from "../src/index";
import { redactSecrets } from "../src/safety";
import { verifyTelegramInitData } from "../src/telegram-webapp-auth";
import { detectImageMagicMime, fetchValidatedImages } from "../src/vision";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const dbs = [];
const ctx = { waitUntil(p) { return p; }, passThroughOnException() {} };
const BOT_TOKEN = "123456789:TEST_SEC_HARDENING_TOKEN_XYZ987654";

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

function makeEnv(overrides = {}) {
  const db = new SQLiteD1();
  dbs.push(db);
  return {
    BOT_OWNER_IDS: "101",
    LLM_USAGE_DB: db,
    LLM_QUEUE: { send: vi.fn(async () => undefined) },
    LLM_API_KEY: "fixture-llm-secret-key",
    LLM_MODEL: "fixture-model",
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: "tg-secret-hardening-test-0123456789",
    TELEGRAM_OWNER_IDS: "1001",
    TELEGRAM_BOT_USERNAME: "yuukarine_ai_bot",
    ...overrides,
  };
}

async function signInitData(user, botToken = BOT_TOKEN, authDate = Math.floor(Date.now() / 1000)) {
  const enc = new TextEncoder();
  const params = new URLSearchParams();
  params.set("auth_date", String(authDate));
  params.set("query_id", "AAHdF6IQAAAAAN0XohDhrOrc");
  params.set("user", JSON.stringify(user));

  const pairs = [];
  for (const [k, v] of params.entries()) pairs.push(`${k}=${v}`);
  pairs.sort();
  const dataCheckString = pairs.join("\n");

  const secretKey = await crypto.subtle.importKey(
    "raw",
    enc.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const derived = await crypto.subtle.sign("HMAC", secretKey, enc.encode(botToken));
  const checkKey = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(derived),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", checkKey, enc.encode(dataCheckString));
  const hex = Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2, "0")).join("");
  params.set("hash", hex);
  return params.toString();
}

describe("comprehensive security hardening and platform isolation regressions", () => {
  it("redacts /bot<id>:<token> Telegram URLs and common third-party API credentials", () => {
    const sample = [
      "GET https://api.telegram.org/bot987654321:AAH_FakeTelegramBotToken_1234567890abcdef/getMe",
      "github=ghp_1234567890abcdefghij1234567890",
      "slack=xoxb-123456789012-abcdefghij",
      "google=AIzaSyA1234567890abcdefghij1234567890abc",
      "aws=AKIAIOSFODNN7EXAMPLE",
    ].join("\n");

    const redacted = redactSecrets(sample, {});
    expect(redacted).not.toContain("AAH_FakeTelegramBotToken");
    expect(redacted).not.toContain("ghp_1234567890");
    expect(redacted).not.toContain("xoxb-123456789012");
    expect(redacted).not.toContain("AIzaSyA1234567890");
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted.match(/\[REDACTED\]/g)?.length).toBeGreaterThanOrEqual(5);
  });

  it("verifies binary image magic bytes and rejects HTML/SVG spoofed as image/png", async () => {
    expect(detectImageMagicMime(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(detectImageMagicMime(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(detectImageMagicMime(new TextEncoder().encode("GIF89a123"))).toBe("image/gif");
    expect(detectImageMagicMime(new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBP"))).toBe("image/webp");
    expect(detectImageMagicMime(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();

    const spoofedFetcher = vi.fn(async () => new Response("<html>not an image</html>", {
      headers: { "Content-Type": "image/png" },
    }));
    await expect(fetchValidatedImages(
      [{ url: "https://cdn.discordapp.com/attachments/1/2/fake.png", mimeType: "image/png" }],
      { fetcher: spoofedFetcher },
    )).rejects.toThrow("Invalid image magic signature");
  });

  it("enforces 2-hour initData replay window, rejects bot accounts and duplicate parameters", async () => {
    const now = Math.floor(Date.now() / 1000);
    const stale = await signInitData({ id: 1001, first_name: "Boss" }, BOT_TOKEN, now - 7_201);
    expect((await verifyTelegramInitData(stale, BOT_TOKEN, { nowSeconds: now })).ok).toBe(false);

    const fresh = await signInitData({ id: 1001, first_name: "Boss" }, BOT_TOKEN, now - 3_600);
    expect((await verifyTelegramInitData(fresh, BOT_TOKEN, { nowSeconds: now })).ok).toBe(true);

    const botUser = await signInitData({ id: 1001, is_bot: true, first_name: "Bot" }, BOT_TOKEN, now);
    expect((await verifyTelegramInitData(botUser, BOT_TOKEN, { nowSeconds: now })).ok).toBe(false);

    const smuggled = `${fresh}&user=%7B%22id%22%3A9999%7D`;
    expect((await verifyTelegramInitData(smuggled, BOT_TOKEN, { nowSeconds: now })).ok).toBe(false);
  });

  it("sets strict CSP frame-ancestors, Permissions-Policy, CSRF Origin guard, 413 body cap, and bidi sanitization on Telegram WebApp", async () => {
    const env = makeEnv();
    const sentTexts = [];
    const fetcher = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.text) sentTexts.push(body.text);
      return Response.json({ ok: true, result: { message_id: 777 } });
    });
    const handler = createHandler({ fetch: fetcher });

    // 1. HTML headers
    const htmlRes = await handler(new Request("https://worker.test/telegram/app", { method: "GET" }), env, ctx);
    expect(htmlRes.headers.get("content-security-policy")).toContain("frame-ancestors 'self' https://web.telegram.org https://*.telegram.org");
    expect(htmlRes.headers.get("content-security-policy")).toContain("object-src 'none'");
    expect(htmlRes.headers.get("permissions-policy")).toContain("camera=()");

    // 2. Worker /health security headers
    const healthRes = await handler(new Request("https://worker.test/health", { method: "GET" }), env, ctx);
    expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(healthRes.headers.get("cache-control")).toBe("no-store");

    const ownerInit = await signInitData({ id: 1001, first_name: "Boss" });

    // 3. Cross-origin POST rejected with 403 CSRF protection
    const csrfRes = await handler(new Request("https://worker.test/telegram/app/api/policy", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Origin": "https://evil.example",
        "X-Telegram-Init-Data": ownerInit,
      },
      body: JSON.stringify({ action: "pause_telegram" }),
    }), env, ctx);
    expect(csrfRes.status).toBe(403);

    // 4. Oversized payload rejected with 413
    const bigRes = await handler(new Request("https://worker.test/telegram/app/api/broadcast", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Origin": "https://worker.test",
        "X-Telegram-Init-Data": ownerInit,
      },
      body: JSON.stringify({ mode: "selected", targetIds: ["tg:-100111"], body: "x".repeat(40_000) }),
    }), env, ctx);
    expect(bigRes.status).toBe(413);

    // 5. Owner ID cannot be targeted by admins/update or admins/revoke
    const selfRevoke = await handler(new Request("https://worker.test/telegram/app/api/admins/revoke", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Origin": "https://worker.test",
        "X-Telegram-Init-Data": ownerInit,
      },
      body: JSON.stringify({ targetId: "tg:1001" }),
    }), env, ctx);
    expect(selfRevoke.status).toBe(400);

    // 6. Broadcast strips bidi/control spoofing characters
    const bcRes = await handler(new Request("https://worker.test/telegram/app/api/broadcast", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Origin": "https://worker.test",
        "X-Telegram-Init-Data": ownerInit,
      },
      body: JSON.stringify({
        mode: "selected",
        targetIds: ["tg:-100111"],
        body: "Xin chào\u202e\u0007 mọi người",
      }),
    }), env, ctx);
    expect(bcRes.status).toBe(200);
    expect(sentTexts[0]).not.toContain("\u202e");
    expect(sentTexts[0]).not.toContain("\u0007");
    expect(sentTexts[0]).toContain("Xin chào mọi người");
  });

  it("keeps Discord /dashboard strictly isolated from Telegram scopes and shows custom guild quota", async () => {
    const env = makeEnv();
    const now = Date.now();
    env.LLM_USAGE_DB.sqlite.prepare("INSERT INTO bot_ai_settings(scope_id, daily_quota_override) VALUES ('333', 500)").run();
    env.LLM_USAGE_DB.sqlite.prepare("INSERT INTO daily_ai_requests(guild_id, day, request_count) VALUES ('333', '2026-12-08', 1), ('tg:-100999', '2026-12-08', 1)").run();
    env.LLM_USAGE_DB.sqlite.prepare(
      "INSERT INTO ai_jobs(request_key, guild_id, day, exempt, created_at, status, outcome, finished_at) VALUES (?, ?, '2026-12-08', 1, ?, 'completed', 'answered', ?)",
    ).run("k-dis", "333", now, now + 50);
    env.LLM_USAGE_DB.sqlite.prepare(
      "INSERT INTO ai_jobs(request_key, guild_id, day, exempt, created_at, status, outcome, finished_at) VALUES (?, ?, '2026-12-08', 1, ?, 'completed', 'answered', ?)",
    ).run("k-tg", "tg:-100999", now, now + 50);

    const res = await handleDashboardInteraction({ type: 2, user: { id: "101" }, data: { name: "dashboard" } }, env);
    const data = await res.json();
    expect(data.data.content).toContain("Server 333");
    expect(data.data.content).toContain("/500");
    expect(data.data.content).not.toContain("tg:-100999");
  });

  it("purges >90-day audit rows in scheduled cron while keeping recent audit rows", async () => {
    const env = makeEnv();
    const now = Date.now();
    const oldTs = now - 95 * 24 * 60 * 60 * 1000;
    env.LLM_USAGE_DB.sqlite.prepare(
      "INSERT INTO bot_panel_audit(actor_id, action, target_id, detail, created_at) VALUES ('tg:1001', 'old_act', 'tg:-1', '', ?), ('tg:1001', 'new_act', 'tg:-1', '', ?)",
    ).run(oldTs, now);

    let pending;
    workerDefault.scheduled({}, env, { waitUntil(p) { pending = p; }, passThroughOnException() {} });
    await pending;

    const remaining = env.LLM_USAGE_DB.sqlite.prepare("SELECT action FROM bot_panel_audit").all();
    expect(remaining.map(r => r.action)).toEqual(["new_act"]);
  });
});
