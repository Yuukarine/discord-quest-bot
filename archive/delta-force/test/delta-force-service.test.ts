import { describe, expect, it, vi } from "vitest";
import { DeltaForceService } from "../src/delta-force-service";

const apiResponse = (count = 1) => new Response(JSON.stringify({
  code: 0,
  data: {
    list: Array.from({ length: count }, (_, index) => ({
      weapon_name: `Weapon-${index + 1}`,
      weapon_type: "Assault Rifle",
      game_mode: "Havoc Warfare",
      loadout_code: `CODE-${index + 1}`,
      tags: "popular",
      description: "Community build",
      author: "deltaforcetools.gg",
    })),
  },
}), { status: 200 });

describe("DeltaForceService", () => {
  it("returns a loadout from the Infinity API", async () => {
    const fetcher = vi.fn().mockResolvedValue(apiResponse());
    const tool = new DeltaForceService("token", fetcher);

    const result = await tool.loadout("CI-19");

    expect(result.ok && result.content).toContain("CODE-1");
    const url = new URL(String(fetcher.mock.calls[0][0]));
    expect(url.pathname).toBe("/api/weapon-loadouts");
    expect(url.searchParams.get("weapon")).toBe("CI-19");
    expect(url.searchParams.get("server_region")).toBe("Infinity");
    expect(fetcher.mock.calls[0][1].headers.Authorization).toBe("Bearer token");
    expect(fetcher.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("passes the optional mode", async () => {
    const fetcher = vi.fn().mockResolvedValue(apiResponse());
    const tool = new DeltaForceService("token", fetcher);

    await tool.loadout("K416", "Hazard Operations");

    const url = new URL(String(fetcher.mock.calls[0][0]));
    expect(url.searchParams.get("game_mode")).toBe("Hazard Operations");
  });

  it("returns only the first five popular loadouts", async () => {
    const fetcher = vi.fn().mockResolvedValue(apiResponse(7));
    const tool = new DeltaForceService("token", fetcher);

    const result = await tool.popular();

    expect(result.ok).toBe(true);
    expect(result.ok && result.content).toContain("CODE-5");
    expect(result.ok && result.content).not.toContain("CODE-6");
    expect(new URL(String(fetcher.mock.calls[0][0])).searchParams.has("weapon")).toBe(false);
  });

  it("reports HTTP 401 without retrying", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    const tool = new DeltaForceService("bad-token", fetcher, 8_000, 0);

    const result = await tool.loadout("M4A1");

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("DELTA_FORCE_API_TOKEN không hợp lệ");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("retries one retryable failure", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(apiResponse());
    const tool = new DeltaForceService("token", fetcher, 8_000, 0);

    const result = await tool.loadout("AKM");

    expect(result.ok).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("reports a missing token without calling upstream", async () => {
    const fetcher = vi.fn();
    const tool = new DeltaForceService(undefined, fetcher);

    const result = await tool.popular();

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("thiếu DELTA_FORCE_API_TOKEN");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("scrapes and caches daily codes for one minute", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(
      "<h2>Daily Codes</h2><div>Brakkesh</div><b>1234</b><time>2026/01/01</time><h2>Auction House Recommends</h2>",
      { status: 200 },
    ));
    const service = new DeltaForceService(undefined, fetcher);

    const first = await service.daily();
    const second = await service.daily();

    expect(first.ok && first.content).toContain("1234");
    expect(second).toEqual(first);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("returns a safe source link when daily scraping fails", async () => {
    const service = new DeltaForceService(undefined, vi.fn().mockRejectedValue(new Error("offline")));

    const result = await service.daily();

    expect(result).toEqual({
      ok: true,
      content: "Không lấy được mã hôm nay. Xem trực tiếp: https://deltaforcetools.gg",
    });
  });

  it("returns only the verified auction link", () => {
    const result = new DeltaForceService().auction();

    expect(result.ok && result.content).toContain("https://deltaforcetools.gg/auction-house");
    expect(result.ok && result.content).toContain("chưa có tra giá vật phẩm qua API");
  });

  it("returns a selected map link or all map links", () => {
    const service = new DeltaForceService();

    expect(service.map("brakkesh")).toMatchObject({
      ok: true,
      content: "**Brakkesh — Interactive Map**\nhttps://deltaforcetools.gg/map/brakkesh",
      metadata: { evidence: [{ authority: "official_tool", entity: "Brakkesh", confidence: 1 }] },
    });
    const tide = service.map("tide-prison");
    expect(tide.ok && tide.content).toContain("capability interactive map chưa được cập nhật");
    expect(tide.ok && tide.content).not.toContain("/map/tide-prison");
    const all = service.map();
    expect(all.ok && all.content).toContain("/map/zero-dam");
    expect(all.ok && all.content).toContain("/map/az3");
    expect(all.ok && all.content).not.toContain("/map/tide-prison");
  });
});
