import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleStreamingMode } from '../handlers/streamHandler';

const encoder = new TextEncoder();
const hooks = { beforeRequestHooksResult: [], afterRequestHooksResult: [] };
const proxy = (body: ReadableStream<Uint8Array>, transform?: (chunk: string) => string) => handleStreamingMode(
  new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
  'openai', transform, 'https://example.test/v1/chat/completions', true, {}, 'chatComplete', hooks
);

afterEach(() => vi.restoreAllMocks());

describe('Gateway provider streams', () => {
  const firstFrame = 'data: {"text":"你好"}\n\n';

  it('forwards frames split across CRLF and UTF-8 byte boundaries', async () => {
    const bytes = encoder.encode(firstFrame.replaceAll('\n', '\r\n'));
    let index = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (index < bytes.length) controller.enqueue(bytes.subarray(index, ++index));
        else controller.close();
      },
    });
    await expect(proxy(body).text()).resolves.toBe(firstFrame);
    expect(body.locked).toBe(false);
  });

  it.each(['read', 'transform', 'partial frame'] as const)('errors the downstream stream after a %s failure', async (failure) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { upstream = controller; } });
    const reader = proxy(body, failure === 'transform' ? (frame) => {
      if (frame.endsWith('broken')) throw new Error('transform failed');
      return frame + '\n\n';
    } : undefined).body!.getReader();
    upstream.enqueue(encoder.encode(firstFrame));
    await expect(reader.read()).resolves.toEqual({ done: false, value: encoder.encode(firstFrame) });
    if (failure === 'read') upstream.error(new Error('read failed'));
    else {
      upstream.enqueue(encoder.encode(failure === 'transform' ? 'data: broken\n\n' : 'data: {"text":'));
      upstream.close();
    }
    await expect(reader.read()).rejects.toThrow(/failed|incomplete event/);
    await vi.waitFor(() => expect(body.locked).toBe(false));
  });

  it('unblocks and releases the upstream reader when a downstream subscriber cancels', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const reader = proxy(body).body!.getReader();
    await reader.cancel();
    await vi.waitFor(() => expect(body.locked).toBe(false));
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
