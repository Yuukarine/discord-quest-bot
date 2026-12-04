import { describe, expect, it, vi } from "vitest";
import { APIProvider, PROVIDER_ATTEMPTS, PROVIDER_TIMEOUT_MS } from "../src/api-provider";
import { SafetyGuard } from "../src/safety";

const config = { LLM_API_KEY: "fixture-key", LLM_MODEL: "fixture-model" };
const result = (format, text = "verified answer") => format === "responses"
  ? { output: [{ type: "message", content: [{ type: "output_text", text }] }] }
  : format === "messages" ? { content: [{ type: "text", text }] }
  : { choices: [{ message: { content: text }, finish_reason: "stop" }] };
const formats = ["chat/completions", "responses", "messages"];
const setup = (format = "chat/completions", extra = {}) => {
  const fetcher = vi.fn(), wait = vi.fn().mockResolvedValue(undefined);
  return { fetcher, wait, provider: new APIProvider({ ...config, LLM_API_FORMAT: format, ...extra }, fetcher, wait) };
};

describe("validated bounded provider retries", () => {
  it.each(formats)("validates %s once, with no separate confirmation request", async format => {
    const { fetcher, wait, provider } = setup(format);
    fetcher.mockResolvedValueOnce(Response.json(result(format)));
    expect(await provider.complete({ prompt: "hello" })).toBe("verified answer");
    expect(fetcher).toHaveBeenCalledTimes(1); expect(wait).not.toHaveBeenCalled();
  });
  it.each([408, 429, 500, 502, 503, 504])("retries transient HTTP %i then accepts a valid answer", async status => {
    const { fetcher, wait, provider } = setup();
    fetcher.mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(Response.json(result("chat/completions")));
    expect(await provider.complete({ prompt: "hello" })).toBe("verified answer");
    expect(fetcher).toHaveBeenCalledTimes(2); expect(wait).toHaveBeenCalledWith(250);
    expect(fetcher.mock.calls[0][1].body).toBe(fetcher.mock.calls[1][1].body);
    expect(fetcher.mock.calls[0][1].signal).not.toBe(fetcher.mock.calls[1][1].signal);
  });
  it.each([429, 503])("honors Retry-After for HTTP %i only up to five seconds", async status => {
    const { fetcher, wait, provider } = setup();
    fetcher.mockResolvedValueOnce(new Response(null, { status, headers: { "Retry-After": "100" } }))
      .mockResolvedValueOnce(Response.json(result("chat/completions")));
    expect(await provider.complete({ prompt: "hello" })).toBe("verified answer"); expect(wait).toHaveBeenCalledWith(5000);
  });
  it("ignores invalid Retry-After rather than waiting without a bound", async () => {
    const { fetcher, wait, provider } = setup();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "not-a-delay" } }))
      .mockResolvedValueOnce(Response.json(result("chat/completions")));
    await provider.complete({ prompt: "hello" }); expect(wait).toHaveBeenCalledWith(250);
  });
  it.each([400, 401, 403, 404, 413, 422])("does not retry permanent HTTP %i", async status => {
    const { fetcher, wait, provider } = setup(); fetcher.mockResolvedValue(new Response(null, { status }));
    await expect(provider.complete({ prompt: "hello" })).rejects.toThrow(`LLM HTTP ${status}`);
    expect(fetcher).toHaveBeenCalledTimes(1); expect(wait).not.toHaveBeenCalled();
  });
  it.each([new TypeError("connection reset"), new DOMException("timed out", "TimeoutError")])("retries network/timeouts without leaking raw errors", async failure => {
    const { fetcher, provider } = setup();
    fetcher.mockRejectedValueOnce(failure).mockResolvedValueOnce(Response.json(result("chat/completions")));
    expect(await provider.complete({ prompt: "hello" })).toBe("verified answer"); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each(formats)("retries empty and malformed %s envelopes", async format => {
    const { fetcher, wait, provider } = setup(format);
    fetcher.mockResolvedValueOnce(new Response('{"truncated":')).mockResolvedValueOnce(Response.json(result(format, "")))
      .mockResolvedValueOnce(Response.json(result(format)));
    expect(await provider.complete({ prompt: "hello" })).toBe("verified answer");
    expect(fetcher).toHaveBeenCalledTimes(3); expect(wait.mock.calls).toEqual([[250], [750]]);
  });
  it.each([
    ["chat/completions", { choices: [{ message: { content: "partial" }, finish_reason: "length" }] }],
    ["responses", { status: "incomplete", output_text: "partial", incomplete_details: { reason: "max_output_tokens" } }],
    ["messages", { content: [{ type: "text", text: "partial" }], stop_reason: "max_tokens" }],
  ])("never accepts a flagged truncated %s answer", async (format, partial) => {
    const { fetcher, provider } = setup(format);
    fetcher.mockResolvedValueOnce(Response.json(partial)).mockResolvedValueOnce(Response.json(result(format)));
    expect(await provider.complete({ prompt: "hello" })).toBe("verified answer"); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["chat/completions", { choices: [{ message: { refusal: "denied" }, finish_reason: "stop" }] }],
    ["chat/completions", { choices: [{ message: { content: "denied" }, finish_reason: "content_filter" }] }],
    ["responses", { output: [{ type: "message", content: [{ type: "refusal", refusal: "denied" }] }] }],
    ["responses", { status: "incomplete", incomplete_details: { reason: "content_filter" } }],
    ["messages", { content: [{ type: "text", text: "denied" }], stop_reason: "refusal" }],
  ])("does not retry %s safety refusals", async (format, refusal) => {
    const { fetcher, wait, provider } = setup(format); fetcher.mockResolvedValueOnce(Response.json(refusal));
    await expect(provider.complete({ prompt: "hello" })).rejects.toThrow("safety refusal");
    expect(fetcher).toHaveBeenCalledTimes(1); expect(wait).not.toHaveBeenCalled();
  });
  it.each([
    ["chat/completions", { choices: [{ message: { content: 42 } }] }],
    ["responses", { output: [{ type: "message", content: [{ type: "output_text", text: {} }] }] }],
    ["messages", { content: [{ type: "text", text: 42 }] }],
  ])("rejects non-string %s content instead of coercing it", async (format, invalid) => {
    const { fetcher, provider } = setup(format);
    fetcher.mockResolvedValueOnce(Response.json(invalid)).mockResolvedValueOnce(Response.json(result(format)));
    expect(await provider.complete({ prompt: "hello" })).toBe("verified answer"); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("caps attempts/backoff and fits three generation stages under the lease", async () => {
    const { fetcher, wait, provider } = setup(); fetcher.mockImplementation(async () => new Response(null, { status: 503 }));
    await expect(provider.complete({ prompt: "hello" })).rejects.toThrow("LLM HTTP 503");
    expect(fetcher).toHaveBeenCalledTimes(PROVIDER_ATTEMPTS); expect(wait.mock.calls).toEqual([[250], [750]]);
    expect(3 * (PROVIDER_ATTEMPTS * PROVIDER_TIMEOUT_MS + 2 * 5000)).toBeLessThan(240_000);
  });
  it("retries interrupted streams but not oversized bodies", async () => {
    const { fetcher, provider } = setup();
    fetcher.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { controller.error(new Error("private transport details")); } })))
      .mockResolvedValueOnce(Response.json(result("chat/completions")));
    expect(await provider.complete({ prompt: "hello" })).toBe("verified answer");
    fetcher.mockReset().mockImplementation(async () => new Response("x".repeat(262_145)));
    await expect(provider.complete({ prompt: "hello" })).rejects.toThrow("too large"); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(formats)("validates JSON-mode content and retries malformed %s JSON", async format => {
    const { fetcher, provider } = setup(format);
    fetcher.mockResolvedValueOnce(Response.json(result(format, '{"allow":')))
      .mockResolvedValueOnce(Response.json(result(format, '{"allow":true,"category":"safe"}')));
    expect(JSON.parse(await provider.complete({ prompt: "hello", jsonMode: true })).allow).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("no token-saving budget", () => {
  it.each(["chat/completions", "responses"])("omits token caps in %s and does not force concise answers", async format => {
    const { fetcher, provider } = setup(format); fetcher.mockResolvedValueOnce(Response.json(result(format, "x".repeat(20_000))));
    expect((await provider.complete({ prompt: "explain" })).length).toBe(20_000);
    const body = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(body.max_tokens).toBeUndefined(); expect(body.max_output_tokens).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("concise");
  });
  it("sets only the mandatory messages technical output ceiling, configurable for the model", async () => {
    for (const [setting, expected] of [[undefined, 16384], ["32768", 32768]]) {
      const { fetcher, provider } = setup("messages", { LLM_MESSAGES_MAX_TOKENS: setting });
      fetcher.mockResolvedValueOnce(Response.json(result("messages"))); await provider.complete({ prompt: "explain" });
      expect(JSON.parse(fetcher.mock.calls[0][1].body).max_tokens).toBe(expected);
    }
    for (const value of ["", "NaN", "0", "-1", "1.5", "9007199254740992"]) {
      expect(() => setup("messages", { LLM_MESSAGES_MAX_TOKENS: value })).toThrow("positive safe integer");
    }
  });
  it("guard uses transport validation/retries and denies a valid negative verdict without retry", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(result("chat/completions", '{"allow":')))
      .mockResolvedValueOnce(Response.json(result("chat/completions", '{"allow":false,"category":"safe"}')));
    const transport = new APIProvider(config, fetcher, async () => undefined);
    const guard = new SafetyGuard({}, transport);
    expect(await guard.allows("fixture", "strict", "input")).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [, init] of fetcher.mock.calls) expect(JSON.parse(init.body).max_tokens).toBeUndefined();
  });
});
