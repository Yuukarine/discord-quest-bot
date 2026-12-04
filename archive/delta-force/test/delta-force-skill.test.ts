import { describe, expect, it } from "vitest";
import { DELTA_CAPABILITIES, loadDeltaForceSkill, routeDeltaForceSkill } from "../src/delta-force-skill";
import { routeRequest } from "../src/request-router";

describe("Delta Force skill", () => {
  it.each([
    ["build M7 cho tao", "delta_loadout", { weapon: "M7" }],
    ["build nào phổ biến", "delta_popular", { mode: undefined }],
    ["mã hôm nay", "delta_daily", {}],
    ["auction đâu", "delta_auction", {}],
    ["map Brakkesh", "delta_map", { map: "brakkesh" }],
    ["map Tide Prison", "delta_map", { map: "tide-prison" }],
    ["mã delta hôm nay đâu", "delta_daily", {}],
    ["chợ đồ delta force ở đâu", "delta_auction", {}],
    ["delta force có giá M7 không", "delta_auction", {}],
    ["mã Dam hôm nay", "delta_daily", {}],
    ["build M7", "delta_loadout", { weapon: "M7" }],
    ["build phổ biến", "delta_popular", { mode: undefined }],
    ["xem map Brakkesh", "delta_map", { map: "brakkesh" }],
    ["xem giá đồ", "delta_auction", {}],
    ["món nào tăng giá 7 ngày", "delta_auction", {}],
  ])("routes %s to %s", (prompt, operation, args) => {
    expect(routeDeltaForceSkill(prompt)).toEqual({ operation, args });
  });

  it("asks one clarification when a loadout has no weapon", () => {
    expect(routeDeltaForceSkill("Delta Force loadout")).toEqual({ clarification: "Bạn muốn build vũ khí nào?" });
  });

  it("does not inject Delta capability for normal chat", () => {
    expect(loadDeltaForceSkill("giải thích edge computing")).toBeUndefined();
    expect(loadDeltaForceSkill("map trong JavaScript")).toBeUndefined();
    expect(loadDeltaForceSkill("build Docker image")).toBeUndefined();
    expect(loadDeltaForceSkill("giá vàng hôm nay")).toBeUndefined();
    expect(loadDeltaForceSkill("build M7")?.capabilities).toBe(DELTA_CAPABILITIES);
    expect(routeRequest("giải thích edge computing")).toEqual({ kind: "LLM" });
  });

  it("keeps the registry compact and excludes a weapon database", () => {
    expect(DELTA_CAPABILITIES.map((capability) => capability.operation)).toEqual([
      "delta_loadout",
      "delta_popular",
      "delta_daily",
      "delta_auction",
      "delta_map",
    ]);
    expect(DELTA_CAPABILITIES.map(({ operation, delivery }) => [operation, delivery])).toEqual([
      ["delta_loadout", "direct_data"],
      ["delta_popular", "direct_data"],
      ["delta_daily", "direct_data"],
      ["delta_auction", "web_handoff"],
      ["delta_map", "web_handoff"],
    ]);
    expect(JSON.stringify(DELTA_CAPABILITIES)).not.toMatch(/CI-19|M7|AKM/);
  });
});
