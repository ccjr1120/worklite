import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelGateway, ModelGatewayError } from './index';

afterEach(() => vi.unstubAllGlobals());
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
      const event = events[index++] as { type: string };
      controller.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
    } else if (fail) controller.error(new TypeError('terminated', { cause: Object.assign(new Error('Body timeout'), { code: 'UND_ERR_BODY_TIMEOUT' }) }));
    else controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
}
const request = {
  candidates: [{ provider: { id: 'p', adapter: 'openai' as const, operation: 'responses' as const, apiKey: 'key' }, model: 'model' }],
  systemPrompt: 'You are Chat.', messages: [{ role: 'user' as const, content: 'Check the task.' }], skillScripts: [],
  builtinTools: [{ name: 'inspect', description: 'Inspect', inputSchema: { type: 'object', properties: {} } }],
};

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
    const events = kind === 'tool' ? call : [
      { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } },
      { type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'Partial answer' },
    ];
    const fetch = vi.fn(async () => response(events, true));
    vi.stubGlobal('fetch', fetch);
    await expect(createModelGateway().generateAgentStep(request)).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' });
    expect(fetch).toHaveBeenCalledTimes(1);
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
