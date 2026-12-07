import { describe, expect, it, vi } from "vitest";
import { deliverToWorker, fetchGatewayBootstrap, loadDevVars, sendTyping, startGateway } from "../gateway/discord-gateway.mjs";
import { createHandler } from "../src/index";

const env = {
  DISCORD_BOT_TOKEN: "PRIVATE-token",
  DISCORD_BOT_USER_ID: "PRIVATE-user",
  STAGING_WORKER_URL: "https://staging.example.workers.dev",
  GATEWAY_SHARED_SECRET: "TEST-gateway-hmac-7ea64b9ff08b42d6a3d952",
};

describe("Gateway Node runtime", () => {
  it("validates HTTPS Worker configuration before connecting", () => {
    for (const url of ["http://worker.example", "https://key@worker.example", "https://worker.example?token=secret", "https://worker.example#fragment"]) {
      expect(() => startGateway({ ...env, STAGING_WORKER_URL: url })).toThrow("must be HTTPS");
    }
  });

  it("bounds typing transport and treats failures as best effort", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("network unavailable"));
    await expect(sendTyping("123", "fixture", fetcher)).resolves.toBeUndefined();
    expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: "error", method: "POST" });
    expect(fetcher.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("loads missing startup values without overriding process env", () => {
    const runtimeEnv = { DISCORD_BOT_TOKEN: "process-token" };
    loadDevVars(runtimeEnv, new URL("./fixtures/gateway.dev.vars", import.meta.url));

    expect(runtimeEnv).toMatchObject({
      DISCORD_BOT_TOKEN: "process-token",
      DISCORD_BOT_USER_ID: "file-user",
      STAGING_WORKER_URL: "https://worker.example",
      GATEWAY_SHARED_SECRET: "TEST-file-hmac-b87ed29e83314fdf80c9be63",
    });
  });

  it("retries bounded transient Worker failures and accepts a duplicate", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 409 }));

    await expect(deliverToWorker({
      body: JSON.stringify({ messageId: "PRIVATE-message", prompt: "PRIVATE-content" }),
      workerUrl: env.STAGING_WORKER_URL,
      sharedSecret: env.GATEWAY_SHARED_SECRET,
      fetcher,
      wait: vi.fn(),
    })).resolves.toBe("duplicate");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("authenticates /gateway/bootstrap via HMAC and returns sanitized Discord gateway metadata", async () => {
    const discordFetch = vi.fn(async (url) => {
      expect(String(url)).toBe("https://discord.com/api/v10/gateway/bot");
      return Response.json({
        url: "wss://gateway.discord.gg",
        shards: 1,
        session_start_limit: { total: 1000, remaining: 998, reset_after: 14400000, max_concurrency: 1 },
        extra_secret: "must-not-leak",
      });
    });
    const handler = createHandler({ fetch: discordFetch });
    const workerEnv = {
      GATEWAY_SHARED_SECRET: env.GATEWAY_SHARED_SECRET,
      DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN,
    };

    const unauth = await handler(new Request("https://staging.example.workers.dev/gateway/bootstrap", {
      method: "POST",
      body: JSON.stringify({ kind: "gateway_bootstrap" }),
    }), workerEnv, { waitUntil() {} });
    expect(unauth.status).toBe(401);

    const data = await fetchGatewayBootstrap({
      workerUrl: env.STAGING_WORKER_URL,
      sharedSecret: env.GATEWAY_SHARED_SECRET,
      fetcher: (url, init) => handler(new Request(url, init), workerEnv, { waitUntil() {} }),
    });
    expect(data).toEqual({
      url: "wss://gateway.discord.gg",
      shards: 1,
      session_start_limit: { total: 1000, remaining: 998, reset_after: 14400000, max_concurrency: 1 },
    });
    expect(JSON.stringify(data)).not.toContain("must-not-leak");
    expect(JSON.stringify(data)).not.toContain(env.DISCORD_BOT_TOKEN);
  });
});
