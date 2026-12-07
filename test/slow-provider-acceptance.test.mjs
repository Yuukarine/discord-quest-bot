import { afterEach, expect, it, vi } from 'vitest';
import { APIProvider } from '../src/api-provider';
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });
it('accepts the same direct-provider latency fixture at 220700 ms', async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('synthetic timeout', 'TimeoutError')), ms);
    return controller.signal;
  });
  const answer = 'same synthetic answer';
  const fetcher = vi.fn((_url, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(Response.json({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] })), 220700);
    init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason); }, { once: true });
  }));
  const result = new APIProvider({ LLM_API_KEY: 'fixture', LLM_MODEL: 'fixture' }, fetcher, async () => undefined)
    .complete({ prompt: 'same synthetic input' }).then(text => ({ status: 'answered', text }), () => ({ status: 'miss' }));
  await vi.runAllTimersAsync();
  const settled = await result;
  expect(settled.status).toBe('answered');
  expect(settled.text).toBe(answer);
  expect(fetcher).toHaveBeenCalledOnce();
});
