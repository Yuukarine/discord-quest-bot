import { afterEach, describe, expect, it, vi } from "vitest";
import { getExtendedAIPolicy } from "../src/bot-settings";
import { createHandler } from "../src/index";
import { verifyTelegramInitData } from "../src/telegram-webapp-auth";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const dbs = [];
const ctx = { waitUntil() {}, passThroughOnException() {} };
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

const BOT_TOKEN = "123456789:TEST_WEBAPP_SIGNING_TOKEN_ABC123";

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
    TELEGRAM_WEBHOOK_SECRET: "tg-secret-webapp-test-0123456789",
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

describe("Telegram Mini App (WebApp) Auth, UI, RBAC & Strict Platform Isolation", () => {
  it("verifies official Telegram initData HMAC-SHA256 and rejects tampered/expired payloads", async () => {
    const now = Math.floor(Date.now() / 1000);
    const valid = await signInitData({ id: 1001, first_name: "Yuuka", username: "owner" }, BOT_TOKEN, now);
    const ok = await verifyTelegramInitData(valid, BOT_TOKEN, { nowSeconds: now });
    expect(ok).toEqual({
      ok: true,
      user: { userId: "1001", firstName: "Yuuka", lastName: "", username: "owner", authDate: now },
    });

    // Tampered user ID fails signature check
    const tampered = valid.replace("1001", "9999");
    expect((await verifyTelegramInitData(tampered, BOT_TOKEN, { nowSeconds: now })).ok).toBe(false);

    // Wrong bot token fails
    expect((await verifyTelegramInitData(valid, "999:WRONG_TOKEN", { nowSeconds: now })).ok).toBe(false);

    // Expired > 24h fails
    const expired = await signInitData({ id: 1001, first_name: "Old" }, BOT_TOKEN, now - 90_000);
    expect((await verifyTelegramInitData(expired, BOT_TOKEN, { nowSeconds: now })).ok).toBe(false);
  });

  it("serves mobile-first Mini App HTML with strict CSP and no leaked secrets", async () => {
    const env = makeEnv();
    const handler = createHandler();
    const res = await handler(new Request("https://worker.test/telegram/app", { method: "GET" }), env, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("https://telegram.org");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("telegram-web-app.js");
    expect(html).toContain("Yuuka · Quản lý Telegram");
    expect(html).not.toContain(env.LLM_API_KEY);
    expect(html).not.toContain(BOT_TOKEN);
  });

  it("blocks ordinary users (403) and gives Owner full Telegram-only control with ZERO Discord leakage", async () => {
    const env = makeEnv();
    const now = Date.now();
    // Seed Discord data that MUST NEVER appear in Telegram Mini App API
    env.LLM_USAGE_DB.sqlite.prepare("INSERT INTO bot_managers VALUES ('999777', '101', ?)").run(now);
    env.LLM_USAGE_DB.sqlite.prepare("INSERT INTO bot_ai_settings(scope_id, ai_enabled) VALUES ('888555', 1), ('tg:-100111', 1), ('tg:-100222', 1)").run();
    env.LLM_USAGE_DB.sqlite.prepare("INSERT INTO bot_directory_labels VALUES ('tg:-100111', 'telegram', 'scope', 'Nhóm Hỗ Trợ', 'VIP', ?)").run(now);

    const tgCalls = [];
    const fetcher = vi.fn(async (url, init) => {
      const body = init?.body instanceof FormData ? init.body : JSON.parse(String(init?.body ?? "{}"));
      tgCalls.push({ method: String(url).split("/").pop(), body });
      return Response.json({ ok: true, result: { message_id: 901 } });
    });
    const handler = createHandler({ fetch: fetcher });

    const callApi = async (path, initData, body) => {
      const res = await handler(new Request(`https://worker.test${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Init-Data": initData,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }), env, ctx);
      return { status: res.status, json: await res.json() };
    };

    // 1. Ordinary user rejected with 403
    const userInit = await signInitData({ id: 5555, first_name: "Random" });
    const denied = await callApi("/telegram/app/api/state", userInit);
    expect(denied.status).toBe(403);

    // 2. Owner loads full state — strictly Telegram only!
    const ownerInit = await signInitData({ id: 1001, first_name: "Boss" });
    const state = await callApi("/telegram/app/api/state", ownerInit);
    expect(state.status).toBe(200);
    expect(state.json.role).toBe("owner");
    expect(state.json.allowedTabs).toEqual(["overview", "admins", "groups", "broadcast", "settings", "audit"]);
    expect(JSON.stringify(state.json)).not.toContain("999777");
    expect(JSON.stringify(state.json)).not.toContain("888555");
    expect(state.json.groups.map(g => g.scopeId)).toEqual(["tg:-100111", "tg:-100222"]);
    expect(state.json.groups[0].displayName).toBe("Nhóm Hỗ Trợ");

    // 3. Owner grants a Telegram admin with friendly name, note, custom permissions, and single-group scope
    const granted = await callApi("/telegram/app/api/admins/grant", ownerInit, {
      tgUserId: "2002",
      displayName: "Minh Hỗ Trợ",
      note: "Chỉ trực nhóm Hỗ Trợ",
      capabilities: ["view_servers", "manage_guild_ai", "manage_quota_policy", "send_announcement", "emergency_pause_global"],
      allowedScopes: ["tg:-100111"],
    });
    expect(granted.status).toBe(200);

    // 4. Owner updates group settings, quota, and friendly label on tg:-100222
    const grpUpd = await callApi("/telegram/app/api/groups/update", ownerInit, {
      scopeId: "tg:-100222",
      displayName: "Nhóm Nội Bộ",
      note: "Team Dev",
      memoryEnabled: true,
      sharedContextMode: "reply_and_thread",
      dailyQuotaLimit: 500,
    });
    expect(grpUpd.status).toBe(200);
    const pol222 = await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "tg:-100222", platform: "telegram" });
    expect(pol222.memoryEnabled).toBe(true);
    expect(pol222.sharedContextMode).toBe("reply_and_thread");
    expect(pol222.dailyQuotaLimit).toBe(500);

    // 5. Owner sends announcement to a SINGLE selected group (-100111) with maintenance style
    const bcSingle = await callApi("/telegram/app/api/broadcast", ownerInit, {
      mode: "selected",
      targetIds: ["tg:-100111"],
      style: "maintenance",
      title: "Bảo trì 5 phút",
      body: "Hệ thống nâng cấp nhanh lúc 23h.",
    });
    expect(bcSingle.status).toBe(200);
    expect(bcSingle.json.sent).toBe(1);
    expect(tgCalls.some(c => c.method === "sendMessage" && c.body.chat_id === "-100111" && c.body.text.includes("Bảo trì 5 phút"))).toBe(true);
    expect(tgCalls.some(c => c.body.chat_id === "-100222")).toBe(false);

    // 6. Owner pauses Telegram AI via Mini App -> Discord AI stays ENABLED!
    const pauseTg = await callApi("/telegram/app/api/policy", ownerInit, { action: "pause_telegram" });
    expect(pauseTg.status).toBe(200);
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "tg:-100111", platform: "telegram" })).allowed).toBe(false);
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { isDM: true, platform: "telegram" })).allowed).toBe(false);
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "888555", platform: "discord" })).allowed).toBe(true);
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { isDM: true, platform: "discord" })).allowed).toBe(true);

    // 7. Delegated Telegram Manager (2002) logs in -> sees ONLY allowed tabs & allowed group tg:-100111!
    const mgrInit = await signInitData({ id: 2002, first_name: "Minh" });
    const mgrState = await callApi("/telegram/app/api/state", mgrInit);
    expect(mgrState.status).toBe(200);
    expect(mgrState.json.role).toBe("manager");
    expect(mgrState.json.allowedTabs).toEqual(["overview", "groups", "broadcast"]);
    expect(mgrState.json.groups.map(g => g.scopeId)).toEqual(["tg:-100111"]);

    // Manager CANNOT access Owner-only endpoints (admins, ceiling, block, broadcast all, resume)
    expect((await callApi("/telegram/app/api/admins/grant", mgrInit, { tgUserId: "3003" })).status).toBe(403);
    expect((await callApi("/telegram/app/api/ceiling", mgrInit, { capabilities: [] })).status).toBe(403);
    expect((await callApi("/telegram/app/api/groups/block", mgrInit, { scopeId: "tg:-100111", blocked: true })).status).toBe(403);
    expect((await callApi("/telegram/app/api/broadcast", mgrInit, { mode: "all", body: "Spam" })).status).toBe(403);
    expect((await callApi("/telegram/app/api/policy", mgrInit, { action: "resume_telegram" })).status).toBe(403);

    // Manager CANNOT edit or announce to out-of-scope group tg:-100222!
    expect((await callApi("/telegram/app/api/groups/update", mgrInit, { scopeId: "tg:-100222", aiEnabled: false })).status).toBe(403);
    expect((await callApi("/telegram/app/api/broadcast", mgrInit, { mode: "selected", targetIds: ["tg:-100222"], body: "No" })).status).toBe(403);

    // Manager CANNOT edit memory on tg:-100111 (only has manage_guild_ai + manage_quota_policy), CAN edit quota on tg:-100111!
    expect((await callApi("/telegram/app/api/groups/update", mgrInit, { scopeId: "tg:-100111", memoryEnabled: true })).status).toBe(403);
    expect((await callApi("/telegram/app/api/groups/update", mgrInit, { scopeId: "tg:-100111", dailyQuotaLimit: 300 })).status).toBe(200);

    // Owner resumes Telegram AI -> policy immediately reflects allowed: true & updated dailyQuotaLimit: 300
    expect((await callApi("/telegram/app/api/policy", ownerInit, { action: "resume_telegram" })).status).toBe(200);
    const resumedPol = await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "tg:-100111", platform: "telegram" });
    expect(resumedPol.allowed).toBe(true);
    expect(resumedPol.dailyQuotaLimit).toBe(300);

    // 8. Owner locks manage_quota_policy in global ceiling -> Manager immediately loses quota edit!
    const ceilRes = await callApi("/telegram/app/api/ceiling", ownerInit, {
      capabilities: ["view_servers", "manage_guild_ai", "send_announcement"],
    });
    expect(ceilRes.status).toBe(200);
    expect((await callApi("/telegram/app/api/groups/update", mgrInit, { scopeId: "tg:-100111", dailyQuotaLimit: 250 })).status).toBe(403);

    // 9. Owner revokes Manager 2002 -> immediately gets 403!
    const revRes = await callApi("/telegram/app/api/admins/revoke", ownerInit, { targetId: "tg:2002" });
    expect(revRes.status).toBe(200);
    expect((await callApi("/telegram/app/api/state", mgrInit)).status).toBe(403);
  });
});
