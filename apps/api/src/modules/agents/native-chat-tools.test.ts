import { CHAT_DELEGATION_RULE, CHAT_RULES } from '@worklite/db';
import { describe, expect, it } from 'vitest';
import type { GatewayToolDefinition } from '@worklite/model-gateway';
import { CHAT_AGENT_SKILL_TOOL, chatAgentSkillCatalog, chatAgentSkillsPrompt, resolveChatAgentSkill, DISCOVER_CHAT_TOOLS, capturedChatRuleContents, CHAT_TOOL_DISCOVERY_PROMPT, chatSkillsPrompt, discoverChatTools, loadedChatToolNames, nativeChatTurnKey, nativeChatInstructions, visibleChatTools } from './native-chat-tools';

const tool = (name: string): GatewayToolDefinition => ({ name, description: 'Exact tool contract.', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } });
const catalog = [CHAT_AGENT_SKILL_TOOL, DISCOVER_CHAT_TOOLS, ...['ask_user', 'query_platform', 'run_agent', 'upload_local_images', 'upload_local_files', 'update_chat', 'wait_chat_conversation', 'custom_future_tool'].map(tool)];

describe('native Chat tool discovery', () => {
  it('loads memory tools on demand without changing contracts', () => {
    const names = ['search_memories', 'list_memories', 'save_memory', 'update_memory', 'delete_memory'];
    const visible = visibleChatTools([...catalog, ...names.map(tool)], new Set());
    expect(visible.map((entry) => entry.name)).toEqual(['agent_skill', 'discover_tools']);
    const result = discoverChatTools([...catalog, ...names.map(tool)], { groups: ['memory'] }, 'turn');
    expect(result.toolNames).toEqual(names);
    expect(result.rules.map((rule) => rule.topic)).toEqual(['memory', 'tooling']);
  });
  it('starts with Skill execution and discovery without side effects', () => {
    expect(visibleChatTools(catalog, new Set()).map((entry) => entry.name)).toEqual(['agent_skill', 'discover_tools']);
    const result = discoverChatTools(catalog, {}, 'turn');
    expect(result.toolNames).toEqual([]);
    expect('groups' in result ? result.groups : undefined).toContainEqual(expect.objectContaining({ name: 'files', tools: ['upload_local_files', 'upload_local_images'] }));
    expect('otherTools' in result ? result.otherTools : undefined).toContain('custom_future_tool');
  });
  it('keeps Agent schemas hidden even after old discovery results and advertises metadata only', () => {
    const names = ['query_agents', 'inspect_agents', 'run_agent', 'inspect_agent_run', 'cancel_agent_execution', 'create_agent', 'update_agent', 'delete_agent'];
    const all = [CHAT_AGENT_SKILL_TOOL, DISCOVER_CHAT_TOOLS, ...names.map(tool)];
    expect(visibleChatTools(all, new Set(names))).toEqual([CHAT_AGENT_SKILL_TOOL, DISCOVER_CHAT_TOOLS]);
    expect(chatAgentSkillCatalog(all).map((skill) => skill.name)).toEqual(expect.arrayContaining(names));
    expect(chatAgentSkillCatalog(all)).toHaveLength(names.length);
    for (const skill of chatAgentSkillCatalog(all)) expect(Object.keys(skill)).toEqual(['name', 'description']);
    expect(chatAgentSkillsPrompt(all)).not.toMatch(/inputSchema|properties|Exact tool contract/);
    expect(chatAgentSkillsPrompt([])).toBe('');
    const index = discoverChatTools(all, {}, 'turn');
    expect('agentSkills' in index && index.agentSkills).toEqual(chatAgentSkillCatalog(all));
    expect('groups' in index && index.groups?.some((group) => group.name === 'agents')).toBe(false);
    expect(() => discoverChatTools(all, { toolNames: ['run_agent'] }, 'turn')).toThrow('agent_skill');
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
    expect(visibleChatTools(all, new Set(['query_agents']))).not.toContain(definition);
    expect(() => discoverChatTools(all, { toolNames: ['query_agents'] }, 'turn')).toThrow('agent_skill');
  });
  it('keeps operational rules out of the resident prompt and reads captured references on demand', () => {
    const rules = capturedChatRuleContents([
      { path: 'references/chat-rules/agents.md', content: 'Captured Agent rules.' },
      { path: 'scripts/ignored.md', content: 'Not a rule.' },
    ]);
    expect(CHAT_TOOL_DISCOVERY_PROMPT.length).toBeLessThan(700);
    for (const rule of Object.values(CHAT_RULES)) expect(CHAT_TOOL_DISCOVERY_PROMPT).not.toContain(rule.content);
    const result = resolveChatAgentSkill(catalog, { name: 'run_agent' }, rules);
    expect(result.readOnly).toBe(true);
    expect(result.skill.instructions).toContain('Captured Agent rules.');
    expect(result.skill.instructions).toContain(CHAT_RULES.terminal.content);
    expect(JSON.stringify(result)).not.toContain('Not a rule.');
  });
  it('loads groups and exact tools using unchanged schemas, with per-turn durable union', () => {
    const files = discoverChatTools(catalog, { groups: ['files'], toolNames: ['update_chat'] }, 'turn');
    const future = discoverChatTools(catalog, { toolNames: ['custom_future_tool'] }, 'turn');
    const loaded = loadedChatToolNames('turn', [JSON.stringify(files), JSON.stringify(future), 'invalid']);
    const visible = visibleChatTools(catalog, loaded);
    expect(visible.find((entry) => entry.name === 'upload_local_images')?.inputSchema).toBe(catalog.find((entry) => entry.name === 'upload_local_images')?.inputSchema);
    expect(visible.find((entry) => entry.name === 'update_chat')?.inputSchema).toBe(catalog.find((entry) => entry.name === 'update_chat')?.inputSchema);
    expect(visible).toContain(catalog.find((entry) => entry.name === 'custom_future_tool'));
    expect(visible.some((entry) => entry.name === 'wait_chat_conversation')).toBe(false);
    expect(loadedChatToolNames('next-turn', [JSON.stringify(files)]).size).toBe(0);
    expect(visibleChatTools(catalog.slice(0, 3), loaded).map((tool) => tool.name)).toEqual(['agent_skill', 'discover_tools']);
  });
  it.each([{ ruleTopics: ['unknown'] }, { ruleTopics: null }, { ruleTopics: 'agents' }, { ruleTopics: ['agents', 'files', 'chat', 'usage', 'memory'] }, { groups: ['unknown'] }, { groups: 'files' }, { groups: null }, { toolNames: ['unassigned'] }, { toolNames: [1] }, { execute: true }, [], null])('rejects invalid discovery atomically (%j)', (input) => {
    expect(() => discoverChatTools(catalog, input, 'turn')).toThrow();
  });
  it('cannot restore removed tools from old discovery results or prompt snapshots', () => {
    const oldCatalog = [...catalog, tool('web_fetch'), tool('update_plan'), tool('ask_user'), tool('control_agent_instance')];
    const loaded = new Set(['web_fetch', 'update_plan', 'ask_user', 'control_agent_instance']);
    expect(visibleChatTools(oldCatalog, loaded).some((entry) => loaded.has(entry.name))).toBe(false);
    expect(JSON.stringify(discoverChatTools(oldCatalog, {}, 'turn'))).not.toMatch(/web_fetch|update_plan|ask_user|control_agent_instance/);
    for (const name of loaded) expect(() => discoverChatTools(oldCatalog, { toolNames: [name] }, 'turn')).toThrow('unavailable');
    expect(nativeChatInstructions('Ask questions with ask_user; users answer in text.')).not.toContain('ask_user');
    expect(nativeChatInstructions('Use the tools currently supplied. For other abilities call discover_tools with a group or exact toolNames, then use the loaded tool in the next model step.')).toContain('Use agent_skill for Agent operations');
    expect(nativeChatInstructions('Read public page URLs with web_fetch. Other instructions. web_fetch reads public page URLs directly.')).not.toContain('web_fetch');
    const oldControl = 'For a requested pause or resume of one active execution sub-Agent, read the lead history to find its exact child runId and use control_agent_instance with the owning Agent id, executionId and that runId. Do not cancel the lead, dispatch replacement work or affect sibling instances. Controls require a saved engine session and a live owning execution; they do not survive an API restart.';
    expect(nativeChatInstructions(oldControl)).not.toContain('control_agent_instance');
    expect(nativeChatInstructions(oldControl)).toContain('run_agent mode=message');
    expect(CHAT_RULES.agents.content).toContain('cancel_sub_agent');
  });
  it('lists rule topics without rule bodies, and can read every topic without loading tools', () => {
    const index = discoverChatTools(catalog, {}, 'turn');
    expect(index.rules).toEqual([]);
    expect(JSON.stringify(index)).not.toContain(CHAT_DELEGATION_RULE);
    for (const topic of Object.keys(CHAT_RULES)) {
      const result = discoverChatTools(catalog, { ruleTopics: [topic] }, 'turn');
      expect(result.toolNames).toEqual([]);
      expect(result.rules.find((rule) => rule.topic === topic)?.content).toBe(nativeChatInstructions(CHAT_RULES[topic as keyof typeof CHAT_RULES].content));
    }
  });
  it('uses the captured original contract for optional reading and immediate execution', () => {
    const definition = { ...tool('run_agent'), inputSchema: { type: 'object', additionalProperties: false, required: ['agentId', 'mode'], properties: { agentId: { type: 'string' }, mode: { type: 'string', enum: ['new', 'continue', 'message'] } } } };
    const all = [definition];
    const read = resolveChatAgentSkill(all, { name: 'run_agent' }, { agents: 'Captured Agent rules.' });
    expect(read.readOnly).toBe(true);
    expect(read.skill.inputSchema).toBe(definition.inputSchema);
    expect(read.skill.instructions).toContain('Captured Agent rules.');
    const description = chatAgentSkillCatalog(all)[0].description;
    expect(description).toContain('Use mode=new for a new independent deliverable, even if it concerns the same project or topic or references prior results.');
    expect(description).toContain('Use mode=continue with the original executionId only when the user asks to continue, correct, or supplement that task.');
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
  it('advertises metadata only and reads just the requested captured Skill', () => {
    const skills = [
      { id: 'search', name: 'search', instructions: '---\nname: search\ndescription: >-\n  Search the web\n  for current facts.\n---\nCaptured search body.' },
      { id: 'legacy', name: 'legacy', instructions: 'Legacy private body.' },
    ];
    const prompt = chatSkillsPrompt(skills);
    expect(prompt).toContain('Search the web for current facts.');
    expect(prompt).toContain('legacy');
    expect(prompt).not.toContain('Captured search body.');
    expect(prompt).not.toContain('Legacy private body.');
    const index = discoverChatTools(catalog, {}, 'turn', undefined, skills);
    expect(index.skills).toEqual([]);
    expect(JSON.stringify(index)).not.toContain('Captured search body.');
    const result = discoverChatTools(catalog, { skillIds: ['search', 'search'] }, 'turn', undefined, skills);
    expect(result.skills).toEqual([skills[0]]);
    expect(result.toolNames).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('Legacy private body.');
    expect(discoverChatTools(catalog, { skillIds: ['legacy'] }, 'turn', undefined, skills).skills).toEqual([skills[1]]);
    expect(chatSkillsPrompt([])).toBe('');
  });
  it('bounds resident Skill descriptions and discovery schema without truncating discovered content', () => {
    const skills = [{ id: 'long', name: 'long', instructions: `---\nname: long\ndescription: ${'Detailed trigger. '.repeat(100)}\n---\nFull body.` }];
    expect(chatSkillsPrompt(skills).length).toBeLessThan(500);
    const index = discoverChatTools(catalog, {}, 'turn', undefined, skills);
    expect('availableSkills' in index && index.availableSkills?.[0].description.length).toBeGreaterThan(1000);
    expect(discoverChatTools(catalog, { skillIds: ['long'] }, 'turn', undefined, skills).skills[0]).toEqual(skills[0]);
    expect(JSON.stringify(DISCOVER_CHAT_TOOLS).length).toBeLessThan(1600);
  });
  it.each([null, 'search', [1], ['unassigned'], ['a', 'b', 'c', 'd', 'e']])('rejects unavailable or malformed Skill requests (%j)', (skillIds) => {
    expect(() => discoverChatTools(catalog, { skillIds }, 'turn')).toThrow();
  });
  it('keeps the display user id stable across compaction and separates queued turns', () => {
    const execution = { displayMessages: [{ id: 'user1', role: 'user' }], modelMessages: [{ role: 'user', content: 'goal' }] };
    expect(nativeChatTurnKey(execution)).toBe(nativeChatTurnKey({ ...execution, modelMessages: [{ role: 'user', content: 'checkpoint' }] }));
    expect(nativeChatTurnKey({ ...execution, displayMessages: [...execution.displayMessages, { id: 'queued_user2', role: 'user' }] })).toBe('queued_user2');
    expect(nativeChatTurnKey({ ...execution, displayMessages: [] })).toBe(nativeChatTurnKey({ ...execution, displayMessages: [] }));
  });
});
