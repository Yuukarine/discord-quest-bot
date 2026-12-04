import { describe, expect, it, vi } from "vitest";
import { DeltaForceAgent } from "../src/delta-force-agent";
import type { DeltaArguments, DeltaOperation } from "../src/delta-force-service";
import type { ToolResult } from "../src/tools/tool";

const dailyEvidence = [{
  source: "https://deltaforcetools.gg",
  fetchedAt: "2026-01-01T00:00:00.000Z",
  entity: "daily-codes",
  result: [
    { map: "Dam", code: "1234", date: "today" },
    { map: "Brakkesh", code: "5678", date: "today" },
  ],
  confidence: 1,
  authority: "official_tool" as const,
}];

const service = () => {
  const execute = vi.fn(async (operation: DeltaOperation, args: DeltaArguments): Promise<ToolResult> => {
    if (operation === "delta_daily") {
      return { ok: true, content: "all daily codes", metadata: { evidence: dailyEvidence } };
    }
    if (operation === "delta_loadout") return { ok: true, content: `loadout ${args.weapon} ${args.mode ?? ""}` };
    if (operation === "delta_map") return { ok: true, content: args.map === "tide-prison"
      ? "Tide Prison map capability chưa được cập nhật"
      : `map ${args.map}` };
    if (operation === "delta_auction") return { ok: true, content: "https://deltaforcetools.gg/auction-house" };
    return { ok: true, content: "popular" };
  });
  return { execute };
};

const agentWith = (extra: Partial<ConstructorParameters<typeof DeltaForceAgent>[0]> = {}) => {
  const stub = service();
  return { agent: new DeltaForceAgent({ service: stub as never, ...extra }), execute: stub.execute };
};

describe("DeltaForceAgent", () => {
  it("decomposes a multi-intent request into two bounded tool calls", async () => {
    const { agent, execute } = agentWith();

    const result = await agent.run("dft build m7 hazard với code zero dam");

    expect(result.kind).toBe("handled");
    expect(result.kind === "handled" && result.operations).toEqual(["delta_loadout", "delta_daily"]);
    expect(result.kind === "handled" && result.content).toContain("loadout m7 Hazard Operations");
    expect(result.kind === "handled" && result.content).toContain("1234");
    expect(result.kind === "handled" && result.content).not.toContain("5678");
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("resolves slang and typo aliases without web research", async () => {
    const { agent } = agentWith({ researchEntity: vi.fn() });

    const typo = await agent.run("dft map brakkest");
    const capabilityLag = await agent.run("dft map ngục");
    const unknown = await agent.run("dft map phố");

    expect(typo.kind === "handled" && typo.content).toContain("map brakkesh");
    expect(capabilityLag.kind === "handled" && capabilityLag.content).toContain("map capability chưa được cập nhật");
    expect(unknown.kind === "handled" && unknown.content).toMatch(/Bạn muốn map nào/);
    expect(typo.kind === "handled" && typo.webResearchPhases).toBe(0);
  });

  it("states unsupported cheap constraint without fabricating evidence", async () => {
    const { agent } = agentWith();

    const result = await agent.run("dft kiếm build m7 nào rẻ rẻ và mã phòng zero dam");

    expect(result.kind === "handled" && result.content).toContain("không thể xác nhận build nào rẻ");
    expect(result.kind === "handled" && result.content).toContain("loadout m7");
    expect(result.kind === "handled" && result.content).toContain("1234");
    expect(result.kind === "handled" && result.content).not.toMatch(/\$|VND|triệu/);
  });

  it("escapes a clearly non-Delta DFT hint to normal chat", async () => {
    const { agent, execute } = agentWith();

    await expect(agent.run("dft thủ đô Nhật là gì")).resolves.toEqual({
      kind: "escape",
      normalPrompt: "thủ đô Nhật là gì",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("splits mixed Delta and normal-domain content", async () => {
    const { agent } = agentWith();

    const result = await agent.run("dft cho build M7 rồi giải thích REST API là gì");

    expect(result.kind).toBe("mixed");
    expect(result.kind === "mixed" && result.content.toLowerCase()).toContain("loadout m7");
    expect(result.kind === "mixed" && result.normalPrompt).toBe("giải thích REST API là gì");
  });

  it("researches an unknown entity once then clarifies", async () => {
    const researchEntity = vi.fn().mockResolvedValue(null);
    const { agent, execute } = agentWith({ researchEntity });

    const result = await agent.run("dft map thành phố cảng");

    expect(researchEntity).toHaveBeenCalledOnce();
    expect(result.kind === "handled" && result.webResearchPhases).toBe(1);
    expect(result.kind === "handled" && result.content).toMatch(/Bạn muốn map nào/);
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not carry map context into a later request", async () => {
    const { agent, execute } = agentWith();

    await agent.run("dft map Brakkesh là map nào");
    execute.mockClear();

    expect(agent.isCandidate("code hôm nay?")).toBe(false);
    await expect(agent.run("code hôm nay?")).resolves.toEqual({ kind: "none" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("returns natural help for empty dft", async () => {
    const { agent, execute } = agentWith();
    const result = await agent.run("dft");

    expect(result.kind === "handled" && result.content).toContain("mã hôm nay");
    expect(execute).not.toHaveBeenCalled();
  });
});
