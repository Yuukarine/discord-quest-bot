import type { StructuredEvidence, ToolResult } from "./tools/tool";

const BASE_URL = "https://deltaforcetools.gg";
const LOADOUTS_PATH = "/api/weapon-loadouts";
const TIMEOUT_MS = 8_000;
const RETRY_DELAY_MS = 300;
const SITE_BUILDS_URL = `${BASE_URL}/weapon-builds`;

export type DeltaMode = "Havoc Warfare" | "Hazard Operations";
export type DeltaMap = "zero-dam" | "layali-grove" | "space-city" | "brakkesh" | "az3" | "tide-prison";
export type DeltaOperation = "delta_loadout" | "delta_popular" | "delta_daily" | "delta_auction" | "delta_map";

export interface DeltaArguments {
  weapon?: string;
  mode?: DeltaMode;
  map?: DeltaMap;
}

interface Loadout {
  weapon_name?: unknown;
  weapon_type?: unknown;
  game_mode?: unknown;
  loadout_code?: unknown;
  tags?: unknown;
  description?: unknown;
  author?: unknown;
}

interface DailyCode {
  map: string;
  code: string;
  date: string;
}

const MAPS: Record<DeltaMap, string> = {
  "zero-dam": "Zero Dam",
  "layali-grove": "Layali Grove",
  "space-city": "Space City",
  brakkesh: "Brakkesh",
  az3: "AZ3",
  "tide-prison": "Tide Prison",
};

class DeltaForceApiError extends Error {
  constructor(readonly status: number) {
    super(`Delta Force API HTTP ${status}`);
  }
}

export class DeltaForceService {
  private dailyCache?: { codes: DailyCode[]; fetchedAt: number; evidenceFetchedAt: string };

  constructor(
    private readonly apiToken?: string,
    private readonly fetcher: typeof fetch = globalThis.fetch,
    private readonly timeoutMs = TIMEOUT_MS,
    private readonly retryDelayMs = RETRY_DELAY_MS,
    private readonly now: () => number = Date.now,
  ) {}

  execute(operation: DeltaOperation, args: DeltaArguments = {}): Promise<ToolResult> {
    if (operation === "delta_loadout") return this.loadout(args.weapon ?? "", args.mode);
    if (operation === "delta_popular") return this.popular(args.mode);
    if (operation === "delta_daily") return this.daily(args.map);
    if (operation === "delta_auction") return Promise.resolve(this.auction());
    return Promise.resolve(this.map(args.map));
  }

  loadout(weapon: string, mode?: DeltaMode): Promise<ToolResult> {
    return this.query(weapon.trim(), mode, false);
  }

  popular(mode?: DeltaMode): Promise<ToolResult> {
    return this.query(undefined, mode, true);
  }

  async daily(selectMap?: DeltaMap): Promise<ToolResult> {
    try {
      const codes = await this.fetchDailyCodes();
      if (!codes.length) return { ok: true, content: `Mã hôm nay chưa đọc được. Xem trực tiếp: ${BASE_URL}` };
      const selected = selectMap ? codes.filter((item) => this.matchesMap(item.map, selectMap)) : codes;
      const date = (selected[0] ?? codes[0]).date ? ` — ${(selected[0] ?? codes[0]).date}` : "";
      return {
        ok: true,
        content: selected.length
          ? `**${selectMap ? MAPS[selectMap] : "Daily Codes"}${date}**\n${selected.map((item) => `**${item.map}:** \`${item.code}\``).join("\n")}\n${BASE_URL}`
          : `Chưa đọc được mã ${selectMap ? MAPS[selectMap] : "hôm nay"}. Xem trực tiếp: ${BASE_URL}`,
        metadata: { evidence: [{
          source: BASE_URL,
          fetchedAt: this.dailyCache?.evidenceFetchedAt ?? new Date(this.now()).toISOString(),
          entity: "daily-codes",
          result: codes,
          confidence: 1,
          authority: "official_tool",
        }] },
      };
    } catch {
      return { ok: true, content: `Không lấy được mã hôm nay. Xem trực tiếp: ${BASE_URL}` };
    }
  }

  auction(): ToolResult {
    const url = `${BASE_URL}/auction-house`;
    return {
      ok: true,
      content: `DeltaForceTools chỉ cung cấp trang theo dõi auction; chưa có tra giá vật phẩm qua API:\n${url}`,
      metadata: { evidence: [this.evidence(url, "auction-house", { url }, "official_tool")] },
    };
  }

  map(map?: DeltaMap): ToolResult {
    if (map === "tide-prison") return {
      ok: true,
      content: "Tide Prison có trong dữ liệu daily, nhưng capability interactive map chưa được cập nhật; chưa có URL để gửi.",
      metadata: { evidence: [this.evidence(BASE_URL, "Tide Prison", { available: false }, "official_tool")] },
    };
    if (map) {
      const url = `${BASE_URL}/map/${map}`;
      return {
        ok: true,
        content: `**${MAPS[map]} — Interactive Map**\n${url}`,
        metadata: { evidence: [this.evidence(url, MAPS[map], { url }, "official_tool")] },
      };
    }
    const maps = Object.entries(MAPS)
      .filter(([slug]) => slug !== "tide-prison")
      .map(([slug, name]) => ({ name, url: `${BASE_URL}/map/${slug}` }));
    return {
      ok: true,
      content: `**Delta Force maps**\n${maps.map(({ name, url }) => `- ${name}: ${url}`).join("\n")}`,
      metadata: { evidence: [this.evidence(`${BASE_URL}/map`, "maps", maps, "official_tool")] },
    };
  }

  private async query(weapon: string | undefined, mode: DeltaMode | undefined, popular: boolean): Promise<ToolResult> {
    if (!this.apiToken) {
      return { ok: false, error: "Công cụ Delta Force chưa được cấu hình: thiếu DELTA_FORCE_API_TOKEN." };
    }
    if (!popular && !weapon) return { ok: false, error: "Bạn muốn build vũ khí nào?" };

    try {
      const loadouts = await this.fetchLoadouts(weapon, mode);
      if (!loadouts.length) {
        return { ok: false, error: popular
          ? `Không có popular loadout${mode ? ` cho ${mode}` : ""} lúc này.`
          : `Không tìm thấy loadout cho “${weapon}”.` };
      }
      return popular ? this.renderPopular(loadouts) : this.renderLoadout(loadouts[0]);
    } catch (error) {
      return error instanceof DeltaForceApiError && error.status === 401
        ? { ok: false, error: "DELTA_FORCE_API_TOKEN không hợp lệ. Vui lòng liên hệ quản trị viên bot." }
        : { ok: false, error: "Dịch vụ weapon-loadouts đang tạm thời không khả dụng. Vui lòng thử lại sau." };
    }
  }

  private async fetchLoadouts(weapon?: string, mode?: DeltaMode): Promise<Loadout[]> {
    const url = new URL(LOADOUTS_PATH, BASE_URL);
    url.search = new URLSearchParams({
      lang: "en",
      server_region: "Infinity",
      page: "1",
      pageSize: "50",
      ...(weapon ? { weapon } : {}),
      ...(mode ? { game_mode: mode } : {}),
    }).toString();

    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await this.fetcher(url, {
          headers: { Authorization: `Bearer ${this.apiToken}` },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!response.ok) throw new DeltaForceApiError(response.status);
        const body = await response.json() as { code?: unknown; message?: unknown; data?: { list?: unknown } | null };
        if (body.code !== 0) {
          throw typeof body.code === "number"
            ? new DeltaForceApiError(body.code)
            : new Error(typeof body.message === "string" ? body.message : "Invalid Delta Force API response");
        }
        if (!Array.isArray(body.data?.list)) throw new Error("Invalid Delta Force API response");
        return body.data.list as Loadout[];
      } catch (error) {
        if (error instanceof DeltaForceApiError && error.status === 401) throw error;
        lastError = error;
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      }
    }
    throw lastError;
  }

  private matchesMap(name: string, map: DeltaMap): boolean {
    const folded = name.toLocaleLowerCase("en");
    return folded === MAPS[map].toLocaleLowerCase("en")
      || (map === "zero-dam" && folded === "dam");
  }

  private async fetchDailyCodes(): Promise<DailyCode[]> {
    if (this.dailyCache && this.now() - this.dailyCache.fetchedAt < 60_000) return this.dailyCache.codes;
    const response = await this.fetcher(BASE_URL, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new DeltaForceApiError(response.status);
    const html = await response.text();
    const start = html.indexOf("Daily Codes");
    if (start < 0) return [];
    const parts = html.slice(start, start + 8_000)
      .replace(/<[^>]+>/g, "|")
      .replace(/\|+/g, "|")
      .split("|")
      .map((part) => part.trim())
      .filter(Boolean);
    const mapNames = new Set(["Dam", "Layali Grove", "Brakkesh", "Space City", "Tide Prison", "AZ3", "Zero Dam"]);
    const codes: DailyCode[] = [];
    for (let index = 0; index < parts.length; index++) {
      if (parts[index] === "Auction House Recommends") break;
      if (mapNames.has(parts[index]) && /^\d{4}$/.test(parts[index + 1] ?? "")) {
        codes.push({ map: parts[index], code: parts[index + 1], date: parts[index + 2] ?? "" });
      }
    }
    this.dailyCache = {
      codes,
      fetchedAt: this.now(),
      evidenceFetchedAt: new Date(this.now()).toISOString(),
    };
    return codes;
  }

  private renderLoadout(loadout: Loadout): ToolResult {
    if (typeof loadout.weapon_name !== "string" || typeof loadout.game_mode !== "string" || typeof loadout.loadout_code !== "string") {
      return { ok: false, error: "Dữ liệu build Delta Force không hợp lệ." };
    }
    const details = [
      `**${loadout.weapon_name.slice(0, 100)}** · ${loadout.game_mode.slice(0, 100)}`,
      `\`${loadout.loadout_code.slice(0, 1_000)}\``,
      typeof loadout.tags === "string" && loadout.tags ? `Tags: ${loadout.tags.slice(0, 300)}` : "",
      typeof loadout.author === "string" && loadout.author ? `Author: ${loadout.author.slice(0, 100)}` : "",
      typeof loadout.weapon_type === "string" && loadout.weapon_type ? `Type: ${loadout.weapon_type.slice(0, 100)}` : "",
      typeof loadout.description === "string" && loadout.description ? loadout.description.slice(0, 300) : "",
      SITE_BUILDS_URL,
    ];
    return {
      ok: true,
      content: details.filter(Boolean).join("\n"),
      metadata: { evidence: [this.evidence(`${BASE_URL}${LOADOUTS_PATH}`, loadout.weapon_name, loadout, "live_tool")] },
    };
  }

  private renderPopular(loadouts: Loadout[]): ToolResult {
    const lines = loadouts.slice(0, 5).flatMap((loadout, index) =>
      typeof loadout.weapon_name === "string" && typeof loadout.game_mode === "string" && typeof loadout.loadout_code === "string"
        ? [`${index + 1}. **${loadout.weapon_name.slice(0, 100)}** (${loadout.game_mode.slice(0, 100)})\n\`${loadout.loadout_code.slice(0, 900)}\``]
        : []
    );
    return lines.length
      ? {
        ok: true,
        content: `**Popular Delta Force loadouts**\n${lines.join("\n")}\n${SITE_BUILDS_URL}`,
        metadata: { evidence: [this.evidence(`${BASE_URL}${LOADOUTS_PATH}`, "popular-loadouts", loadouts.slice(0, 5), "live_tool")] },
      }
      : { ok: false, error: "Dữ liệu build Delta Force không hợp lệ." };
  }

  private evidence(
    source: string,
    entity: string,
    result: unknown,
    authority: StructuredEvidence["authority"],
  ): StructuredEvidence {
    return { source, fetchedAt: new Date(this.now()).toISOString(), entity, result, confidence: 1, authority };
  }
}
