import { afterEach, describe, expect, it, vi } from "vitest";
import { getExtendedAIPolicy, handleSettingsInteraction } from "../src/bot-settings";
import { adminPanelView, handlePanelInteraction, panelView } from "../src/control-panel";
import { handleDashboardInteraction } from "../src/dashboard";
import { createHandler } from "../src/index";
import { getManagerProfile, hasCapability, MANAGER_PRESETS } from "../src/permissions";
import { SQLiteD1 } from "./sqlite-d1.mjs";

const dbs = [];
const ctx = { waitUntil() {}, passThroughOnException() {} };
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

function makeEnv(overrides = {}) {
  const db = new SQLiteD1();
  dbs.push(db);
  return {
    BOT_OWNER_IDS: "101",
    DISCORD_BOT_TOKEN: ["MTIzNDU2Nzg5MDEyMzQ1Njc4", "TEST01", "fixture_token_value"].join("."),
    GATEWAY_SHARED_SECRET: "TEST-gateway-hmac-granular-panel-0123456789",
    LLM_USAGE_DB: db,
    LLM_QUEUE: { send: vi.fn(async () => undefined) },
    LLM_API_KEY: "fixture-llm-key",
    LLM_MODEL: "fixture-model",
    ...overrides,
  };
}

const panelClick = (env, actor, customId, extra = {}, type = 3, fetcher = fetch) =>
  handlePanelInteraction({ type, user: { id: actor }, data: { custom_id: customId, ...extra } }, env, fetcher).then(r => r.json());

const panelCommand = (env, actor, name, fetcher = fetch) =>
  handlePanelInteraction({ type: 2, user: { id: actor }, data: { name } }, env, fetcher).then(r => r.json());

const allCustomIds = (res) => (res.data?.components ?? res.components ?? []).flatMap(r => r.components ?? []).map(c => c.custom_id);
const findConfirmId = (res) => allCustomIds(res).find(id => /^(?:panel|admin-panel):act_confirm:[0-9a-f]{32}$/.test(id));

function seedManager(env, userId = "202", preset = "moderator", capabilities = [...MANAGER_PRESETS[preset]], allowedScopes = "*") {
  const now = Date.now();
  env.LLM_USAGE_DB.sqlite.prepare("INSERT OR IGNORE INTO bot_managers(user_id, granted_by, created_at) VALUES (?, '101', ?)").run(userId, now);
  env.LLM_USAGE_DB.sqlite.prepare(
    `INSERT INTO bot_manager_profiles(user_id, preset, capabilities, allowed_scopes, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET preset = excluded.preset, capabilities = excluded.capabilities, allowed_scopes = excluded.allowed_scopes, updated_at = excluded.updated_at`,
  ).run(userId, preset, JSON.stringify(capabilities), allowedScopes === "*" ? "*" : JSON.stringify(allowedScopes), now);
}

describe("6-Tab Discord-Only Control Panel & Granular Manager RBAC", () => {
  it("renders 6 strictly Discord-only Owner DM tabs, blocks Telegram leakage, and preserves legacy panelView buttons", async () => {
    const env = makeEnv();
    seedManager(env, "202", "operator");
    seedManager(env, "tg:888", "operator"); // Telegram manager MUST NOT leak into Discord panel
    env.LLM_USAGE_DB.sqlite.prepare("INSERT INTO bot_ai_settings(scope_id, ai_enabled) VALUES ('333', 1), ('tg:-100555', 1)").run();

    const root = await panelView(env);
    expect(root.components[0].components.map(c => c.custom_id)).toEqual(["panel:refresh", "panel:grant", "panel:revoke"]);
    expect(root.components[2].components[0].custom_id).toBe("panel:tab");
    expect(root.components[2].components[0].options.map(o => o.value)).toEqual([
      "overview", "managers", "servers", "policy", "audit", "broadcast",
    ]);

    for (const tab of ["overview", "managers", "servers", "policy", "audit", "broadcast"]) {
      const view = await panelClick(env, "101", "panel:tab", { values: [tab] });
      expect(view.data.embeds[0].title).toBeTruthy();
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain(env.LLM_API_KEY);
      expect(serialized).not.toContain("tg:888");
      expect(serialized).not.toContain("tg:-100555");
    }

    // Discord-only pause leaves Telegram AI unaffected!
    const dcPause = await panelClick(env, "101", "panel:dc_ai_toggle");
    await panelClick(env, "101", findConfirmId(dcPause));
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "333", platform: "discord" })).allowed).toBe(false);
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "tg:-100555", platform: "telegram" })).allowed).toBe(true);

    // Friendly directory label + deep per-server feature switch from DM panel
    await panelClick(env, "101", "panel:srv_label_modal:333", {
      components: [{
        components: [
          { custom_id: "display_name", value: "Server Cộng Đồng" },
          { custom_id: "note", value: "Ưu tiên hỗ trợ" },
        ],
      }],
    }, 5);
    const featPreview = await panelClick(env, "101", "panel:srv_feat:mem:333");
    await panelClick(env, "101", findConfirmId(featPreview));
    const detail = await panelClick(env, "101", "panel:srv_select", { values: ["333"] });
    expect(detail.data.embeds[0].title).toContain("Server Cộng Đồng");
    expect(detail.data.embeds[0].fields[3].value).toContain("Trí nhớ 24h: **Bật**");
  });

  it("lets Owner customize a Manager's preset, 12 capabilities, and allowed_scopes with 120s confirmation + audit", async () => {
    const env = makeEnv();
    seedManager(env, "202", "moderator");

    // Owner opens Manager Detail and applies 'observer' preset -> requires confirmation first
    const preview = await panelClick(env, "101", "panel:mgr_preset:202:observer");
    const confirmId = findConfirmId(preview);
    expect(confirmId).toBeTruthy();
    // Not mutated before confirm
    expect((await getManagerProfile(env.LLM_USAGE_DB, "202")).preset).toBe("moderator");

    await panelClick(env, "101", confirmId);
    const afterPreset = await getManagerProfile(env.LLM_USAGE_DB, "202");
    expect(afterPreset.preset).toBe("observer");
    expect(await hasCapability(env, env.LLM_USAGE_DB, "202", "view_dashboard")).toBe(true);
    expect(await hasCapability(env, env.LLM_USAGE_DB, "202", "manage_guild_ai")).toBe(false);

    // Owner customizes exact capability subset via multi-select
    const capPreview = await panelClick(env, "101", "panel:mgr_caps:202", {
      values: ["view_dashboard", "manage_guild_ai", "clean_bot_messages"],
    });
    await panelClick(env, "101", findConfirmId(capPreview));
    const afterCustom = await getManagerProfile(env.LLM_USAGE_DB, "202");
    expect(afterCustom.preset).toBe("custom");
    expect(await hasCapability(env, env.LLM_USAGE_DB, "202", "manage_guild_ai")).toBe(true);
    expect(await hasCapability(env, env.LLM_USAGE_DB, "202", "manage_guild_memory")).toBe(false);
    expect(await hasCapability(env, env.LLM_USAGE_DB, "202", "clean_bot_messages")).toBe(true);

    // Owner restricts allowed_scopes to guild 333 only
    const scopePreview = await panelClick(env, "101", "panel:mgr_scope_modal:202", {
      components: [{ components: [{ custom_id: "scopes", value: "333" }] }],
    }, 5);
    await panelClick(env, "101", findConfirmId(scopePreview));
    expect(await hasCapability(env, env.LLM_USAGE_DB, "202", "manage_guild_ai", "333")).toBe(true);
    expect(await hasCapability(env, env.LLM_USAGE_DB, "202", "manage_guild_ai", "444")).toBe(false);

    // Audit recorded all 3 mutations without storing prompts/secrets
    const audits = env.LLM_USAGE_DB.sqlite.prepare("SELECT actor_id, action, target_id FROM bot_panel_audit ORDER BY id").all();
    expect(audits).toHaveLength(3);
    expect(audits.every(a => a.actor_id === "101" && a.action === "update_manager_perms" && a.target_id === "202")).toBe(true);
  });

  it("enforces Owner's global manager_policy_ceiling immediately over all Managers while preserving Owner access", async () => {
    const env = makeEnv();
    seedManager(env, "202", "moderator");
    expect(await hasCapability(env, env.LLM_USAGE_DB, "202", "use_moderation", "333")).toBe(true);

    // Owner removes use_moderation from global ceiling
    const ceilingPreview = await panelClick(env, "101", "panel:ceiling_set", {
      values: ["view_dashboard", "view_servers"],
    });
    await panelClick(env, "101", findConfirmId(ceilingPreview));

    // Manager immediately loses use_moderation and manage_guild_ai, keeps view_dashboard
    expect(await hasCapability(env, env.LLM_USAGE_DB, "202", "use_moderation", "333")).toBe(false);
    expect(await hasCapability(env, env.LLM_USAGE_DB, "202", "manage_guild_ai", "333")).toBe(false);
    expect(await hasCapability(env, env.LLM_USAGE_DB, "202", "view_dashboard", "333")).toBe(true);
    // Owner still passes everything
    expect(await hasCapability(env, env.LLM_USAGE_DB, "101", "use_moderation", "333")).toBe(true);
  });

  it("renders delegated Manager /admin-panel dynamically and blocks Owner-only actions", async () => {
    const env = makeEnv();
    seedManager(env, "202", "observer"); // only view_dashboard, view_servers, view_audit_logs

    const mgrPanel = await panelCommand(env, "202", "admin-panel");
    const tabSelect = mgrPanel.data.components.flatMap(r => r.components).find(c => c.custom_id === "admin-panel:tab");
    expect(tabSelect.options.map(o => o.value)).toEqual(["overview", "servers", "audit"]);
    // Broadcast/Managers/Policy/Telegram are NOT exposed to Observer
    expect(tabSelect.options.some(o => o.value === "broadcast")).toBe(false);
    expect(tabSelect.options.some(o => o.value === "managers")).toBe(false);

    // Manager trying to access Owner-only panel or Server Block or Broadcast All is denied
    const ownerTabAttempt = await panelClick(env, "202", "panel:tab", { values: ["managers"] });
    expect(ownerTabAttempt.data.content).toContain("chỉ dành cho chủ bot");
    const blockAttempt = await panelClick(env, "202", "admin-panel:srv_block:333");
    expect(blockAttempt.data.content).toContain("không hợp lệ");
    const bcAttempt = await panelClick(env, "202", "admin-panel:broadcast_modal", {
      components: [{
        components: [
          { custom_id: "target", value: "333" },
          { custom_id: "title", value: "Hi" },
          { custom_id: "body", value: "Test" },
        ],
      }],
    }, 5);
    expect(bcAttempt.data.content).toContain("không có quyền");

    // Grant send_announcement to Manager 202 restricted to guild 333 -> still CANNOT broadcast 'all' or guild 444!
    seedManager(env, "202", "custom", ["view_dashboard", "send_announcement"], ["333"]);
    const bcAllDenied = await panelClick(env, "202", "admin-panel:broadcast_modal", {
      components: [{
        components: [
          { custom_id: "target", value: "all" },
          { custom_id: "title", value: "Hi" },
          { custom_id: "body", value: "Test" },
        ],
      }],
    }, 5);
    expect(bcAllDenied.data.content).toContain("Chỉ chủ bot");

    const bcOtherDenied = await panelClick(env, "202", "admin-panel:broadcast_modal", {
      components: [{
        components: [
          { custom_id: "target", value: "444" },
          { custom_id: "title", value: "Hi" },
          { custom_id: "body", value: "Test" },
        ],
      }],
    }, 5);
    expect(bcOtherDenied.data.content).toContain("không có quyền");

    // Ordinary user gets null from adminPanelView
    expect(await adminPanelView(env, "999")).toBeNull();
  });

  it("allows Manager with emergency_pause_global to pause globally (after confirm) but NEVER resume", async () => {
    const env = makeEnv();
    seedManager(env, "202", "custom", ["emergency_pause_global"]);

    const open = await (await handleSettingsInteraction({
      type: 2, user: { id: "202" }, data: { name: "ai-control" },
    }, env)).json();
    expect(open.data.content).toContain("AI toàn bot");

    const pausePreview = await (await handleSettingsInteraction({
      type: 3, user: { id: "202" }, data: { custom_id: "ai-control:pause" },
    }, env)).json();
    const confirmId = pausePreview.data.components[0].components[0].custom_id;
    await handleSettingsInteraction({ type: 3, user: { id: "202" }, data: { custom_id: confirmId } }, env);
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "333" })).allowed).toBe(false);

    // Manager CANNOT resume!
    const resumeDenied = await (await handleSettingsInteraction({
      type: 3, user: { id: "202" }, data: { custom_id: "ai-control:resume" },
    }, env)).json();
    expect(resumeDenied.data.content).toContain("Chỉ chủ bot");
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "333" })).allowed).toBe(false);

    // Owner CAN resume
    const ownerResume = await (await handleSettingsInteraction({
      type: 3, user: { id: "101" }, data: { custom_id: "ai-control:resume" },
    }, env)).json();
    const ownerConfirm = ownerResume.data.components[0].components[0].custom_id;
    await handleSettingsInteraction({ type: 3, user: { id: "101" }, data: { custom_id: ownerConfirm } }, env);
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "333" })).allowed).toBe(true);
  });

  it("executes confirmed Broadcast with allowed_mentions: [] and Bot-Only Message Cleanup", async () => {
    const env = makeEnv();
    seedManager(env, "202", "custom", ["clean_bot_messages", "send_announcement"], ["333"]);
    env.LLM_USAGE_DB.sqlite.prepare("INSERT INTO bot_ai_settings(scope_id, ai_enabled) VALUES ('333', 1)").run();

    const deletedUrls = [];
    const postedPayloads = [];
    const fetcher = vi.fn(async (url, init) => {
      const s = String(url);
      if (s.endsWith("/users/@me")) return Response.json({ id: "9999" });
      if (s.includes("/channels/555/messages?limit=")) {
        return Response.json([
          { id: "100001", author: { id: "9999" } }, // bot
          { id: "100002", author: { id: "3003" } }, // member (MUST NOT delete!)
          { id: "100003", author: { id: "9999" } }, // bot
        ]);
      }
      if (init?.method === "DELETE") {
        deletedUrls.push(s);
        return new Response(null, { status: 204 });
      }
      if (s.endsWith("/guilds/333/channels")) {
        return Response.json([{ id: "555", type: 0, position: 0 }]);
      }
      if (s.endsWith("/channels/555/messages") && init?.method === "POST") {
        postedPayloads.push(JSON.parse(String(init.body)));
        return Response.json({ id: "bc-1" });
      }
      return Response.json({});
    });

    // Confirmed bot-only message cleanup
    const cleanPreview = await panelClick(env, "202", "admin-panel:clean_modal", {
      components: [{
        components: [
          { custom_id: "channel", value: "555" },
          { custom_id: "amount", value: "10" },
        ],
      }],
    }, 5, fetcher);
    const cleanConfirm = findConfirmId(cleanPreview);
    expect(cleanConfirm).toBeTruthy();
    const cleanResult = await panelClick(env, "202", cleanConfirm, {}, 3, fetcher);
    expect(cleanResult.data.content).toContain("**2** tin nhắn");
    expect(deletedUrls).toEqual([
      "https://discord.com/api/v10/channels/555/messages/100001",
      "https://discord.com/api/v10/channels/555/messages/100003",
    ]);

    // Confirmed single-guild Broadcast
    const bcPreview = await panelClick(env, "202", "admin-panel:broadcast_modal", {
      components: [{
        components: [
          { custom_id: "target", value: "333" },
          { custom_id: "title", value: "Bảo trì" },
          { custom_id: "body", value: "Hệ thống ổn định @everyone" },
        ],
      }],
    }, 5, fetcher);
    const bcConfirm = findConfirmId(bcPreview);
    const bcResult = await panelClick(env, "202", bcConfirm, {}, 3, fetcher);
    expect(bcResult.data.content).toContain("1/1");
    expect(postedPayloads[0].allowed_mentions).toEqual({ parse: [] });
  });

  it("enforces per-guild daily_quota_override, server block switch, and Native Channel Select + capability gating in /settings", async () => {
    const env = makeEnv();
    const handler = createHandler({ verify: async () => true });

    // Owner sets guild 333 quota override to 2 via panel
    const qPreview = await panelClick(env, "101", "panel:srv_quota_modal:333", {
      components: [{ components: [{ custom_id: "quota", value: "2" }] }],
    }, 5);
    await panelClick(env, "101", findConfirmId(qPreview));
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "333" })).dailyQuotaLimit).toBe(2);

    const ask = (id) => new Request("https://worker.test/", {
      method: "POST",
      body: JSON.stringify({
        id,
        type: 2,
        application_id: "444",
        token: "tok",
        guild_id: "333",
        channel_id: "555",
        member: { user: { id: "3003" } },
        data: { name: "ask", options: [{ name: "prompt", value: "hi" }] },
      }),
    });
    expect((await (await handler(ask("1"), env, ctx)).json())).toEqual({ type: 5 });
    expect((await (await handler(ask("2"), env, ctx)).json())).toEqual({ type: 5 });
    const third = await (await handler(ask("3"), env, ctx)).json();
    expect(third.data.content).toContain("2 request AI");

    // Owner blocks guild 333 -> AI requests immediately rejected
    const blkPreview = await panelClick(env, "101", "panel:srv_block:333");
    await panelClick(env, "101", findConfirmId(blkPreview));
    const blocked = await (await handler(ask("4"), env, ctx)).json();
    expect(blocked.data.content).toContain("chặn");

    // Unblock guild 333
    const unblkPreview = await panelClick(env, "101", "panel:srv_block:333");
    await panelClick(env, "101", findConfirmId(unblkPreview));

    // Native Channel Select (type 8) + shared/vision/codefile toggles in /settings
    const opened = await (await handleSettingsInteraction({
      type: 2, guild_id: "333", member: { user: { id: "101" } }, data: { name: "settings" },
    }, env)).json();
    const channelSelect = opened.data.components.flatMap(r => r.components).find(c => c.type === 8);
    expect(channelSelect.custom_id).toMatch(/^settings:channel-select:/);
    const s1 = await (await handleSettingsInteraction({
      type: 3, guild_id: "333", member: { user: { id: "101" } },
      data: { custom_id: channelSelect.custom_id, values: ["555", "666"] },
    }, env)).json();
    const sharedBtn = allCustomIds(s1).find(x => x.startsWith("settings:shared:"));
    const s2 = await (await handleSettingsInteraction({
      type: 3, guild_id: "333", member: { user: { id: "101" } }, data: { custom_id: sharedBtn },
    }, env)).json();
    const saveBtn = allCustomIds(s2).find(x => x.startsWith("settings:save:"));
    await handleSettingsInteraction({
      type: 3, guild_id: "333", member: { user: { id: "101" } }, data: { custom_id: saveBtn },
    }, env);
    const savedPolicy = await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "333", channelId: "555" });
    expect(savedPolicy.sharedContextMode).toBe("reply_and_thread");
    expect((await getExtendedAIPolicy(env.LLM_USAGE_DB, { guildId: "333", channelId: "777" })).allowed).toBe(false);

    // Manager with only manage_guild_memory on guild 333 CANNOT toggle AI or open /settings on guild 444 or view /dashboard without view_dashboard
    seedManager(env, "202", "custom", ["manage_guild_memory"], ["333"]);
    const otherGuild = await (await handleSettingsInteraction({
      type: 2, guild_id: "444", member: { user: { id: "202" } }, data: { name: "settings" },
    }, env)).json();
    expect(otherGuild.data.content).toContain("Chỉ chủ bot");

    const mgrSettings = await (await handleSettingsInteraction({
      type: 2, guild_id: "333", member: { user: { id: "202" } }, data: { name: "settings" },
    }, env)).json();
    const aiBtn = allCustomIds(mgrSettings).find(x => x.startsWith("settings:ai:"));
    const aiDenied = await (await handleSettingsInteraction({
      type: 3, guild_id: "333", member: { user: { id: "202" } }, data: { custom_id: aiBtn },
    }, env)).json();
    expect(aiDenied.data.content).toContain("chưa cấp quyền");

    const dashDenied = await (await handleDashboardInteraction({
      type: 2, guild_id: "333", member: { user: { id: "202" } }, data: { name: "dashboard" },
    }, env)).json();
    expect(dashDenied.data.content).toContain("quyền xem dashboard");
  });
});
