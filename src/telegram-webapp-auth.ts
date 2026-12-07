const encoder = new TextEncoder();

export interface TelegramWebAppUser {
  userId: string;
  firstName: string;
  lastName: string;
  username: string;
  authDate: number;
}

export type TelegramInitDataResult =
  | { ok: true; user: TelegramWebAppUser }
  | { ok: false; error: string };

const DEFAULT_MAX_AGE_SECONDS = 2 * 60 * 60;
const MAX_CLOCK_SKEW_SECONDS = 300;

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacSha256(keyBytes: BufferSource, message: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", key, encoder.encode(message));
}

function cleanDisplay(value: unknown, maxLen = 48): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n\t<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/**
 * Verifies official Telegram Mini App `window.Telegram.WebApp.initData` using
 * HMAC-SHA256("WebAppData", botToken) -> HMAC-SHA256(secretKey, data_check_string).
 */
export async function verifyTelegramInitData(
  initData: string | null | undefined,
  botToken: string | undefined,
  options: { nowSeconds?: number; maxAgeSeconds?: number } = {},
): Promise<TelegramInitDataResult> {
  if (!botToken) return { ok: false, error: "Bot Telegram chưa được cấu hình." };
  if (!initData || typeof initData !== "string" || initData.length > 8192) {
    return { ok: false, error: "Thiếu mã xác thực Telegram. Hãy mở lại từ nút ứng dụng trong chat với bot." };
  }

  let params: URLSearchParams;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return { ok: false, error: "Dữ liệu xác thực Telegram không hợp lệ." };
  }

  if (params.getAll("hash").length !== 1 || params.getAll("auth_date").length !== 1 || params.getAll("user").length !== 1) {
    return { ok: false, error: "Dữ liệu xác thực Telegram không hợp lệ." };
  }

  const hash = (params.get("hash") ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    return { ok: false, error: "Chữ ký xác thực Telegram không hợp lệ." };
  }

  const authDateRaw = params.get("auth_date");
  const authDate = authDateRaw && /^\d{9,12}$/.test(authDateRaw) ? Number(authDateRaw) : NaN;
  const nowSec = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxAge = options.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  if (!Number.isFinite(authDate) || nowSec - authDate > maxAge || authDate - nowSec > MAX_CLOCK_SKEW_SECONDS) {
    return { ok: false, error: "Phiên ứng dụng đã hết hạn. Vui lòng đóng và mở lại từ /panel." };
  }

  const pairs: string[] = [];
  params.forEach((v, k) => {
    if (k !== "hash") pairs.push(`${k}=${v}`);
  });
  pairs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.join("\n");

  const secretKeyBuf = await hmacSha256(encoder.encode("WebAppData"), botToken);
  const expectedBuf = await hmacSha256(secretKeyBuf, dataCheckString);
  const expectedHex = toHex(expectedBuf);

  if (!timingSafeEqualHex(expectedHex, hash)) {
    return { ok: false, error: "Xác thực Telegram không khớp. Vui lòng mở lại từ Telegram." };
  }

  const rawUser = params.get("user");
  if (!rawUser) return { ok: false, error: "Không đọc được thông tin tài khoản Telegram." };
  let parsedUser: { id?: unknown; is_bot?: unknown; first_name?: unknown; last_name?: unknown; username?: unknown };
  try {
    parsedUser = JSON.parse(rawUser) as { id?: unknown; is_bot?: unknown; first_name?: unknown; last_name?: unknown; username?: unknown };
  } catch {
    return { ok: false, error: "Thông tin tài khoản Telegram bị lỗi." };
  }
  if (parsedUser.is_bot === true) {
    return { ok: false, error: "Tài khoản bot không được phép truy cập bảng quản lý." };
  }
  const userId = typeof parsedUser.id === "number" && Number.isInteger(parsedUser.id) && parsedUser.id > 0
    ? String(parsedUser.id)
    : typeof parsedUser.id === "string" && /^\d{1,20}$/.test(parsedUser.id)
      ? parsedUser.id
      : "";
  if (!userId) return { ok: false, error: "Không xác định được ID tài khoản Telegram." };

  return {
    ok: true,
    user: {
      userId,
      firstName: cleanDisplay(parsedUser.first_name, 40),
      lastName: cleanDisplay(parsedUser.last_name, 40),
      username: cleanDisplay(parsedUser.username, 32),
      authDate,
    },
  };
}
