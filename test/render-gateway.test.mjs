import { afterEach, describe, expect, it } from "vitest";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { renderPort, startRenderGateway } from "../gateway/render-gateway.mjs";

const active = [];
afterEach(async () => { await Promise.all(active.splice(0).map(x => x.shutdown())); });
function runtime(overrides = {}) {
  let connected = false;
  let resolveReady, rejectReady;
  let shutdowns = 0;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const signals = new EventEmitter();
  const result = startRenderGateway({ PORT: "10000" }, {
    start: () => ({ ready, isReady: () => connected, shutdown: async () => { shutdowns++; } }),
    signals, listenPort: 0, ...overrides,
  });
  active.push(result);
  return { ...result, signals, connect: () => { connected = true; resolveReady(); },
    disconnect: () => { connected = false; }, fail: rejectReady, count: () => shutdowns };
}
async function url(r) {
  if (!r.server.listening) await once(r.server, "listening");
  return `http://127.0.0.1:${r.server.address().port}`;
}
describe("Render gateway HTTP lifecycle", () => {
  it("validates Render PORT without starting Discord on invalid input", () => {
    expect(() => startRenderGateway({ GATEWAY_VALIDATE_ONLY: "1" })).toThrow("Validation-only");
    expect(renderPort()).toBe(10000); expect(renderPort("12345")).toBe(12345);
    for (const value of ["", "0", "65536", "-1", "1.2", "1e3", "abc", "80 "]) {
      let started = false;
      expect(() => startRenderGateway({ PORT: value }, { start: () => { started = true; } })).toThrow();
      expect(started).toBe(false);
    }
  });
  it("reports liveness before Discord login but not readiness", async () => {
    const r = runtime(); const base = await url(r);
    expect((await fetch(base + "/health")).status).toBe(200);
    const response = await fetch(base + "/ready");
    expect(response.status).toBe(503);expect(await response.json()).toEqual({ status: "not_ready" });
  });
  it("readiness follows connection state rather than first login only", async () => {
    const r = runtime(); const base = await url(r);r.connect();await r.ready;
    expect((await fetch(base + "/ready")).status).toBe(200);
    r.disconnect();expect((await fetch(base + "/ready")).status).toBe(503);
    r.connect();expect((await fetch(base + "/ready")).status).toBe(200);
  });
  it("returns fixed metadata, no secrets, with no-store and no HEAD body", async () => {
    const r = runtime();const base = await url(r);
    const response = await fetch(base + "/health?token=DO_NOT_ECHO");
    expect(await response.text()).toBe('{"status":"alive"}');
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await (await fetch(base + "/health", { method: "HEAD" })).text()).toBe("");
  });
  it("does not expose runtime routes or accept mutation methods", async () => {
    const r = runtime();const base = await url(r);
    expect((await fetch(base + "/gateway/messages")).status).toBe(404);
    expect((await fetch(base + "/health", { method: "POST", body: "PRIVATE" })).status).toBe(405);
  });
  it("shuts down HTTP and gateway exactly once on SIGTERM", async () => {
    const r = runtime();await url(r);r.connect();await r.ready;
    r.signals.emit("SIGTERM");await r.shutdown();await r.shutdown();
    expect(r.count()).toBe(1);expect(r.server.listening).toBe(false);
    expect(r.signals.listenerCount("SIGTERM")).toBe(0);
  });
  it("closes HTTP on Discord startup failure", async () => {
    const r = runtime();await url(r);r.fail(new Error("SENSITIVE_ERROR"));
    await expect(r.ready).rejects.toThrow("SENSITIVE_ERROR");
    await r.shutdown();expect(r.server.listening).toBe(false);expect(r.count()).toBe(1);
  });
  it("stops gateway if the HTTP listen fails", async () => {
    const occupied = createServer();occupied.listen(0,"0.0.0.0");await once(occupied,"listening");
    try {
      const r = runtime({ listenPort: occupied.address().port });r.connect();
      await expect(r.ready).rejects.toThrow("Render HTTP server unavailable");
      await r.shutdown();expect(r.count()).toBe(1);
    } finally { await new Promise(resolve => occupied.close(resolve)); }
  });
});

it("the real gateway readiness accessor follows the SDK and shutdown", async () => {
  const { startGateway } = await import("../gateway/discord-gateway.mjs");
  const { Events } = await import("discord.js");
  const client = new EventEmitter();let connected = false;
  client.user = { id: "123" };client.isReady = () => connected;
  client.login = async () => { connected = true; client.emit(Events.ClientReady); };
  client.destroy = async () => { connected = false; };
  const r = startGateway({ DISCORD_BOT_TOKEN: "TEST-token", DISCORD_BOT_USER_ID: "123",
    STAGING_WORKER_URL: "https://test.example.workers.dev",
    GATEWAY_SHARED_SECRET: "TEST-gateway-hmac-7ea64b9ff08b42d6a3d952" },
    { createClient: () => client, processSignals: new EventEmitter() });
  active.push(r);await r.ready;expect(r.isReady()).toBe(true);
  connected = false;expect(r.isReady()).toBe(false);
  connected = true;expect(r.isReady()).toBe(true);
  await r.shutdown();expect(r.isReady()).toBe(false);
});
