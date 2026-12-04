import { Conversations } from "./conversations";
import { getAIPolicy } from "./bot-settings";
import { APIProvider } from "./api-provider";
import type { LLMProvider, ProviderConfig } from "./llm";
import { createChannelMessage, editWebhookResponse } from "./discord-rest";
import { RequestBudget } from "./request-budget";
import { GUARD_UNAVAILABLE, REFUSAL, SafetyGuard, redactSecrets, safetyMode, type ChatContext, type SafetyConfig } from "./safety";
import { userTier, type PermissionConfig } from "./permissions";

export const AI_UNAVAILABLE = "API AI chưa trả về câu trả lời hợp lệ sau các lần thử. Bạn thử lại sau nhé.";

export interface LLMQueueMessage extends ChatContext {
  requestKey: string;
  prompt: string;
  userId?: string;
  applicationId?: string;
  interactionToken?: string;
}
export interface Env extends ProviderConfig, SafetyConfig, PermissionConfig {
  DISCORD_PUBLIC_KEY?: string;
  DISCORD_BOT_TOKEN?: string;
  GATEWAY_SHARED_SECRET?: string;
  LLM_USAGE_DB: D1Database;
  LLM_QUEUE?: Queue<LLMQueueMessage>;
}
export interface ConsumerDependencies {
  fetch?: typeof fetch;
  provider?: LLMProvider;
  guard?: Pick<SafetyGuard, "allows">;
}

export const AI_PAUSED = "AI đang tạm dừng hoặc kênh này không được phép dùng AI. Không gọi AI thêm; nhờ chủ bot/người quản lí kiểm tra /settings hoặc /ai-control.";
export const MEMORY_CHANGED = "Memory đã thay đổi hoặc vượt dung lượng kỹ thuật. Dùng /forget để bắt đầu mới, rồi gửi lại câu hỏi nhé.";

export async function handleLLMQueueMessage(batch: MessageBatch<LLMQueueMessage>, env: Env,
  _ctx: ExecutionContext, dependencies: ConsumerDependencies = {}): Promise<void> {
  const budget = new RequestBudget(env.LLM_USAGE_DB), conversations = new Conversations(env.LLM_USAGE_DB);
  const fetcher = dependencies.fetch ?? fetch;
  for (const message of batch.messages) {
    const job = message.body;
    if (!job || (!job.guildId && !job.isDM) || (job.isDM && !job.userId) || typeof job.requestKey !== "string" || typeof job.prompt !== "string"
      || !job.prompt.trim() || job.prompt.length > 4000) {
      message.ack?.(); continue;
    }
    let row = await budget.get(job.requestKey);
    if (!row || row.status === "completed") { message.ack?.(); continue; }
    // Revocation takes effect even for previously queued or cached DM jobs.
    if (job.isDM && await userTier(env, env.LLM_USAGE_DB, job.userId!) === "user") {
      await budget.delivery(job.requestKey, true); message.ack?.(); continue;
    }
    const binding = row.session_key ? { sessionKey: row.session_key, epoch: row.conversation_epoch } : undefined;
    // All jobs with a known session serialize, even when memory is disabled.
    if (binding && !await conversations.lock(binding.sessionKey, job.requestKey)) {
      message.retry?.({ delaySeconds: 120 }); continue;
    }
    try {
      if (row.status === "queued" || row.status === "generating") {
        if (!await budget.claim(job.requestKey, "generating")) {
          message.retry?.({ delaySeconds: 30 }); continue;
        }
        let content = GUARD_UNAVAILABLE, outcome = "guard_unavailable";
        let phase: "guard" | "answer" | "memory" = "guard";
        let history: import("./llm").ConversationTurn[] = [];
        try {
          const policy = await getAIPolicy(env.LLM_USAGE_DB, job);
          if (!policy.allowed) { content = AI_PAUSED; outcome = "paused"; }
          else {
            phase = "memory";
            history = binding && policy.memoryEnabled ? await conversations.history(binding) : [];
            // Every actual provider/guard fetch rechecks pause; do not dispatch a retry after pause.
            const aiFetch: typeof fetch = async (input, init) => {
              const current = await getAIPolicy(env.LLM_USAGE_DB, job);
              if (!current.allowed) throw new Error("AI paused");
              if (history.length && binding) {
                const state = await conversations.state(binding.sessionKey);
                if (!current.memoryEnabled || state?.enabled !== 1 || state.epoch !== binding.epoch) throw new Error("Conversation changed");
              }
              return fetcher(input, init);
            };
            const guard = dependencies.guard ?? new SafetyGuard(env, undefined, aiFetch);
            const mode = safetyMode(env, job);
            phase = "guard";
            // Classify the entire context as untrusted data, not just the latest question.
            const input = history.length ? JSON.stringify({ history, prompt: job.prompt }) : job.prompt;
            if (!await guard.allows(input, mode, "input")) { content = REFUSAL; outcome = "blocked_input"; }
            else {
              phase = "answer";
              if (!(await getAIPolicy(env.LLM_USAGE_DB, job)).allowed) throw new Error("AI paused");
              const provider = dependencies.provider ?? new APIProvider(env, aiFetch);
              const result = redactSecrets(await provider.complete({ prompt: job.prompt, ...(history.length ? { history } : {}) }), env);
              phase = "guard";
              if (await guard.allows(result, mode, "output")) { content = result; outcome = "answered"; }
              else { content = REFUSAL; outcome = "blocked_output"; }
            }
          }
        } catch {
          // Fail closed. Only categories are logged, never prompts, output or upstream errors.
          content = phase === "memory" ? MEMORY_CHANGED : phase === "answer" ? AI_UNAVAILABLE : GUARD_UNAVAILABLE;
          outcome = phase === "memory" ? "memory_unavailable" : phase === "answer" ? "answer_unavailable" : "guard_unavailable";
          console.error(JSON.stringify({ component: "ai", category: outcome }));
        }
        // A pause arriving during an in-flight call suppresses its answer, not the control panel.
        if (!(await getAIPolicy(env.LLM_USAGE_DB, job)).allowed) { content = AI_PAUSED; outcome = "paused"; }
        await budget.generated(job.requestKey, content, outcome);
        row = await budget.get(job.requestKey);
      }
      if (!row?.content || !await budget.claim(job.requestKey, "delivering")) {
        message.retry?.({ delaySeconds: 30 }); continue;
      }
      // Recheck DM authorization and AI policy before every delivery attempt too.
      if (job.isDM && await userTier(env, env.LLM_USAGE_DB, job.userId!) === "user") {
        await budget.delivery(job.requestKey, true); message.ack?.(); continue;
      }
      let content = row.content, outcome = row.outcome;
      const policy = await getAIPolicy(env.LLM_USAGE_DB, job);
      if (binding?.epoch !== null && binding?.epoch !== undefined && outcome === "answered") {
        const current = await conversations.state(binding.sessionKey);
        if (!policy.memoryEnabled || current?.enabled !== 1 || current.epoch !== binding.epoch) {
          content = MEMORY_CHANGED; outcome = "memory_changed";
          await budget.generated(job.requestKey, content, outcome);
          if (!await budget.claim(job.requestKey, "delivering")) { message.retry?.({ delaySeconds: 30 }); continue; }
        }
      }
      if (!policy.allowed && outcome !== "paused") {
        content = AI_PAUSED; outcome = "paused";
        // Cache the deterministic notice rather than ever releasing a paused cached answer later.
        await budget.generated(job.requestKey, content, outcome);
        if (!await budget.claim(job.requestKey, "delivering")) { message.retry?.({ delaySeconds: 30 }); continue; }
      }
      const components = binding && policy.memoryEnabled && outcome === "answered" ? await conversations.controls(binding) : [];
      const deliveryFetch: typeof fetch = async (input, init) => {
        const currentPolicy = await getAIPolicy(env.LLM_USAGE_DB, job);
        if (outcome === "answered") {
          if (!currentPolicy.allowed) throw new Error("AI paused before delivery chunk");
          if (binding?.epoch !== null && binding?.epoch !== undefined) {
            const state = await conversations.state(binding.sessionKey);
            if (!currentPolicy.memoryEnabled || state?.enabled !== 1 || state.epoch !== binding.epoch) throw new Error("Memory changed before delivery chunk");
          }
        }
        if (job.isDM && await userTier(env, env.LLM_USAGE_DB, job.userId!) === "user") throw new Error("DM authorization revoked");
        return fetcher(input, init);
      };
      try {
        if (job.applicationId && job.interactionToken) {
          await editWebhookResponse(job.applicationId, job.interactionToken, content, deliveryFetch, components);
        } else if (job.channelId) {
          await createChannelMessage(job.channelId, content, env.DISCORD_BOT_TOKEN, deliveryFetch, job.requestKey, components);
        } else throw new Error("Missing reply target");
      } catch {
        await budget.delivery(job.requestKey, false);
        throw new Error("Discord delivery failed; cached safe result retained for retry");
      }
      await budget.delivery(job.requestKey, true);
      if (binding && policy.memoryEnabled && outcome === "answered") {
        // Store only redacted, guard-approved, delivered turns. Epoch checks defeat concurrent /forget.
        try { await conversations.remember(binding, job.requestKey, redactSecrets(job.prompt, env), content, Date.now(), job); }
        catch { console.error(JSON.stringify({component:"ai", category:"memory_write_unavailable"})); }
      }
      message.ack?.();
      console.log(JSON.stringify({ component: "ai", category: "delivered" }));
    } catch (error) {
      if (message.attempts >= 13) {
        // A permanently failing head job must not block every later session job forever.
        await budget.abandon(job.requestKey);
        message.ack?.();
        console.error(JSON.stringify({component:"ai", category:"delivery_exhausted"}));
      } else throw error;
    } finally {
      if (binding) await conversations.unlock(binding.sessionKey, job.requestKey);
    }
  }
}
