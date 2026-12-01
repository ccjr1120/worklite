import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelGateway, type GatewayToolDefinition, type ModelProviderConfig } from '@worklite/model-gateway';
import { CHAT_AGENT_TOOLS } from './agent-collaboration.service';
import { chatToolLoader } from './native-chat-tools';

const bgTaskTool = CHAT_AGENT_TOOLS.find((tool) => tool.name === 'run_bg_task')!;
const loadTool = chatToolLoader([bgTaskTool], []);
const request = (provider: ModelProviderConfig, builtinTools: GatewayToolDefinition[] = [loadTool]) => createModelGateway().generateAgentStep({
  candidates: [{ provider, model: 'model' }], systemPrompt: 'You are Chat.',
  messages: [{ role: 'user', content: 'Start a task.' }], skillScripts: [], builtinTools,
});

afterEach(() => vi.unstubAllGlobals());

describe('Chat tool provider transport', () => {
  it.each([
    { id: 'p', adapter: 'openai', operation: 'responses', apiKey: 'key' },
    { id: 'p', adapter: 'openai', operation: 'chat/completions', apiKey: 'key' },
    { id: 'p', adapter: 'anthropic', operation: 'messages', apiKey: 'key' },
  ] satisfies ModelProviderConfig[])('exposes only the loader and metadata on the initial $adapter/$operation request', async (provider) => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));
    await request(provider).catch(() => undefined);
    const { tools, ...conversation } = bodies[0];
    type Definition = { name: string };
    const definitions = (tools as Array<Definition & { function?: Definition }>).map((tool) => tool.function ?? tool);
    expect(definitions.map((tool) => tool.name)).toEqual(['load_tool']);
    expect(JSON.stringify(tools)).toContain('run_bg_task: Delegate the original request');
    expect(JSON.stringify(tools)).not.toMatch(/continuationReason|agentId/);
    expect(JSON.stringify(conversation)).not.toContain('run_bg_task');
  });

  it('adapts an actual call only when its params are exposed and rejects a direct bypass', async () => {
    const input = { agentId: 'chosen', task: 'Original request', mode: 'new' };
    const chunk = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'real_call', type: 'function', function: { name: 'run_bg_task', arguments: JSON.stringify(input) } }] }, null)
        + chunk({}, 'tool_calls') + 'data: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )));
    const provider = { id: 'p', adapter: 'openai', operation: 'chat/completions', apiKey: 'key' } as const;
    const denied = await request(provider);
    expect(denied.toolCalls).toMatchObject([{ toolCallId: 'real_call', toolName: 'run_bg_task', input, normalizationFailure: 'INVALID_TOOL_REQUEST' }]);
    const allowed = await request(provider, [bgTaskTool]);
    expect(allowed.toolCalls).toEqual([{ toolCallId: 'real_call', toolName: 'run_bg_task', input }]);
    expect(JSON.stringify(allowed.responseMessages)).toContain('run_bg_task');
  });
});
