/**
 * Discord Components V2 message builders (IS_COMPONENTS_V2 = 1 << 15 = 32768).
 * Keeps total components well under Discord's 40-component message cap.
 */

export const EPHEMERAL_FLAG = 64;
export const IS_COMPONENTS_V2 = 32_768; // 1 << 15
export const EPHEMERAL_V2_FLAGS = EPHEMERAL_FLAG | IS_COMPONENTS_V2;

export const V2_ACCENT = {
  indigo: 0x6366f1,
  green: 0x22c55e,
  amber: 0xf59e0b,
  red: 0xef4444,
  cyan: 0x0ea5e9,
} as const;

export function v2Text(content: string): Record<string, unknown> {
  return { type: 10, content: content.slice(0, 4000) };
}

export function v2Separator(divider = true, spacing: 1 | 2 = 1): Record<string, unknown> {
  return { type: 14, divider, spacing };
}

export function v2Container(
  components: Array<Record<string, unknown>>,
  accentColor: number = V2_ACCENT.indigo,
): Record<string, unknown> {
  return {
    type: 17,
    accent_color: accentColor,
    components: components.slice(0, 35),
  };
}

export function v2ActionRow(...components: Array<Record<string, unknown>>): Record<string, unknown> {
  return { type: 1, components: components.slice(0, 5) };
}

export function v2Button(
  label: string,
  customId: string,
  style: 1 | 2 | 3 | 4 = 2,
  disabled = false,
): Record<string, unknown> {
  return {
    type: 2,
    style,
    label: label.slice(0, 80),
    custom_id: customId,
    ...(disabled ? { disabled: true } : {}),
  };
}

export function v2InteractionResponse(
  components: Array<Record<string, unknown>>,
  options: { ephemeral?: boolean; type?: 4 | 7 } = {},
): Response {
  const flags = options.ephemeral === false ? IS_COMPONENTS_V2 : EPHEMERAL_V2_FLAGS;
  return new Response(
    JSON.stringify({
      type: options.type ?? 4,
      data: {
        flags,
        allowed_mentions: { parse: [] as string[] },
        components,
      },
    }),
    {
      headers: {
        "Content-Type": "application/json",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    },
  );
}
