import type { DeltaForcePlanner } from "./delta-force-planner";
import { type DeltaArguments, type DeltaMap, type DeltaMode, type DeltaOperation, DeltaForceService } from "./delta-force-service";
import type { StructuredEvidence, ToolResult } from "./tools/tool";
import { normalizeVietnameseForRouting } from "./vietnamese-normalizer";

const MAP_NAMES: Record<DeltaMap, string> = {
  "zero-dam": "Zero Dam",
  "layali-grove": "Layali Grove",
  "space-city": "Space City",
  brakkesh: "Brakkesh",
  az3: "AZ3",
  "tide-prison": "Tide Prison",
};
const MAP_ALIASES: Array<[RegExp, DeltaMap]> = [
  [/\bzero dam\b/, "zero-dam"],
  [/\b(?:layali grove|layali)\b/, "layali-grove"],
  [/\bspace city\b/, "space-city"],
  [/\b(?:brakkesh|brakkest|brakesh)\b/, "brakkesh"],
  [/\baz3\b/, "az3"],
  [/\b(?:map )?dap\b/, "zero-dam"],
  [/\b(?:tide prison|map )?nguc\b/, "tide-prison"],
  [/\btide prison\b/, "tide-prison"],
];

interface DeltaCall {
  operation: DeltaOperation;
  args: DeltaArguments;
  selectMap?: DeltaMap;
}

export interface DeltaResearchResult {
  map?: DeltaMap;
  source: string;
  confidence: number;
}

export type DeltaAgentResult =
  | { kind: "handled"; content: string; operations: DeltaOperation[]; evidence: StructuredEvidence[]; webResearchPhases: number }
  | { kind: "mixed"; content: string; normalPrompt: string; operations: DeltaOperation[]; evidence: StructuredEvidence[]; webResearchPhases: number }
  | { kind: "escape"; normalPrompt: string }
  | { kind: "none" };

export interface DeltaForceAgentOptions {
  service: DeltaForceService;
  planner?: DeltaForcePlanner;
  researchEntity?: (query: string) => Promise<DeltaResearchResult | null>;
  onAliasCorrection?: (alias: string, map: DeltaMap) => void;
}

export class DeltaForceAgent {
  constructor(private readonly options: DeltaForceAgentOptions) {}

  isCandidate(prompt: string): boolean {
    return /^\s*dft\b/i.test(prompt);
  }

  async run(prompt: string): Promise<DeltaAgentResult> {
    const selected = /^dft\b/i.test(prompt.trim());
    const stripped = selected ? prompt.trim().replace(/^dft\b[\s:,-]*/i, "").trim() : prompt.trim();
    if (!selected) return { kind: "none" };
    if (!stripped) {
      return this.handled("Hỏi mình mã hôm nay, build súng, build phổ biến, map hoặc Auction House nhé.");
    }

    const { folded } = normalizeVietnameseForRouting(stripped);
    this.applyCorrection(folded);
    const parts = stripped.split(/\s+(?:và|va|với|voi|rồi|roi|sau đó|sau do|xong rồi|xong roi)\s+|\s*[;,]\s*/i).filter(Boolean);
    const deltaParts = parts.filter((part) => this.hasDeltaIntent(part));
    const normalParts = parts.filter((part) => !this.hasDeltaIntent(part));
    const working = deltaParts.length ? deltaParts.join(" với ") : stripped;

    const hasDeltaIntent = this.hasDeltaIntent(working);
    if (!hasDeltaIntent) {
      return selected ? { kind: "escape", normalPrompt: stripped } : { kind: "none" };
    }

    const plan = this.plan(working);
    let researchPhases = 0;
    const needsReasoning = Boolean(plan.unknownMap)
      || /\b(?:best|tot nhat|ngon nhat)\b/.test(folded)
      || plan.calls.length === 0;
    if (needsReasoning && this.options.planner) {
      const reasoned = await this.options.planner.plan(working);
      if (reasoned?.action === "escape") return { kind: "escape", normalPrompt: reasoned.normalPrompt };
      if (reasoned?.action === "plan") {
        plan.calls = reasoned.calls.map((call) => ({
          ...call,
          ...(call.operation === "delta_daily" && call.args.map ? { selectMap: call.args.map } : {}),
        }));
        plan.unsupportedCheap ||= reasoned.unsupported.length > 0;
        plan.unknownMap = undefined;
        if (reasoned.normalPrompt) normalParts.push(reasoned.normalPrompt);
      } else if (reasoned?.action === "clarify") {
        if (reasoned.researchQuery && this.options.researchEntity) {
          const researched = await this.options.researchEntity(reasoned.researchQuery);
          researchPhases = 1;
          if (researched?.map && researched.confidence >= 0.8) {
            plan.calls.push({ operation: "delta_map", args: { map: researched.map } });
            plan.unknownMap = undefined;
          }
        }
        if (plan.unknownMap || !plan.calls.length) {
          return this.handled(reasoned.clarification, [], [], researchPhases);
        }
      }
    }
    if (plan.unknownMap) {
      const researched = this.options.researchEntity
        ? await this.options.researchEntity(plan.unknownMap)
        : null;
      researchPhases = this.options.researchEntity ? 1 : 0;
      if (researched?.map && researched.confidence >= 0.8) {
        plan.calls.push({ operation: "delta_map", args: { map: researched.map } });
      } else {
        return this.handled("Bạn muốn map nào? Zero Dam, Layali Grove, Space City, Brakkesh, AZ3 hay Tide Prison?", [], [], researchPhases);
      }
    }

    const calls = this.dedupe(plan.calls).slice(0, 3);
    if (!calls.length) {
      return hasDeltaIntent
        ? this.handled("Bạn cần mã hôm nay, build súng, build phổ biến, map hay Auction House?", [], [], researchPhases)
        : { kind: "escape", normalPrompt: stripped };
    }

    const rendered: string[] = [];
    const evidence: StructuredEvidence[] = [];
    for (const call of calls) {
      try {
        const result = await this.options.service.execute(call.operation, {
          ...call.args,
          ...(call.operation === "delta_daily" && call.selectMap ? { map: call.selectMap } : {}),
        });
        evidence.push(...(result.metadata?.evidence ?? []));
        rendered.push(this.render(call, result));
      } catch {
        rendered.push(call.operation === "delta_loadout"
          ? "Chưa lấy được build lúc này."
          : "Phần DFT này đang lỗi, thử lại sau nhé.");
      }
    }
    if (plan.unsupportedCheap) {
      rendered.unshift("Mình không có dữ liệu giá/chỉ số, không thể xác nhận build nào rẻ hoặc tốt nhất nên không bịa nhé.");
    }

    const outcome = this.handled(rendered.filter(Boolean).join("\n\n"), calls.map(({ operation }) => operation), evidence, researchPhases);
    if (normalParts.length) {
      return { ...outcome, kind: "mixed", normalPrompt: normalParts.join(" và ") };
    }
    return outcome;
  }

  private plan(prompt: string): { calls: DeltaCall[]; unsupportedCheap: boolean; unknownMap?: string } {
    const { folded } = normalizeVietnameseForRouting(prompt);
    const calls: DeltaCall[] = [];
    const map = this.resolveMap(folded);
    const dailyIntent = /\b(?:ma phong|ma hom nay|code|daily)\b/.test(folded);
    const popularIntent = /\b(?:build|loadout)\b.*\b(?:pho bien|popular)\b|\b(?:pho bien|popular)\b.*\b(?:build|loadout)\b/.test(folded);
    const buildIntent = /\b(?:build|loadout)\b/.test(folded) && !popularIntent;
    const mapIntent = /\b(?:xem )?(?:map|ban do)\b/.test(folded) && !dailyIntent;
    const auctionIntent = /\b(?:auction|cho do|cho dau gia|xem gia|gia do|tang gia|giam gia)\b/.test(folded);

    if (popularIntent) calls.push({ operation: "delta_popular", args: { mode: this.resolveMode(folded) } });
    if (buildIntent) {
      const weapon = this.resolveWeapon(prompt);
      if (weapon) calls.push({ operation: "delta_loadout", args: { weapon, mode: this.resolveMode(folded) } });
    }
    if (dailyIntent) calls.push({ operation: "delta_daily", args: {}, selectMap: map });
    if (mapIntent && map) calls.push({ operation: "delta_map", args: { map } });
    if (auctionIntent) calls.push({ operation: "delta_auction", args: {} });

    const unknownMap = mapIntent && !map
      ? folded.match(/\b(?:map|ban do)\s+(.+)/)?.[1]?.trim()
      : undefined;
    return { calls, unsupportedCheap: /\b(?:re|cheap|gia thap)\b/.test(folded), unknownMap };
  }

  private render(call: DeltaCall, result: ToolResult): string {
    if (!result.ok) return result.error;
    if (call.operation !== "delta_daily" || !call.selectMap) return result.content;
    const facts = result.metadata?.evidence?.flatMap((item) => Array.isArray(item.result) ? item.result : []) ?? [];
    const wanted = MAP_NAMES[call.selectMap].toLocaleLowerCase("en");
    const fact = facts.find((item): item is { map: string; code: string } => {
      if (!item || typeof item !== "object") return false;
      const candidate = item as { map?: unknown; code?: unknown };
      return typeof candidate.map === "string" && typeof candidate.code === "string"
        && candidate.map.toLocaleLowerCase("en").replace(/^zero /, "") === wanted.replace(/^zero /, "");
    });
    return fact
      ? `**${MAP_NAMES[call.selectMap]} hôm nay:** \`${fact.code}\`\nhttps://deltaforcetools.gg`
      : `Chưa đọc được mã ${MAP_NAMES[call.selectMap]} hôm nay.\nhttps://deltaforcetools.gg`;
  }

  private hasDeltaIntent(prompt: string): boolean {
    const { folded } = normalizeVietnameseForRouting(prompt);
    return /\b(?:delta force|deltaforce|build|loadout|popular|pho bien|ma phong|code|daily|map|ban do|auction|cho do|cho dau gia|xem gia|gia do|tang gia|giam gia)\b/.test(folded)
      || MAP_ALIASES.some(([pattern]) => pattern.test(folded));
  }

  private resolveMap(folded: string): DeltaMap | undefined {
    return MAP_ALIASES.find(([pattern]) => pattern.test(folded))?.[1];
  }

  private resolveMode(folded: string): DeltaMode | undefined {
    if (/\b(?:hazard|hazard operations|operations)\b/.test(folded)) return "Hazard Operations";
    if (/\b(?:warfare|havoc warfare|havoc)\b/.test(folded)) return "Havoc Warfare";
    return undefined;
  }

  private resolveWeapon(prompt: string): string | undefined {
    return prompt.match(/\b(?:build|loadout)\s+([a-z0-9-]+)(?!\s*(?:phổ biến|pho bien|popular))/i)?.[1];
  }

  private dedupe(calls: DeltaCall[]): DeltaCall[] {
    const seen = new Set<string>();
    return calls.filter((call) => {
      const key = `${call.operation}:${JSON.stringify(call.args)}:${call.selectMap ?? ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private applyCorrection(folded: string): void {
    const correction = folded.match(/\b(?:khong phai|y toi la|dinh chinh)\s+(.+)$/)?.[1];
    if (!correction) return;
    const map = this.resolveMap(correction);
    if (!map) return;
    this.options.onAliasCorrection?.(correction, map);
  }

  private handled(
    content: string,
    operations: DeltaOperation[] = [],
    evidence: StructuredEvidence[] = [],
    webResearchPhases = 0,
  ): Extract<DeltaAgentResult, { kind: "handled" }> {
    return { kind: "handled", content, operations, evidence, webResearchPhases };
  }
}
