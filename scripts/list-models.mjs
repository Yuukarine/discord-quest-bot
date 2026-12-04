import { loadDevVars } from "../gateway/discord-gateway.mjs";
loadDevVars(process.env);
if (!process.env.LLM_API_KEY) throw new Error("Set LLM_API_KEY locally first");
const base = new URL(process.env.LLM_BASE_URL ?? "https://api.vilao.ai/v1");
if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) throw new Error("Invalid LLM_BASE_URL");
const response = await fetch(`${base.href.replace(/\/$/, "")}/models`, {
  redirect: "error", signal: AbortSignal.timeout(15_000),
  headers: { Authorization: `Bearer ${process.env.LLM_API_KEY}` },
});
if (!response.ok) throw new Error(`Models HTTP ${response.status}`);
const body = await response.json();
for (const model of body.data ?? []) if (typeof model.id === "string") console.log(model.id);
