import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelGateway, type ModelProviderConfig } from '@worklite/model-gateway';
import { platformSkillPackageFiles } from '@worklite/db';
import { CHAT_AGENT_TOOLS } from './agent-collaboration.service';
import { CHAT_AGENT_SKILL_TOOL, DISCOVER_CHAT_TOOLS, chatAgentSkillsPrompt, visibleChatTools } from './native-chat-tools';

const manifest = JSON.parse(platformSkillPackageFiles().find((file) => file.path === 'scripts/tools.json')!.content);
const catalog = [...CHAT_AGENT_TOOLS, ...Object.values(manifest), CHAT_AGENT_SKILL_TOOL, DISCOVER_CHAT_TOOLS] as Parameters<typeof visibleChatTools>[0];
const builtinTools = visibleChatTools(catalog, new Set());
const systemPrompt = chatAgentSkillsPrompt(catalog);
const request = (provider: ModelProviderConfig) => createModelGateway().generateAgentStep({
  candidates: [{ provider, model: 'model' }], systemPrompt,
  messages: [{ role: 'user', content: 'List the available Agents.' }], skillScripts: [], builtinTools,
});

afterEach(() => vi.unstubAllGlobals());

describe('Agent Skill provider transport', () => {
  it.each([
    { id: 'p', adapter: 'openai', operation: 'responses', apiKey: 'key' },
    { id: 'p', adapter: 'openai', operation: 'chat/completions', apiKey: 'key' },
    { id: 'p', adapter: 'anthropic', operation: 'messages', apiKey: 'key' },
  ] satisfies ModelProviderConfig[])('sends metadata without individual Agent schemas to $adapter/$operation', async (provider) => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));
    // An empty provider stream is enough to inspect the actual wire request.
    await request(provider).catch(() => undefined);
    expect(bodies.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(bodies[0].tools);
    expect(serialized).toContain('agent_skill');
    for (const name of ['query_agents', 'inspect_agents', 'run_agent', 'cancel_agent_execution', 'create_agent', 'update_agent', 'delete_agent', 'inspect_agent_run', 'control_agent_instance']) {
      expect(serialized).not.toContain(name);
    }
    expect(serialized).not.toContain('continuationReason');
    expect(systemPrompt).toContain('run_agent');
    expect(systemPrompt).not.toContain('inputSchema');
  });

  it('accepts a provider Skill call with original operation arguments without discovery', async () => {
    const input = { name: 'run_agent', input: { agentId: 'chosen', task: 'Original request', mode: 'new' } };
    const chunk = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'skill_call', type: 'function', function: { name: 'agent_skill', arguments: JSON.stringify(input) } }] }, null)
        + chunk({}, 'tool_calls') + 'data: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )));
    const result = await request({ id: 'p', adapter: 'openai', operation: 'chat/completions', apiKey: 'key' });
    expect(result.toolCalls).toEqual([{ toolCallId: 'skill_call', toolName: 'agent_skill', input }]);
    expect(JSON.stringify(result.responseMessages)).toContain('agent_skill');
  });
});
