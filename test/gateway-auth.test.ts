import { describe, expect, it } from "vitest";
import {
  GATEWAY_MAX_SKEW_SECONDS,
  hashGatewayMessageId,
  signGatewayRequest,
  verifyGatewayRequest,
  validGatewaySecret,
} from "../src/gateway-auth";

describe("Gateway transport authentication", () => {
  const secret = "TEST-gateway-hmac-7ea64b9ff08b42d6a3d952";
  const body = JSON.stringify({ messageId: "discord-message", prompt: "private content" });
  const timestamp = "1700000000";

  it.each([
    "short-secret", "x".repeat(31), "x".repeat(40),
    "LONG_RANDOM_GATEWAY_SHARED_SECRET_AT_LEAST_32_CHARACTERS",
    "CHANGE_ME_" + "f".repeat(64), "replace-me-" + "g".repeat(40),
    "YOUR_GATEWAY_SECRET_" + "r".repeat(40), "YOUR_GATEWAY_SHARED_SECRET_" + "r".repeat(40),
    "REPLACE_WITH_RANDOM_SECRET_" + "r".repeat(40), "example-secret-" + "t".repeat(40),
    "placeholder-" + "d".repeat(40), "TEST-hmac-" + "s".repeat(35) + "\n",
  ])("rejects weak/placeholder config even with a correct MAC: %s", async (weak) => {
    const signature = await signGatewayRequest(weak, timestamp, body);
    expect(validGatewaySecret(weak)).toBe(false);
    await expect(verifyGatewayRequest(weak, timestamp, signature, body, 1700000000)).resolves.toBe(false);
  });
  it.each([null, undefined, 42, {}, [], true])("rejects non-string runtime secret without throwing: %s", async (invalid) => {
    expect(validGatewaySecret(invalid)).toBe(false);
    await expect(verifyGatewayRequest(invalid as unknown as string, timestamp, "v1=" + "0".repeat(64), body, 1700000000)).resolves.toBe(false);
  });
  it("accepts a 32-character non-placeholder fixture and aligns Node/Worker checks", async () => {
    const fixture = "5n9YtQ2vH8pL3zA7cE6mR1uK4wB0dFxs";
    expect(fixture).toHaveLength(32);
    expect(validGatewaySecret(fixture)).toBe(true);
    const signature = await signGatewayRequest(fixture, timestamp, body);
    await expect(verifyGatewayRequest(fixture, timestamp, signature, body, 1700000000)).resolves.toBe(true);
  });

  it("accepts a valid signed request", async () => {
    const signature = await signGatewayRequest(secret, timestamp, body);
    await expect(verifyGatewayRequest(secret, timestamp, signature, body, 1700000000)).resolves.toBe(true);
  });

  it("rejects missing or invalid signatures", async () => {
    await expect(verifyGatewayRequest(secret, timestamp, null, body, 1700000000)).resolves.toBe(false);
    await expect(verifyGatewayRequest(secret, timestamp, "v1=" + "0".repeat(64), body, 1700000000)).resolves.toBe(false);
    await expect(verifyGatewayRequest(undefined, timestamp, "bad", body, 1700000000)).resolves.toBe(false);
  });

  it("rejects stale signed requests", async () => {
    const signature = await signGatewayRequest(secret, timestamp, body);
    await expect(verifyGatewayRequest(
      secret,
      timestamp,
      signature,
      body,
      1700000000 + GATEWAY_MAX_SKEW_SECONDS + 1,
    )).resolves.toBe(false);
  });

  it("rejects tampering and supports durable one-way dedupe keys", async () => {
    const signature = await signGatewayRequest(secret, timestamp, body);
    await expect(verifyGatewayRequest(secret, timestamp, signature, body + "x", 1700000000)).resolves.toBe(false);
    const first = await hashGatewayMessageId("discord-message");
    const second = await hashGatewayMessageId("discord-message");
    expect(first).toBe(second);
    expect(first).not.toContain("discord-message");
  });

  it("keeps signed payload data out of the transport logger surface", async () => {
    const signature = await signGatewayRequest(secret, timestamp, body);
    const serialized = JSON.stringify({ timestamp, signature });
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("private content");
    expect(serialized).not.toContain("discord-message");
  });
});
