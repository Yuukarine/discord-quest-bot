/** Fixed diagnostic fields only: never copy messages, URLs, headers or response bodies into logs. */
export function failureDetails(error: unknown): Record<string, string | number> {
  if (!(error instanceof Error)) return { failure: "unknown" };
  const detail = error as Error & { upstream?: unknown; httpStatus?: unknown; upstreamCode?: unknown; providerDiagnostics?: unknown };
  if ((detail.upstream === "discord" || detail.upstream === "llm")
    && Number.isInteger(detail.httpStatus) && Number(detail.httpStatus) >= 400 && Number(detail.httpStatus) <= 599) {
    return {
      upstream: detail.upstream,
      http_status: Number(detail.httpStatus),
      ...(typeof detail.upstreamCode === "number" && Number.isSafeInteger(detail.upstreamCode) && detail.upstreamCode >= 0
        ? { upstream_code: detail.upstreamCode } : {}),
    };
  }
  const providerFailures: Record<string, string> = {
    "LLM request timed out": "provider_timeout",
    "LLM network failure": "provider_network",
    "LLM response stream interrupted": "provider_stream_interrupted",
    "LLM response too large": "provider_response_too_large",
    "LLM stream wire limit exceeded": "provider_stream_wire_limit",
    "LLM stream line too large": "provider_stream_line_too_large",
    "LLM stream output limit exceeded": "provider_stream_output_limit",
    "Incomplete LLM response stream": "provider_stream_incomplete",
    "Truncated LLM response": "provider_truncated",
    "LLM safety refusal": "provider_refusal",
  };
  if (Object.hasOwn(providerFailures, error.message)) {
    return { failure: providerFailures[error.message] };
  }
  if (error.name === "AbortError" || error.name === "TimeoutError" || error.message === "LLM network or timeout failure") {
    return { failure: "network_or_timeout" };
  }
  if (error instanceof SyntaxError) return { failure: "invalid_json" };
  const invalidReasons: Record<string, string> = {
    "Malformed LLM response JSON": "malformed_json",
    "Malformed LLM streaming response": "malformed_stream",
    "Malformed LLM JSON content": "invalid_json_content",
    "Invalid LLM response envelope": "invalid_envelope",
    "Invalid LLM text response": "invalid_text",
    "Empty LLM response": "missing_body",
    "Invalid LLM text part": "invalid_text_part",
  };
  if (Object.hasOwn(invalidReasons, error.message)) {
    return {
      failure: "invalid_provider_response",
      provider_reason: invalidReasons[error.message],
      ...safeProviderDiagnostics(detail.providerDiagnostics),
    };
  }
  return { failure: "unknown" };
}

/** Only fixed enums, bounded counts and booleans; never spread an upstream object. */
function safeProviderDiagnostics(value: unknown): Record<string, string | number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>, out: Record<string, string | number> = {};
  const enums: Record<string, readonly string[]> = {
    provider_format: ["chat/completions", "responses", "messages"],
    response_type: ["json", "sse", "html", "text", "other", "absent"],
    json_kind: ["object", "array", "string", "number", "boolean", "null"],
    text_kind: ["absent", "null", "string", "array", "object", "number", "boolean"],
    finish_kind: ["stop", "length", "content_filter", "tool_calls", "function_call", "absent", "other"],
  };
  for (const [key, allowed] of Object.entries(enums)) {
    const v = source[key];
    if (typeof v === "string" && allowed.includes(v)) out[key] = v;
  }
  const maxCounts: Record<string, number> = {
    response_bytes: 16_777_216,
    choice_count: 1_048_576,
    text_chars: 1_048_576,
  };
  for (const [key, ceiling] of Object.entries(maxCounts)) {
    const v = source[key];
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= ceiling) out[key] = v;
  }
  for (const key of ["sse_framing", "error_envelope", "reasoning_present", "transport_marker_suffix"]) {
    if (typeof source[key] === "boolean") out[key] = source[key] ? 1 : 0;
  }
  const status = source.provider_http_status;
  if (typeof status === "number" && Number.isInteger(status) && status >= 200 && status <= 299) out.provider_http_status = status;
  const code = source.provider_code;
  if (typeof code === "number" && Number.isSafeInteger(code) && code >= 0) out.provider_code = code;
  return out;
}

/** Read at most 8 KiB of an error envelope and retain only its numeric code. */
export async function httpFailure(response: Response, upstream: "discord" | "llm"): Promise<Error> {
  let code: number | undefined;
  const reader = response.body?.getReader();
  if (reader) {
    let raw = "", size = 0;
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 8192) { await reader.cancel().catch(() => undefined); break; }
        raw += decoder.decode(value, { stream: true });
      }
      if (size <= 8192) {
        const json = JSON.parse(raw + decoder.decode());
        const candidate = json?.code ?? json?.error?.code;
        if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0) code = candidate;
      }
    } catch { /* Body parsing must not hide the known HTTP status or log private text. */ }
    finally { reader.releaseLock(); }
  }
  return Object.assign(new Error(`${upstream === "discord" ? "Discord" : "LLM"} HTTP ${response.status}`), {
    upstream,
    httpStatus: response.status,
    ...(code === undefined ? {} : { upstreamCode: code }),
  });
}
