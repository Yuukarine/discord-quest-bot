import type { DeltaArguments, DeltaMap, DeltaOperation } from "./delta-force-service";
import { normalizeVietnameseForRouting } from "./vietnamese-normalizer";

export interface DeltaCapability {
  operation: DeltaOperation;
  delivery: "direct_data" | "web_handoff";
  description: string;
  required: readonly string[];
  optional: readonly string[];
  cannot: string;
}

export const DELTA_CAPABILITIES: readonly DeltaCapability[] = [
  { operation: "delta_loadout", delivery: "direct_data", description: "Return real upstream weapon loadout data.", required: ["weapon"], optional: ["mode"], cannot: "No invented build, price, or stat." },
  { operation: "delta_popular", delivery: "direct_data", description: "Return the first five upstream loadouts.", required: [], optional: ["mode"], cannot: "No invented popularity score or trend." },
  { operation: "delta_daily", delivery: "direct_data", description: "Return real daily codes from the existing homepage scraper.", required: [], optional: [], cannot: "No invented or historical code." },
  { operation: "delta_auction", delivery: "web_handoff", description: "Return the Auction House web-tool link.", required: [], optional: [], cannot: "No direct price, item, or trend data." },
  { operation: "delta_map", delivery: "web_handoff", description: "Return a verified interactive map link when available; report unsupported maps honestly.", required: [], optional: ["map"], cannot: "No invented map URL or direct loot, extract, spawn, or route data." },
] as const;

export const DELTA_FORCE_SKILL = [
  "Use direct data from delta_loadout, delta_popular, and delta_daily.",
  "For delta_auction and delta_map, hand off to the correct web-tool link; never claim direct data access.",
  "Never invent prices, trends, item data, map loot/extract/spawn data, builds, or codes.",
  "Ask one short clarification only when required. The agent may run up to three bounded operations and return authoritative outputs without factual LLM synthesis.",
].join(" ");

export type DeltaSkillRoute =
  | { operation: DeltaOperation; args: DeltaArguments }
  | { clarification: string }
  | null;

export interface DeltaSkillContext {
  instructions: string;
  capabilities: readonly DeltaCapability[];
  route: Exclude<DeltaSkillRoute, null>;
}

const MAP_ALIASES: Record<string, DeltaMap> = {
  "zero dam": "zero-dam",
  "layali grove": "layali-grove",
  "space city": "space-city",
  brakkesh: "brakkesh",
  az3: "az3",
  "tide prison": "tide-prison",
};

const modeFrom = (folded: string) => {
  if (/\b(?:havoc warfare|warfare)\b/.test(folded)) return "Havoc Warfare" as const;
  if (/\b(?:hazard operations|operations)\b/.test(folded)) return "Hazard Operations" as const;
  return undefined;
};

export const routeDeltaForceSkill = (prompt: string): DeltaSkillRoute => {
  const trimmed = prompt.trim();
  const { folded } = normalizeVietnameseForRouting(trimmed);
  const deltaNamed = /\b(?:delta\s*force|deltaforce|loadout)\b/i.test(trimmed);

  const marketHandoff = /\b(?:xem gia do|gia do|mon nao (?:tang|giam) gia(?: \d+ ngay)?)\b/.test(folded);
  const auctionIntent = /\bauction\b|cho dau gia|cho do|\bgia\b/.test(folded);
  if (marketHandoff || (deltaNamed && auctionIntent) || /^(?:auction|cho dau gia)(?: dau)?$/.test(folded)) {
    return { operation: "delta_auction", args: {} };
  }
  if (/\b(?:daily codes?|redeem codes?)\b|\bma(?: delta| dam| layali grove| brakkesh| space city| tide prison| az3| zero dam)? hom nay\b/.test(folded)) {
    
    return { operation: "delta_daily", args: {} };
  }
  const map = Object.entries(MAP_ALIASES).find(([name]) => folded.includes(name))?.[1];
  if (map || (deltaNamed && /\bmap\b|ban do/.test(folded)) || /^(?:map|ban do)(?: dau)?$/.test(folded)) {
    return { operation: "delta_map", args: map ? { map } : {} };
  }
  if (/\bpopular\b|pho bien/.test(folded) && /\b(?:build|loadout|delta\s*force|deltaforce)\b/.test(folded)) {
    return { operation: "delta_popular", args: { mode: modeFrom(folded) } };
  }
  const deltaBuild = /\bloadout\b/i.test(trimmed)
    || deltaNamed
    || /\bbuild\s+(?:súng|sung)\b/i.test(trimmed)
    || /\bbuild\s+(?=[a-z0-9-]*\d)[a-z0-9-]{2,}/i.test(trimmed)
    || /\bbuild\s+[A-Z]{2,}(?:\b|-)/.test(trimmed);
  if (deltaBuild && /\b(?:build|loadout)\b/.test(folded)) {
    const match = trimmed.match(/\b(?:build|loadout)\s+(.+?)(?=\s+(?:cho|giúp|giup|mode|havoc warfare|hazard operations)\b|$)/i);
    const weapon = match?.[1]?.replace(/^(?:súng|sung)\s*/i, "").trim();
    return weapon
      ? { operation: "delta_loadout", args: { weapon, mode: modeFrom(folded) } }
      : { clarification: "Bạn muốn build vũ khí nào?" };
  }
  return deltaNamed
    ? { clarification: "Bạn cần loadout, popular, mã hôm nay, auction hay map?" }
    : null;
};

export const loadDeltaForceSkill = (prompt: string): DeltaSkillContext | undefined => {
  const route = routeDeltaForceSkill(prompt);
  return route ? { instructions: DELTA_FORCE_SKILL, capabilities: DELTA_CAPABILITIES, route } : undefined;
};
