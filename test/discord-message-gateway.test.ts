import { describe, expect, it, vi } from "vitest";
import {
  DISCORD_GATEWAY_INTENTS,
  DiscordMessageGateway,
  extractMentionPrompt,
} from "../src/discord-message-gateway";

const packet = (message: Record<string, unknown>, sequence = 1) => ({
  op: 0,
  s: sequence,
  t: "MESSAGE_CREATE",
  d: { id: String(message.id ?? sequence), guild_id: "333", ...message },
});

describe("DiscordMessageGateway", () => {
  it("extracts only Yuka's mention and preserves wording", () => {
    expect(extractMentionPrompt("hi <@!42> dft mã phòng zero dam", "42"))
      .toBe("hi  dft mã phòng zero dam");
    expect(extractMentionPrompt("dft mã phòng zero dam", "42")).toBeNull();
  });

  it.each([
    ["mention -> CHAT", "<@42> map trong JavaScript là gì"],
    ["mention -> DFT direct data", "<@42> dft mã phòng zero dam"],
    ["mention -> DFT web handoff", "<@42> dft auction đâu"],
    ["mention -> mixed DFT request", "<@42> dft map Brakkesh và thủ đô Nhật là gì"],
    ["DFT escape -> normal core", "<@42> dft thủ đô Nhật là gì"],
  ])("dispatches %s once with the original prompt", async (_name, content) => {
    const dispatch = vi.fn().mockResolvedValue(undefined);
    const gateway = new DiscordMessageGateway("42", dispatch);

    await expect(gateway.receive(packet({ content, author: { id: "7" } }))).resolves.toBe("dispatch");
    expect(dispatch).toHaveBeenCalledWith(content.replace("<@42>", "").trim(), expect.anything());
  });

  it("ignores no mention, bots, webhooks, and duplicate messages", async () => {
    const dispatch = vi.fn().mockResolvedValue(undefined);
    const gateway = new DiscordMessageGateway("42", dispatch);

    await gateway.receive(packet({ id: "m1", content: "dft map zero", author: { id: "7" } }));
    await gateway.receive(packet({ id: "m2", content: "<@42> dft map zero", author: { id: "42" } }));
    await gateway.receive(packet({ id: "m3", content: "<@42> dft map zero", author: { id: "7", bot: true } }));
    await gateway.receive(packet({ id: "m4", content: "<@42> dft map zero", author: { id: "7" }, webhook_id: "w" }));
    await gateway.receive(packet({ id: "m5", content: "<@42> dft map zero", author: { id: "7" } }));
    await gateway.receive(packet({ id: "m5", content: "<@42> dft map zero", author: { id: "7" } }));

    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("returns a natural mention-only prompt", async () => {
    const dispatch = vi.fn().mockResolvedValue(undefined);
    const gateway = new DiscordMessageGateway("42", dispatch);

    await gateway.receive(packet({ content: "<@42>", author: { id: "7" } }));

    expect(dispatch).toHaveBeenCalledWith("", expect.anything());
  });

  it("identifies with minimum message intents and resumes after reconnect", async () => {
    const gateway = new DiscordMessageGateway("42", vi.fn());

    expect(gateway.intents).toBe(DISCORD_GATEWAY_INTENTS);
    expect(gateway.identify("token").d).toMatchObject({ intents: DISCORD_GATEWAY_INTENTS });
    await gateway.receive({ op: 10, d: { heartbeat_interval: 20_000 } });
    await gateway.receive({ op: 0, t: "READY", s: 9, d: { session_id: "session" } });
    expect(gateway.heartbeatInterval()).toBe(20_000);
    expect(gateway.heartbeat()).toEqual({ op: 1, d: 9 });
    expect(gateway.resume("token")).toEqual({
      op: 6,
      d: { token: "token", session_id: "session", seq: 9 },
    });
    expect(await gateway.receive({ op: 7 })).toBe("reconnect");
    expect(await gateway.receive({ op: 9 })).toBe("reconnect");
  });
});
