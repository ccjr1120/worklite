import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelGateway, type GatewayToolDefinition } from './index';

// A fixed tool list keeps the provider's cached prefix: loaded tools run through call_tool.
const loader: GatewayToolDefinition = { name: 'load_tool', description: 'Load a tool.', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } };
const progress: GatewayToolDefinition = { name: 'read_progress', description: 'Read progress.', inputSchema: { type: 'object', additionalProperties: false, required: ['taskId'], properties: { taskId: { type: 'string' } } } };
const chunk = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;

function respondWithCall(name: string, args: unknown) {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null)
      + chunk({}, 'tool_calls') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }));
  return bodies;
}

const step = (builtinTools: GatewayToolDefinition[]) => createModelGateway().generateAgentStep({
  candidates: [{ provider: { id: 'p', adapter: 'openai', operation: 'chat/completions', apiKey: 'key' }, model: 'model' }],
  systemPrompt: 'You are Chat.', messages: [{ role: 'user', content: 'Check the task.' }], skillScripts: [], builtinTools, directToolNames: ['load_tool'],
});
const toolNames = (body: Record<string, unknown> | undefined) => (body?.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);

afterEach(() => vi.unstubAllGlobals());

describe('call_tool dispatch', () => {
  it('sends the same tool list whether or not a tool is loaded', async () => {
    const before = respondWithCall('load_tool', { name: 'read_progress' });
    await step([loader]);
    const after = respondWithCall('load_tool', { name: 'read_progress' });
    await step([loader, progress]);
    expect(toolNames(before[0])).toEqual(['load_tool', 'call_tool']);
    expect(after[0]?.tools).toEqual(before[0]?.tools);
  });

  it('resolves a dispatched call to the loaded tool and its arguments', async () => {
    respondWithCall('call_tool', { name: 'read_progress', arguments: { taskId: 't1' } });
    const result = await step([loader, progress]);
    expect(result.toolCalls).toEqual([{ toolCallId: 'c1', toolName: 'read_progress', input: { taskId: 't1' } }]);
  });

  it('rejects an unloaded tool and validates dispatched arguments against the loaded schema', async () => {
    respondWithCall('call_tool', { name: 'read_progress', arguments: { taskId: 't1' } });
    expect((await step([loader])).toolCalls[0]?.rejection).toContain('Load it with load_tool first');
    respondWithCall('call_tool', { name: 'read_progress', arguments: {} });
    expect((await step([loader, progress])).toolCalls[0]?.rejection).toContain('taskId');
  });
});

it('marks both Anthropic cache breakpoints with the requested one-hour lifetime', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }));
  await createModelGateway().generateAgentStep({
    candidates: [{ provider: { id: 'p', adapter: 'anthropic', operation: 'messages', apiKey: 'key' }, model: 'model' }],
    systemPrompt: 'You are Chat.', messages: [{ role: 'user', content: 'Wait for the task.' }], skillScripts: [], builtinTools: [loader], promptCacheTtl: '1h',
  }).catch(() => undefined);
  expect(JSON.stringify(bodies[0]?.system)).toContain('"ttl":"1h"');
  expect(JSON.stringify(bodies[0]?.messages)).toContain('"ttl":"1h"');
});
