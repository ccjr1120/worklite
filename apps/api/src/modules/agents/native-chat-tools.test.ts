import { CHAT_RULES } from '@worklite/db';
import { describe, expect, it } from 'vitest';
import type { GatewayToolDefinition } from '@worklite/model-gateway';
import { chatAgentSkillCatalog, chatAgentSkillTool, resolveChatAgentSkill, capturedChatRuleContents, chatWorkspaceSkillTool } from './native-chat-tools';

const tool = (name: string): GatewayToolDefinition => ({ name, description: 'Exact tool contract.', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } });
const catalog = ['query_platform', 'run_agent'].map(tool);

const choices = (definition: GatewayToolDefinition, key: 'name' | 'skillId') => (
  definition.inputSchema.properties as Record<string, { description?: string }>
)[key]?.description;

describe('native Chat Skills', () => {
  it('advertises Agent metadata without schemas', () => {
    const names = ['query_agents', 'inspect_agents', 'run_agent', 'cancel_agent_execution', 'create_agent', 'update_agent', 'delete_agent'];
    const all = names.map(tool);
    expect(chatAgentSkillCatalog(all).map((skill) => skill.name)).toEqual(expect.arrayContaining(names));
    expect(chatAgentSkillCatalog(all)).toHaveLength(names.length);
    for (const skill of chatAgentSkillCatalog(all)) expect(Object.keys(skill)).toEqual(['name', 'description']);
    expect(choices(chatAgentSkillTool(all), 'name')).not.toMatch(/inputSchema|properties|Exact tool contract/);
    expect(choices(chatAgentSkillTool([]), 'name')).toBeUndefined();
  });
  it('routes Agent reads through their Skill with Agent rules and the original contract', () => {
    const definition = tool('query_agents');
    const all = [...catalog, definition];
    const input = { path: '/agents/agent/history/run' };
    const result = resolveChatAgentSkill(all, { name: 'query_agents', input });
    expect(result.definition).toBe(definition);
    expect(result.input).toBe(input);
    expect(result.fields).toEqual([]);
    expect(result.skill.instructions).toContain(CHAT_RULES.agents.content);
  });
  it('reads captured operational references on demand', () => {
    const rules = capturedChatRuleContents([
      { path: 'references/chat-rules/agents.md', content: 'Captured Agent rules.' },
      { path: 'scripts/ignored.md', content: 'Not a rule.' },
    ]);
    const result = resolveChatAgentSkill(catalog, { name: 'run_agent' }, rules);
    expect(result.readOnly).toBe(true);
    expect(result.skill.instructions).toContain('Captured Agent rules.');
    expect(result.skill.instructions).toContain(CHAT_RULES.terminal.content);
    expect(JSON.stringify(result)).not.toContain('Not a rule.');
  });
  it('uses the captured original contract for optional reading and immediate execution', () => {
    const definition = { ...tool('run_agent'), inputSchema: { type: 'object', additionalProperties: false, required: ['agentId', 'mode'], properties: { agentId: { type: 'string' }, mode: { type: 'string', enum: ['new', 'continue', 'message'] } } } };
    const all = [definition];
    const read = resolveChatAgentSkill(all, { name: 'run_agent' }, { agents: 'Captured Agent rules.' });
    expect(read.readOnly).toBe(true);
    expect(read.skill.inputSchema).toBe(definition.inputSchema);
    expect(read.skill.instructions).toContain('Captured Agent rules.');
    const description = chatAgentSkillCatalog(all)[0].description;
    expect(description).toContain('Use mode=new for a new deliverable, even on the same project.');
    expect(description).toContain('Continue or message the original execution only when requested.');
    expect(read.skill.instructions).toContain('Use mode=new for a new independent deliverable, even if it concerns the same project or topic or references prior results.');
    expect(read.skill.instructions).toContain('Use mode=continue with the original executionId only when the user asks to continue, correct, or supplement that task.');
    expect(read.skill.instructions).toContain('Implementing a new component using a previous architecture investigation as context is a new task.');
    expect(read.skill.instructions).toContain(CHAT_RULES.terminal.content);
    const input = { agentId: 'exact-id', mode: 'message' };
    const action = resolveChatAgentSkill(all, { name: 'run_agent', input });
    expect(action.definition).toBe(definition);
    expect(action.input).toBe(input);
    expect(action.readOnly).toBe(false);
    expect(action.fields).toEqual([]);
    expect(resolveChatAgentSkill(all, { name: 'run_agent', input: {} }).fields).toContainEqual({ path: '$.agentId', rule: 'required' });
    expect(resolveChatAgentSkill(all, { name: 'run_agent', input: { ...input, mode: 'invalid' } }).fields).toContainEqual({ path: '$.mode', rule: 'enum' });
  });
  it.each([null, [], {}, { name: 'run_agent', input: null }, { name: 'run_agent', input: 'shell' }, { name: 'run_agent', extra: true }, { name: 'control_agent_instance', input: {} }, { name: 'query_platform', input: {} }])('rejects malformed or unavailable Agent Skills (%j)', (input) => {
    expect(() => resolveChatAgentSkill([...catalog, tool('control_agent_instance')], input)).toThrow();
  });
  it('advertises only workspace Skill metadata', () => {
    const skills = [
      { id: 'search', name: 'search', instructions: '---\nname: search\ndescription: >-\n  Search the web\n  for current facts.\n---\nCaptured search body.' },
      { id: 'legacy', name: 'legacy', instructions: 'Legacy private body.' },
    ];
    const summary = choices(chatWorkspaceSkillTool(skills), 'skillId');
    expect(summary).toContain('Search the web for current facts.');
    expect(summary).toContain('legacy');
    expect(summary).not.toContain('Captured search body.');
    expect(summary).not.toContain('Legacy private body.');
    expect(choices(chatWorkspaceSkillTool([]), 'skillId')).toBeUndefined();
  });
  it('bounds resident workspace Skill descriptions', () => {
    const skills = [{ id: 'long', name: 'long', instructions: `---\nname: long\ndescription: ${'Detailed trigger. '.repeat(100)}\n---\nFull body.` }];
    expect(choices(chatWorkspaceSkillTool(skills), 'skillId')?.length).toBeLessThan(500);
  });
});
