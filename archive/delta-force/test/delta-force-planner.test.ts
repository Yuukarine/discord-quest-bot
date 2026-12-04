import { describe, expect, it, vi } from "vitest";
import { DeltaForceAgent } from "../src/delta-force-agent";
import { DELTA_REASONING_SYSTEM_PROMPT, DeltaForcePlanner } from "../src/delta-force-planner";

const service = { execute: vi.fn().mockResolvedValue({
  ok: true,
  content: "map brakkesh",
  metadata: { evidence: [{
    source: "trusted",
    fetchedAt: "2026-01-01T00:00:00Z",
    entity: "Brakkesh",
    result: { url: "trusted" },
    confidence: 1,
    authority: "official_tool",
  }] },
}) };

describe("bounded Delta reasoning", () => {
  it("keeps a simple request on the zero-LLM fast path", async () => {
    const complete = vi.fn();
    const execute = vi.fn().mockResolvedValue({ ok: true, content: "trusted loadout" });
    const agent = new DeltaForceAgent({
      service: { execute } as never,
      planner: new DeltaForcePlanner({ complete }),
    });

    await agent.run("dft build m7 hazard");

    expect(complete).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  });

  it("uses one planning call for an ambiguous alias and only returns tool evidence", async () => {
    const complete = vi.fn().mockResolvedValue({ content: JSON.stringify({
      action: "plan",
      calls: [{ operation: "delta_map", args: { map: "brakkesh" } }],
      unsupported: [],
    }) });
    const agent = new DeltaForceAgent({
      service: service as never,
      planner: new DeltaForcePlanner({ complete }),
    });

    const result = await agent.run("dft map thành phố cảng");

    expect(complete).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({
      prompt: "map thành phố cảng",
      systemPrompt: DELTA_REASONING_SYSTEM_PROMPT,
      jsonMode: true,
    }));
    expect(result.kind === "handled" && result.content).toBe("map brakkesh");
    expect(result.kind === "handled" && result.evidence).toHaveLength(1);
  });

  it("caps an interpreted multi-intent plan at three authoritative calls", async () => {
    const complete = vi.fn().mockResolvedValue({ content: JSON.stringify({
      action: "plan",
      calls: [
        { operation: "delta_map", args: { map: "brakkesh" } },
        { operation: "delta_daily", args: {} },
        { operation: "delta_auction", args: {} },
        { operation: "delta_popular", args: {} },
      ],
      unsupported: ["best price"],
    }) });
    const execute = vi.fn().mockResolvedValue({ ok: true, content: "trusted result" });
    const agent = new DeltaForceAgent({
      service: { execute } as never,
      planner: new DeltaForcePlanner({ complete }),
    });

    const result = await agent.run("dft map thành phố cảng, code, auction, build ngon nhất");

    expect(complete).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledTimes(3);
    expect(result.kind === "handled" && result.content).not.toContain("best price");
    expect(result.kind === "handled" && result.content).toContain("không bịa");
  });

  it("clarifies without research instead of guessing", async () => {
    const complete = vi.fn().mockResolvedValue({ content: JSON.stringify({
      action: "clarify",
      clarification: "Map đó là map nào vậy?",
      researchQuery: "thành phố lạ",
    }) });
    const execute = vi.fn();
    const agent = new DeltaForceAgent({
      service: { execute } as never,
      planner: new DeltaForcePlanner({ complete }),
    });

    const result = await agent.run("dft map thành phố lạ");

    expect(result.kind === "handled" && result.content).toBe("Map đó là map nào vậy?");
    expect(execute).not.toHaveBeenCalled();
  });
});
