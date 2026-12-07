import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import { gatewayClientOptions, startGateway } from "../gateway/discord-gateway.mjs";

const env = { DISCORD_BOT_TOKEN: "PRIVATE-token", DISCORD_BOT_USER_ID: "123",
  STAGING_WORKER_URL: "https://staging.example.workers.dev", GATEWAY_SHARED_SECRET: "TEST-gateway-hmac-7ea64b9ff08b42d6a3d952" };
const active = [];
class FakeClient extends EventEmitter {
  user = { id: "123" };
  login = vi.fn(async () => { this.emit(Events.ClientReady); });
  destroy = vi.fn(async () => undefined);
}
const fixture = (changes = {}) => ({ id: "456", channelId: "789", guildId: "321", content: "<@123> PRIVATE-prompt",
  author: { id: "999", bot: false, system: false }, system: false, webhookId: null, ...changes });
const boot = (changes = {}) => {
  const client = new FakeClient();
  const processSignals = new EventEmitter();
  const options = { createClient: vi.fn(() => client), deliver: vi.fn(async () => "success"),
    typing: vi.fn(async () => undefined), processSignals, ...changes };
  const runtime = startGateway({ ...env }, options);
  active.push(runtime);
  return { client, options, runtime, processSignals };
};
afterEach(async () => {
  await Promise.all(active.splice(0).map((runtime) => runtime.shutdown()));
  vi.restoreAllMocks();
});

describe("official discord.js Gateway runtime", () => {
  it("uses minimal functional guild/channel + message + DM intents, never MessageContent", () => {
    expect(gatewayClientOptions()).toMatchObject({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages],
      partials: [Partials.Channel], allowedMentions: { parse: [] } });
    expect(gatewayClientOptions().intents).not.toContain(GatewayIntentBits.MessageContent);
  });
  it("routes real SDK-decoded guild and partial-DM messages without network/login", async () => {
    const client = new Client(gatewayClientOptions());
    client.user = client.users._add({ id: "123456789012345678", username: "fixturebot", discriminator: "0", bot: true });
    client.login = vi.fn(async () => { client.emit(Events.ClientReady); });
    const deliver = vi.fn(async () => "success");
    const runtime = startGateway({ ...env, DISCORD_BOT_USER_ID: client.user.id }, {
      createClient: () => client, deliver, typing: vi.fn(), processSignals: new EventEmitter(),
    });
    active.push(runtime);
    await runtime.ready;
    // SDK internals are used only to inject fixtures in this pinned-version compatibility test.
    const guild = client.guilds._add({ id: "223456789012345678", name: "fixture", unavailable: false });
    client.channels._add({ id: "323456789012345678", guild_id: guild.id, type: 0, name: "fixture" }, guild);
    const raw = { id: "423456789012345678", channel_id: "323456789012345678", guild_id: guild.id, type: 0,
      content: `<@${client.user.id}> hello`, author: { id: "523456789012345678", username: "fixture", discriminator: "0" },
      timestamp: "2026-12-05T00:00:00Z", mentions: [], mention_roles: [], attachments: [], embeds: [], flags: 0 };
    client.actions.MessageCreate.handle(raw);
    client.actions.MessageCreate.handle({ ...raw, id: "623456789012345678", guild_id: undefined,
      channel_id: "723456789012345678", channel_type: 1, content: "panel" });
    expect(client.channels.cache.size).toBeGreaterThan(0);
    expect([...client.channels.cache.values()].every((channel) => channel.messages.cache.size === 0)).toBe(true);
    await runtime.shutdown();
    const jobs = deliver.mock.calls.map(([job]) => JSON.parse(job.body));
    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({ guildId: guild.id, prompt: "hello" });
    expect(jobs[1]).not.toHaveProperty("guildId");
    expect(jobs[1].prompt).toBe("panel");
  });
  it.each([
    "short-secret", "x".repeat(31), "x".repeat(40),
    "LONG_RANDOM_GATEWAY_SHARED_SECRET_AT_LEAST_32_CHARACTERS",
    "CHANGE_ME_" + "f".repeat(64), "replace-me-" + "g".repeat(40),
    "YOUR_GATEWAY_SECRET_" + "r".repeat(40), "YOUR_GATEWAY_SHARED_SECRET_" + "r".repeat(40),
    "REPLACE_WITH_RANDOM_SECRET_" + "r".repeat(40), "example-secret-" + "t".repeat(40),
    "placeholder-" + "d".repeat(40), "TEST-hmac-" + "s".repeat(35) + "\n",
  ])("rejects weak/placeholder secret before SDK or network: %s", (weak) => {
    const createClient = vi.fn();
    expect(() => startGateway({ ...env, GATEWAY_SHARED_SECRET: weak, GATEWAY_VALIDATE_ONLY: "1" }, { createClient }))
      .toThrow("GATEWAY_SHARED_SECRET must have at least 32 characters");
    expect(createClient).not.toHaveBeenCalled();
  });
  it("does not construct/login a client during validate-only", async () => {
    const createClient = vi.fn();
    const runtime = startGateway({ ...env, GATEWAY_VALIDATE_ONLY: "1" }, { createClient });
    await runtime.ready;
    expect(createClient).not.toHaveBeenCalled();
    await runtime.shutdown();
  });
  it("checks authenticated identity before accepting any messages", async () => {
    const client = new FakeClient();
    client.user.id = "other";
    const { runtime, options } = boot({ createClient: () => client });
    client.emit(Events.MessageCreate, fixture());
    await expect(runtime.ready).rejects.toThrow("does not match");
    expect(options.deliver).not.toHaveBeenCalled();
    await runtime.shutdown();
    expect(client.destroy).toHaveBeenCalledOnce();
  });
  it("handles login errors without logging raw SDK errors/token", async () => {
    const client = new FakeClient();
    client.login.mockRejectedValue(new Error("PRIVATE-token invalid"));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { runtime } = boot({ createClient: () => client });
    await expect(runtime.ready).rejects.toThrow("Discord login failed");
    await runtime.shutdown();
    expect(log.mock.calls.flat().join(" ")).not.toContain("PRIVATE");
  });
  it("forwards actual guild/user identity and strips mention; skips non-mentioned guild content", async () => {
    const { client, options, runtime } = boot();
    await runtime.ready;
    client.emit(Events.MessageCreate, fixture({ id: "ignore", content: "not for the bot" }));
    client.emit(Events.MessageCreate, fixture());
    await vi.waitFor(() => expect(options.deliver).toHaveBeenCalledOnce());
    expect(JSON.parse(options.deliver.mock.calls[0][0].body)).toMatchObject({
      messageId: "456", channelId: "789", guildId: "321", userId: "999", prompt: "PRIVATE-prompt",
    });
    expect(options.typing).toHaveBeenCalledOnce();
  });
  it("forwards DM without mention, leaving role checks to Worker", async () => {
    const { client, options, runtime } = boot();
    await runtime.ready;
    client.emit(Events.MessageCreate, fixture({ guildId: null, content: "panel" }));
    await vi.waitFor(() => expect(options.deliver).toHaveBeenCalledOnce());
    expect(JSON.parse(options.deliver.mock.calls[0][0].body)).toMatchObject({ userId: "999", prompt: "panel" });
    expect(JSON.parse(options.deliver.mock.calls[0][0].body)).not.toHaveProperty("guildId");
  });
  it.each([
    { author: { id: "123" } }, { author: { id: "999", bot: true } },
    { author: { id: "999", system: true } }, { system: true }, { webhookId: "888" },
    { content: undefined }, { author: undefined },
  ])("ignores bot/system/webhook or incomplete messages %j", async (changes) => {
    const { client, options, runtime } = boot();
    await runtime.ready;
    client.emit(Events.MessageCreate, fixture(changes));
    await Promise.resolve();
    expect(options.deliver).not.toHaveBeenCalled();
    expect(options.typing).not.toHaveBeenCalled();
  });
  it("deduplicates replayed messages while the delivery is in flight", async () => {
    let complete;
    const deliver = vi.fn(() => new Promise((resolve) => { complete = resolve; }));
    const { client, runtime } = boot({ deliver });
    await runtime.ready;
    client.emit(Events.MessageCreate, fixture());
    client.emit(Events.MessageCreate, fixture());
    expect(deliver).toHaveBeenCalledOnce();
    complete("success");
    await runtime.shutdown();
  });
  it("typing failure cannot stop an authorized Worker delivery", async () => {
    const { client, options, runtime } = boot({ typing: vi.fn().mockRejectedValue(new Error("PRIVATE-network")) });
    await runtime.ready;
    client.emit(Events.MessageCreate, fixture());
    await runtime.shutdown();
    expect(options.deliver).toHaveBeenCalledOnce();
  });
  it("reports only fixed connection categories and removes signal/event listeners on shutdown", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { client, options, runtime, processSignals } = boot();
    await runtime.ready;
    client.emit(Events.ShardError, new Error("PRIVATE-token"));
    client.emit(Events.ShardDisconnect, { reason: "PRIVATE-reason" });
    client.emit(Events.ShardReconnecting, 0);
    client.emit(Events.ShardResume, 0, 1);
    client.emit(Events.MessageCreate, fixture());
    await runtime.shutdown();
    await runtime.shutdown();
    client.emit(Events.MessageCreate, fixture({ id: "new" }));
    expect(client.destroy).toHaveBeenCalledOnce();
    expect(options.deliver).toHaveBeenCalledOnce();
    expect(processSignals.listenerCount("SIGINT")).toBe(0);
    expect(processSignals.listenerCount("SIGTERM")).toBe(0);
    expect(client.listenerCount(Events.MessageCreate)).toBe(0);
    const output = log.mock.calls.flat().join(" ");
    expect(output).toContain("discord.js");
    expect(output).toContain("READY");
    expect(output).toContain("RESUMED");
    expect(output).not.toContain("PRIVATE");
  });
  it("logs sanitized Discord REST rateLimited metadata without secrets and removes rest listeners on shutdown", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const client = new FakeClient();
    client.rest = new EventEmitter();
    const { runtime } = boot({ createClient: () => client });
    await runtime.ready;
    client.rest.emit("rateLimited", {
      timeToReset: 420_000,
      global: true,
      method: "GET",
      route: "/gateway/bot",
      url: "https://discord.com/api/v10/gateway/bot?PRIVATE=1",
    });
    expect(client.rest.listenerCount("rateLimited")).toBe(1);
    await runtime.shutdown();
    expect(client.rest.listenerCount("rateLimited")).toBe(0);
    const output = log.mock.calls.flat().join(" ");
    expect(output).toContain("discord_rate_limited");
    expect(output).toContain("420000");
    expect(output).toContain("/gateway/bot");
    expect(output).not.toContain("PRIVATE");
  });
  it("exits startup cleanly via login watchdog when Discord login stalls (e.g. Render shared-IP 429)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const client = new FakeClient();
    client.login = vi.fn(() => new Promise(() => undefined));
    const { runtime } = boot({ createClient: () => client, loginTimeoutMs: 30 });
    await expect(runtime.ready).rejects.toThrow("Discord login timed out");
    await runtime.shutdown();
    expect(client.destroy).toHaveBeenCalledOnce();
    expect(log.mock.calls.flat().join(" ")).toContain("discord_login_timeout");
  });
  it("delegates /gateway/bot REST bootstrap to Worker /gateway/bootstrap to avoid Render Oregon shared-IP 429s", async () => {
    const client = new FakeClient();
    const directGet = vi.fn(async () => ({ url: "wss://direct.example", shards: 1 }));
    client.rest = Object.assign(new EventEmitter(), { get: directGet });
    const bootstrap = vi.fn(async () => ({
      url: "wss://gateway.discord.gg",
      shards: 1,
      session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 },
    }));
    const { runtime } = boot({ createClient: () => client, bootstrap });
    await runtime.ready;
    const info = await client.rest.get("/gateway/bot");
    expect(info.url).toBe("wss://gateway.discord.gg");
    expect(bootstrap).toHaveBeenCalledOnce();
    expect(directGet).not.toHaveBeenCalled();
    // Other routes still pass through to direct Discord REST
    await client.rest.get("/users/@me");
    expect(directGet).toHaveBeenCalledWith("/users/@me", undefined);
    await runtime.shutdown();
  });
});
