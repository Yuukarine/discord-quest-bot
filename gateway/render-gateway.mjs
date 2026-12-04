import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { startGateway } from "./discord-gateway.mjs";

export function renderPort(value = "10000") {
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error("PORT must be an integer from 1 to 65535");
  }
  return Number(value);
}

export function startRenderGateway(env = process.env, {
  start = startGateway, makeServer = createServer, signals = process,
  // Ephemeral port injection is for local tests, never inferred from public input.
  listenPort,
} = {}) {
  const port = renderPort(env.PORT);
  if (env.GATEWAY_VALIDATE_ONLY === "1") throw new Error("Validation-only mode cannot run as a Render service");
  const gateway = start(env, { processSignals: { on() {}, off() {} } });
  let stopping = false;
  let shutdownPromise;
  const server = makeServer((request, response) => {
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const path = request.url?.split("?", 1)[0];
    let status = 404;
    let body = { status: "not_found" };
    if (!["GET", "HEAD"].includes(request.method)) {
      status = 405; body = { status: "method_not_allowed" };
      response.setHeader("Allow", "GET, HEAD");
    } else if (path === "/health") {
      status = stopping ? 503 : 200; body = { status: stopping ? "stopping" : "alive" };
    } else if (path === "/ready") {
      const ready = !stopping && gateway.isReady();
      status = ready ? 200 : 503; body = { status: ready ? "ready" : "not_ready" };
    }
    response.writeHead(status);
    response.end(request.method === "HEAD" ? undefined : JSON.stringify(body));
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  const signalShutdown = () => { void shutdown(); };
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    stopping = true;
    signals.off("SIGINT", signalShutdown);
    signals.off("SIGTERM", signalShutdown);
    shutdownPromise = Promise.allSettled([
      new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
      Promise.resolve().then(() => gateway.shutdown()),
    ]).then(() => undefined);
    return shutdownPromise;
  };
  signals.on("SIGINT", signalShutdown);
  signals.on("SIGTERM", signalShutdown);
  const listening = new Promise((resolve, reject) => {
    server.on("error", () => {
      reject(new Error("Render HTTP server unavailable"));
      void shutdown();
    });
    server.listen(listenPort ?? port, "0.0.0.0", () => {
      if (stopping) { server.close(); server.closeAllConnections?.(); }
      resolve();
    });
  });
  const ready = Promise.all([listening, gateway.ready]).then(() => undefined);
  ready.catch(() => { void shutdown(); });
  return { ready, shutdown, server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const runtime = startRenderGateway();
    runtime.ready.catch(() => {
      console.error(JSON.stringify({ component: "render-gateway", event: "startup_failed" }));
      process.exitCode = 1;
    });
  } catch {
    console.error(JSON.stringify({ component: "render-gateway", event: "configuration_invalid" }));
    process.exitCode = 1;
  }
}
