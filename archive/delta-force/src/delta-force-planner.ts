import { DELTA_CAPABILITIES, DELTA_FORCE_SKILL } from "./delta-force-skill";
import type { DeltaArguments, DeltaOperation } from "./delta-force-service";
import type { LLMProvider } from "./llm";

export interface DeltaPlannedCall {
  operation: DeltaOperation;
  args: DeltaArguments;
}

export type DeltaReasoningPlan =
  | { action: "plan"; calls: DeltaPlannedCall[]; unsupported: string[]; normalPrompt?: string }
  | { action: "clarify"; clarification: string; researchQuery?: string }
  | { action: "escape"; normalPrompt: string };

const OPERATIONS = new Set<DeltaOperation>(DELTA_CAPABILITIES.map(({ operation }) => operation));

export const DELTA_REASONING_SYSTEM_PROMPT = [
  DELTA_FORCE_SKILL,
  "You are a bounded Delta Force planner, not an answer writer.",
  `Capabilities: ${JSON.stringify(DELTA_CAPABILITIES)}.`,
  "Return JSON only. Shape: {action:'plan'|'clarify'|'escape',calls:[{operation,args}],unsupported:string[],normalPrompt?:string,clarification?:string,researchQuery?:string}.",
  "Select at most 3 operations. Never output factual game answers or evidence. Tools are authoritative. Mark cheap/best/price/stat/trend constraints unsupported when no capability supplies them. Use clarify/researchQuery for an unresolved entity; never guess an alias. Use escape only when the request is not about Delta Force.",
].join(" ");

export class DeltaForcePlanner {
  constructor(private readonly provider: LLMProvider) {}

  async plan(originalPrompt: string): Promise<DeltaReasoningPlan | null> {
    try {
      const response = await this.provider.complete({
        prompt: originalPrompt,
        systemPrompt: DELTA_REASONING_SYSTEM_PROMPT,
        jsonMode: true,
        maxTokens: 300,
        timeoutMs: 15_000,
      });
      return validatePlan(JSON.parse(response.content) as Record<string, unknown>);
    } catch {
      return null;
    }
  }
}

const validatePlan = (value: Record<string, unknown>): DeltaReasoningPlan | null => {
  if (value.action === "escape" && typeof value.normalPrompt === "string" && value.normalPrompt.trim()) {
    return { action: "escape", normalPrompt: value.normalPrompt.trim() };
  }
  if (value.action === "clarify" && typeof value.clarification === "string" && value.clarification.trim()) {
    return {
      action: "clarify",
      clarification: value.clarification.trim(),
      ...(typeof value.researchQuery === "string" && value.researchQuery.trim()
        ? { researchQuery: value.researchQuery.trim() }
        : {}),
    };
  }
  if (value.action !== "plan" || !Array.isArray(value.calls)) return null;
  const calls = value.calls.slice(0, 3).flatMap((candidate): DeltaPlannedCall[] => {
    if (!candidate || typeof candidate !== "object") return [];
    const call = candidate as { operation?: unknown; args?: unknown };
    if (typeof call.operation !== "string" || !OPERATIONS.has(call.operation as DeltaOperation)) return [];
    const args = call.args && typeof call.args === "object" ? call.args as Record<string, unknown> : {};
    const cleanArgs: DeltaArguments = {};
    if (typeof args.weapon === "string" && args.weapon.trim()) cleanArgs.weapon = args.weapon.trim();
    if (args.mode === "Havoc Warfare" || args.mode === "Hazard Operations") cleanArgs.mode = args.mode;
    if (["zero-dam", "layali-grove", "space-city", "brakkesh", "az3", "tide-prison"].includes(String(args.map))) {
      cleanArgs.map = args.map as DeltaArguments["map"];
    }
    if (call.operation === "delta_loadout" && !cleanArgs.weapon) return [];
    return [{ operation: call.operation as DeltaOperation, args: cleanArgs }];
  });
  if (!calls.length) return null;
  return {
    action: "plan",
    calls,
    unsupported: Array.isArray(value.unsupported)
      ? value.unsupported.filter((item): item is string => typeof item === "string").slice(0, 3)
      : [],
    ...(typeof value.normalPrompt === "string" && value.normalPrompt.trim()
      ? { normalPrompt: value.normalPrompt.trim() }
      : {}),
  };
};
