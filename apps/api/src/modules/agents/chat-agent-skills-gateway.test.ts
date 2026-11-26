import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelGateway, type GatewayToolDefinition, type ModelProviderConfig } from '@worklite/model-gateway';
import { platformSkillPackageFiles } from '@worklite/db';
import { CHAT_AGENT_TOOLS } from './agent-collaboration.service';
import { chatAgentSkillTool, chatPlatformSkillTool, chatWorkspaceSkillTool, isChatAgentSkill } from './native-chat-tools';

const manifest = JSON.parse(platformSkillPackageFiles().find((file) => file.path === 'scripts/tools.json')!.content);
const catalog = [...CHAT_AGENT_TOOLS, ...Object.values(manifest)] as GatewayToolDefinition[];
const platformSkills = Object.entries(manifest).flatMap(([path, value]) => {
  const definition = value as GatewayToolDefinition;
  return path.startsWith('scripts/') && !isChatAgentSkill(definition.name) ? [definition] : [];
});
const builtinTools = [
  chatAgentSkillTool(catalog),
  chatPlatformSkillTool(platformSkills),
  chatWorkspaceSkillTool([{ id: 'skill_example', name: 'workspace-example', instructions: '---\nname: workspace-example\ndescription: Read workspace examples.\n---\nPrivate instructions.' }]),
];
const systemPrompt = 'You are Chat.';
const request = (provider: ModelProviderConfig) => createModelGateway().generateAgentStep({
  candidates: [{ provider, model: 'model' }], systemPrompt,
  messages: [{ role: 'user', content: 'List the available Agents.' }], skillScripts: [], builtinTools,
});

afterEach(() => vi.unstubAllGlobals());

describe('Chat Skill provider transport', () => {
  it.each([
    { id: 'p', adapter: 'openai', operation: 'responses', apiKey: 'key' },
    { id: 'p', adapter: 'openai', operation: 'chat/completions', apiKey: 'key' },
    { id: 'p', adapter: 'anthropic', operation: 'messages', apiKey: 'key' },
  ] satisfies ModelProviderConfig[])('sends Skill metadata in tool parameters to $adapter/$operation', async (provider) => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));
    // An empty provider stream is enough to inspect the actual wire request.
    await request(provider).catch(() => undefined);
    expect(bodies.length).toBeGreaterThan(0);
    const { tools, ...conversation } = bodies[0];
    type Schema = { properties: Record<string, { description?: string }> };
    type FunctionTool = { name: string; parameters?: Schema; input_schema?: Schema };
    const definitions = (tools as Array<FunctionTool & { function?: FunctionTool }>).map((tool) => tool.function ?? tool);
    expect(definitions.map((tool) => tool.name)).toEqual(['agent_skill', 'platform_skill', 'read_skill']);
    const [agentTool, platformTool, workspaceTool] = definitions;
    const choices = (tool: FunctionTool, key: string) => (tool.parameters ?? tool.input_schema)!.properties[key].description;
    expect(choices(agentTool, 'name')).toContain('run_agent: Delegate the original request');
    expect(choices(platformTool, 'name')).toContain('inspect_workspace:');
    expect(choices(workspaceTool, 'skillId')).toContain('Read workspace examples.');
    expect(JSON.stringify(tools)).not.toMatch(/continuationReason|Private instructions\./);
    expect(JSON.stringify(conversation)).not.toMatch(/run_agent|inspect_workspace|workspace-example/);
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
