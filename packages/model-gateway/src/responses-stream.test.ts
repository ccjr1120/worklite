import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelGateway, ModelGatewayError } from './index';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const reasoning = [
  { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } },
  { type: 'response.reasoning_summary_part.added', item_id: 'rs_1', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: '' } },
  { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, summary_index: 0, delta: 'Checking the task.' },
];
const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'inspect', arguments: '{}', status: 'completed' };
const call = [
  { type: 'response.output_item.added', output_index: 1, item: { ...item, arguments: '', status: 'in_progress' } },
  { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{}' },
  { type: 'response.output_item.done', output_index: 1, item },
];
const completed = { type: 'response.completed', response: { id: 'resp_1', created_at: 1, model: 'model', status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } };
function response(events: unknown[], fail = false) {
  let index = 0;
  return new Response(new ReadableStream({ pull(controller) {
    if (index < events.length) {
      const event = events[index++];
      controller.enqueue(new TextEncoder().encode(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`));
    } else if (fail) controller.error(new TypeError('terminated', { cause: Object.assign(new Error('Body timeout'), { code: 'UND_ERR_BODY_TIMEOUT' }) }));
    else controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
}
const request = {
  candidates: [{ provider: { id: 'p', adapter: 'openai' as const, operation: 'responses' as const, apiKey: 'key' }, model: 'model' }],
  systemPrompt: 'You are Chat.', messages: [{ role: 'user' as const, content: 'Check the task.' }], skillScripts: [],
  builtinTools: [{ name: 'inspect', description: 'Inspect', inputSchema: { type: 'object', properties: {} } }],
};
const responseText = [
  { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } },
  { type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
  { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'Partial answer' },
];
const chatChunk = (delta: Record<string, string>, finish_reason: string | null) => ({
  id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta, finish_reason }],
});
const chatRequest = { ...request, candidates: [{ provider: { id: 'p', adapter: 'openai' as const, apiKey: 'key' }, model: 'model' }] };

describe('Responses stream interruption', () => {
  it('retries a body timeout after reasoning before any text or completed call', async () => {
    const fetch = vi.fn().mockImplementationOnce(async () => response([...reasoning, ...call.slice(0, 2)], true)).mockImplementationOnce(async () => response([...call, completed]));
    vi.stubGlobal('fetch', fetch);
    const observed: string[] = [];
    const result = await createModelGateway().generateAgentStep({ ...request, onReasoningDelta: (text) => { observed.push(text); } });
    expect(observed).toEqual(['Checking the task.']);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.toolCalls).toEqual([{ toolCallId: 'call_1', toolName: 'inspect', input: {} }]);
  });

  it.each(['text', 'tool'] as const)('does not replay a response after completed %s output', async (kind) => {
    const events = kind === 'tool' ? call : responseText;
    const fetch = vi.fn(async () => response(events, true));
    vi.stubGlobal('fetch', fetch);
    await expect(createModelGateway().generateAgentStep(request)).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a clean EOF without a Responses completion event and never falls back after text', async () => {
    const fetch = vi.fn(async () => response(responseText));
    vi.stubGlobal('fetch', fetch);
    const onTextDelta = vi.fn();
    await expect(createModelGateway().generateAgentStep({
      ...request, candidates: [...request.candidates, { ...request.candidates[0]!, model: 'fallback' }], onTextDelta,
    })).rejects.toThrow('ended before its completion signal');
    expect(onTextDelta).toHaveBeenCalledExactlyOnceWith('Partial answer');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not treat a Responses incomplete event without a reason as success', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response([...responseText, {
      type: 'response.incomplete', response: { ...completed.response, status: 'incomplete' },
    }])));
    await expect(createModelGateway().generateAgentStep(request)).rejects.toThrow('reported an incomplete response');
  });

  it('bounds retries and reports a provider failure after repeated reasoning-only timeouts', async () => {
    const fetch = vi.fn(async () => response(reasoning, true));
    vi.stubGlobal('fetch', fetch);
    const failure = await createModelGateway().generateAgentStep(request).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ModelGatewayError);
    expect(failure).toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('Chat Completions stream interruption', () => {
  const text = chatChunk({ content: 'Partial answer' }, null);
  const stop = chatChunk({}, 'stop');

  it('requires a finish_reason even when the stream sends [DONE]', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response([text, '[DONE]'])));
    await expect(createModelGateway().generateAgentStep(chatRequest)).rejects.toThrow('ended before its completion signal');
  });

  it('accepts finish_reason at EOF without [DONE] and preserves the length reason', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response([text, chatChunk({}, 'length')])));
    await expect(createModelGateway().generateAgentStep(chatRequest)).resolves.toMatchObject({ text: 'Partial answer', finishReason: 'length' });
  });

  it('surfaces a malformed frame after text even when a valid stop follows', async () => {
    const fetch = vi.fn(async () => response([text, '{"choices":', stop, '[DONE]']));
    vi.stubGlobal('fetch', fetch);
    await expect(createModelGateway().generateAgentStep(chatRequest)).rejects.toThrow('invalid response stream');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('times out a stalled body after text without retrying the model', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(text)}\n\n`));
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetch);
    let signalText!: () => void;
    const receivedText = new Promise<void>((resolve) => { signalText = resolve; });
    const failure = expect(createModelGateway().generateAgentStep({
      ...chatRequest, onTextDelta: signalText,
    })).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED', message: expect.stringContaining('超时') });
    await receivedText;
    await vi.advanceTimersByTimeAsync(120_001);
    await failure;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('Anthropic Messages stream interruption', () => {
  const messages = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Answer' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
  ];
  const anthropicRequest = { ...request, candidates: [{ provider: { id: 'p', adapter: 'anthropic' as const, apiKey: 'key' }, model: 'model' }] };

  it('requires message_stop even after a stop_reason', async () => {
    const fetch = vi.fn().mockImplementationOnce(async () => response(messages))
      .mockImplementationOnce(async () => response([...messages, { type: 'message_stop' }]));
    vi.stubGlobal('fetch', fetch);
    const gateway = createModelGateway();
    await expect(gateway.generateAgentStep(anthropicRequest)).rejects.toThrow('ended before its completion signal');
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(gateway.generateAgentStep(anthropicRequest)).resolves.toMatchObject({ text: 'Answer', finishReason: 'stop' });
  });
});
