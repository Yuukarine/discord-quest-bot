import { afterEach, describe, expect, it, vi } from "vitest";
import { APIProvider, PROVIDER_TIMEOUT_MS } from "../src/api-provider";
import { failureDetails } from "../src/failure-details";

const config = { LLM_API_KEY: "PRIVATE_KEY", LLM_MODEL: "fixture-model" };
const response = (body, contentType = "text/event-stream") => new Response(body, { headers: { "Content-Type": contentType } });
const event = (value) => `data: ${JSON.stringify(value)}\n\n`;
const chunk = (content, finish_reason = null) => ({ choices: [{ delta: { content }, finish_reason }] });
const sse = (...frames) => frames.join("") + "data: [DONE]\n\n";
const provider = (fetcher, wait = vi.fn(async () => undefined)) =>
  new APIProvider(config, fetcher, wait);

afterEach(() => vi.useRealTimers());

describe("OpenAI-compatible chat completion SSE", () => {
  it("requests streaming and reconstructs UTF-8 text across arbitrary byte boundaries", async () => {
    const bytes = new TextEncoder().encode(sse(
      ": keepalive\n\n",
      event({ choices: [{ delta: { role: "assistant" }, finish_reason: null }] }),
      event(chunk("Phần đầu ")),
      event(chunk("tiếng Việt 🌱", "stop")),
    ));
    const fetcher = vi.fn(async () => response(new ReadableStream({ start(controller) {
      controller.enqueue(bytes.slice(0, 47)); controller.enqueue(bytes.slice(47, 83));
      controller.enqueue(bytes.slice(83, 89)); controller.enqueue(bytes.slice(89)); controller.close();
    } })));
    expect(await provider(fetcher).complete({ prompt: "hello" })).toBe("Phần đầu tiếng Việt 🌱");
    const body = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(body.stream).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([300_000, 600_000])("continues reading an answer delayed by %i ms within the bounded job window", async delay => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => response(new ReadableStream({ start(controller) {
      setTimeout(() => { controller.enqueue(new TextEncoder().encode(sse(event(chunk("long answer", "stop"))))); controller.close(); }, delay);
    } })));
    const pending = provider(fetcher).complete({ prompt: "long task" });
    await vi.advanceTimersByTimeAsync(delay);
    await expect(pending).resolves.toBe("long answer");
    expect(delay).toBeLessThan(PROVIDER_TIMEOUT_MS);
  });

  it("does not retry a 200 stream that ends without its completion marker", async () => {
    const fetcher = vi.fn(async () => response(event(chunk("PRIVATE_PARTIAL", "stop"))));
    const error = await provider(fetcher).complete({ prompt: "hello" }).catch(value => value);
    expect(error).toBeInstanceOf(Error);
    expect(failureDetails(error)).toEqual(expect.objectContaining({ failure: "provider_stream_incomplete" }));
    expect(error.message).not.toContain("PRIVATE");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([
    [event({ choices: [{ delta: { refusal: "PRIVATE_REFUSAL" }, finish_reason: null }] }), "LLM safety refusal"],
    [event(chunk("partial", "length")), "Truncated LLM response"],
  ])("preserves refusal/truncation behavior without retrying a completed stream", async (frame, message) => {
    const fetcher = vi.fn(async () => response(sse(frame)));
    await expect(provider(fetcher).complete({ prompt: "hello" })).rejects.toThrow(message);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("does not leak malformed event bodies or retry after a successful HTTP response", async () => {
    const fetcher = vi.fn(async () => response("data: {\"PRIVATE_BODY\":\n\ndata: [DONE]\n\n"));
    const error = await provider(fetcher).complete({ prompt: "PRIVATE_PROMPT" }).catch(value => value);
    expect(failureDetails(error)).toMatchObject({ failure: "invalid_provider_response", provider_reason: "malformed_stream" });
    expect(JSON.stringify(failureDetails(error))).not.toContain("PRIVATE");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("retries a transient HTTP miss before accepting a stream, reusing the same logical request", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(response(sse(event(chunk("recovered", "stop")))));
    const wait = vi.fn(async () => undefined);
    expect(await provider(fetcher, wait).complete({ prompt: "hello" })).toBe("recovered");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual(JSON.parse(fetcher.mock.calls[1][1].body));
  });
});
