import { validGatewaySecret } from "../gateway/secret-policy.mjs";
export { validGatewaySecret } from "../gateway/secret-policy.mjs";
export const GATEWAY_SIGNATURE_HEADER = "x-gateway-signature";
export const GATEWAY_TIMESTAMP_HEADER = "x-gateway-timestamp";
export const GATEWAY_MAX_SKEW_SECONDS = 300;

const encoder = new TextEncoder();

const keyFor = (secret: string): Promise<CryptoKey> => crypto.subtle.importKey(
  "raw",
  encoder.encode(secret),
  { name: "HMAC", hash: "SHA-256" },
  false,
  ["sign", "verify"],
);

export const signGatewayRequest = async (
  secret: string,
  timestamp: string,
  body: string,
): Promise<string> => {
  const signature = await crypto.subtle.sign("HMAC", await keyFor(secret), encoder.encode(`${timestamp}.${body}`));
  return `v1=${Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
};

export const verifyGatewayRequest = async (
  secret: string | undefined,
  timestamp: string | null,
  signature: string | null,
  body: string,
  nowSeconds = Math.floor(Date.now() / 1_000),
): Promise<boolean> => {
  if (!validGatewaySecret(secret) || !timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  const timestampSeconds = Number(timestamp);
  if (!Number.isSafeInteger(timestampSeconds) || Math.abs(nowSeconds - timestampSeconds) > GATEWAY_MAX_SKEW_SECONDS) return false;
  if (!/^v1=[0-9a-f]{64}$/i.test(signature)) return false;
  return crypto.subtle.verify(
    "HMAC",
    await keyFor(secret),
    hexToBytes(signature.slice(3)),
    encoder.encode(`${timestamp}.${body}`),
  );
};

export const hashGatewayMessageId = async (messageId: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(messageId));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
};
