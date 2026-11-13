import { CHAT_DELEGATION_RULE, CHAT_RULES } from '@worklite/db';
import { describe, expect, it } from 'vitest';
import type { GatewayToolDefinition } from '@worklite/model-gateway';
import { DISCOVER_CHAT_TOOLS, capturedChatRuleContents, directChatRulesPrompt, chatSkillsPrompt, discoverChatTools, loadedChatToolNames, nativeChatTurnKey, nativeChatInstructions, visibleChatTools } from './native-chat-tools';

const tool = (name: string): GatewayToolDefinition => ({ name, description: 'Exact tool contract.', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } });
const catalog = [DISCOVER_CHAT_TOOLS, ...['ask_user', 'query_platform', 'run_agent', 'upload_local_images', 'upload_local_files', 'update_chat', 'wait_chat_conversation', 'custom_future_tool'].map(tool)];

describe('native Chat tool discovery', () => {
  it('keeps memory search and management directly available across turns', () => {
    const names = ['search_memories', 'list_memories', 'save_memory', 'update_memory', 'delete_memory'];
    const visible = visibleChatTools([...catalog, ...names.map(tool)], new Set());
    expect(visible.map((entry) => entry.name)).toEqual(['discover_tools', 'run_agent', ...names]);
    expect(visible.find((entry) => entry.name === 'search_memories')?.description).not.toContain('Before using this tool');
  });
  it('starts with Agent operations and exposes discovery without side effects', () => {
    expect(visibleChatTools(catalog, new Set()).map((entry) => entry.name)).toEqual(['discover_tools', 'run_agent']);
    const result = discoverChatTools(catalog, {}, 'turn');
    expect(result.toolNames).toEqual([]);
    expect('groups' in result ? result.groups : undefined).toContainEqual(expect.objectContaining({ name: 'files', tools: ['upload_local_files', 'upload_local_images'] }));
    expect('otherTools' in result ? result.otherTools : undefined).toContain('custom_future_tool');
  });
  it('keeps all Agent operations directly available across turns with unchanged contracts', () => {
    const direct = ['inspect_agents', 'run_agent', 'inspect_agent_run', 'cancel_agent_execution', 'create_agent', 'update_agent', 'delete_agent', 'refresh_agent_action'];
    const deferred = ['run_host_command', 'query_platform', 'search_local_projects', 'read_history_archive'];
    const all = [DISCOVER_CHAT_TOOLS, ...direct.map(tool), ...deferred.map(tool)];
    const result = discoverChatTools(all, { groups: ['agents'], toolNames: ['query_platform'] }, 'turn');
    for (const turn of ['turn', 'next-turn']) {
      const visible = visibleChatTools(all, loadedChatToolNames(turn, [JSON.stringify(result)]));
      expect(visible.map((entry) => entry.name)).toEqual(['discover_tools', ...direct, ...(turn === 'turn' ? ['query_platform'] : [])]);
      for (const name of direct) expect(visible.find((entry) => entry.name === name)).toBe(all.find((entry) => entry.name === name));
    }
    expect(visibleChatTools([DISCOVER_CHAT_TOOLS], new Set(direct))).toEqual([DISCOVER_CHAT_TOOLS]);
    const index = discoverChatTools(all, {}, 'turn');
    if (!('groups' in index)) throw new Error('Expected tool group catalog');
    expect(index.groups?.find((group) => group.name === 'agents')?.tools).toEqual(direct);
    expect(index.groups?.some((group) => group.name === 'delegation')).toBe(false);
    expect(() => discoverChatTools(all, { groups: ['delegation'] }, 'turn')).toThrow('valid tool groups');
  });
  it('supplies only direct-tool rules once, using captured references and fallback rules', () => {
    const rules = capturedChatRuleContents([
      { path: 'references/chat-rules/agents.md', content: 'Captured Agent rules.' },
      { path: 'references/chat-rules/usage.md', content: 'Captured usage rules.' },
      { path: 'scripts/ignored.md', content: 'Not a rule.' },
    ]);
    const prompt = directChatRulesPrompt([tool('run_agent'), tool('inspect_agents'), tool('inspect_agent_run'), tool('upload_local_images')], rules);
    expect(prompt.match(/Captured Agent rules\./g)).toHaveLength(1);
    expect(prompt).toContain('Captured usage rules.');
    expect(prompt).toContain(CHAT_RULES.terminal.content);
    expect(prompt).not.toContain(CHAT_DELEGATION_RULE);
    expect(prompt).not.toContain(CHAT_RULES.files.content);
    expect(prompt).not.toContain('Not a rule.');
    expect(directChatRulesPrompt([tool('inspect_agents')])).toContain(CHAT_DELEGATION_RULE);
    expect(directChatRulesPrompt([tool('inspect_agents')])).not.toContain(CHAT_RULES.usage.content);
    expect(directChatRulesPrompt([tool('query_platform')])).toBe('');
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
    expect(visibleChatTools(catalog.slice(0, 2), loaded).map((tool) => tool.name)).toEqual(['discover_tools']);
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
  it('loads relevant rules with tools and uses captured references when available', () => {
    const result = discoverChatTools(catalog, { toolNames: ['run_agent'] }, 'turn', { agents: 'Captured Agent rules.' });
    expect(result.rules).toContainEqual({ topic: 'agents', content: 'Captured Agent rules.' });
    expect(result.rules.map((rule) => rule.topic)).toEqual(['agents', 'terminal', 'tooling']);
    const legacy = discoverChatTools(catalog, { ruleTopics: ['agents'] }, 'turn');
    expect(legacy.rules.find((rule) => rule.topic === 'agents')?.content).toContain(CHAT_DELEGATION_RULE);
    expect(visibleChatTools(catalog, new Set(['run_agent'])).find((tool) => tool.name === 'run_agent')?.description).not.toContain('Before using this tool');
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
