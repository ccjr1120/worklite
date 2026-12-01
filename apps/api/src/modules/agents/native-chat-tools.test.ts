import { describe, expect, it } from 'vitest';
import type { StoredAgentModelMessage } from '@worklite/db';
import type { GatewayToolDefinition } from '@worklite/model-gateway';
import { chatToolHistory, chatToolLoader, chatWorkspaceSkillTool } from './native-chat-tools';

const user: StoredAgentModelMessage = { role: 'user', content: 'Send the image.' };
const call = (toolCallId: string, toolName: string, input: unknown) => ({ type: 'tool-call' as const, toolCallId, toolName, input });
const assistant = (...content: Extract<StoredAgentModelMessage, { role: 'assistant' }>['content']): StoredAgentModelMessage => ({ role: 'assistant', content });
const result = (toolCallId: string, toolName: string, success = true) => ({
  type: 'tool-result' as const, toolCallId, toolName, output: { type: success ? 'text' as const : 'error-text' as const, value: 'Tool result.' },
});
const results = (...content: Extract<StoredAgentModelMessage, { role: 'tool' }>['content']): StoredAgentModelMessage => ({ role: 'tool', content });
const choices = (tool: GatewayToolDefinition, key: string) => (tool.inputSchema.properties as Record<string, { description?: string }>)[key].description;

describe('Chat tool schema selection', () => {
  it('advertises tool and workspace Skill names and descriptions without parameters or instructions', () => {
    const tool = { name: 'upload_local_images', description: 'Register an image. Returns a reference.', inputSchema: { properties: { secretParameterName: { type: 'string' } } } };
    const skills = [{ id: 'skill-id', name: 'search', instructions: '---\nname: search\ndescription: Search the web.\n---\nPrivate body.' }];
    const summary = choices(chatToolLoader([tool], skills), 'name');
    expect(summary).toContain('upload_local_images: Register an image');
    expect(summary).toContain('Search the web.');
    expect(summary).not.toMatch(/Returns a reference|secretParameterName|Private body|skill-id/);
    expect(choices(chatWorkspaceSkillTool(skills), 'skillId')).toContain('skill-id');
  });

  it('keeps a loaded schema across steps and turns while omitting its older exchange', () => {
    const load = [
      assistant({ type: 'reasoning', text: 'Select the image tool.' }, call('load', 'load_tool', { name: 'upload_local_images' })),
      results(result('load', 'load_tool')),
    ];
    expect(chatToolHistory([user, ...load])).toEqual({ history: [user, ...load], loaded: new Set(['upload_local_images']) });
    const actual = [assistant(call('send', 'upload_local_images', { files: ['/tmp/image.png'] })), results(result('send', 'upload_local_images'))];
    expect(chatToolHistory([user, ...load, ...actual])).toEqual({ history: [user, ...actual], loaded: new Set(['upload_local_images']) });
    expect(chatToolHistory([user, ...load, user])).toEqual({ history: [user, user], loaded: new Set(['upload_local_images']) });
  });

  it('retains the full task report through the active turn and condenses its replay after an answer', () => {
    const name = 'read_background_progress';
    const detail = 'Detailed evidence. '.repeat(120);
    const payload = { conversationId: 'earlier-chat', items: [{ taskId: 'task', status: 'completed', reports: [{ format: 'result', content: detail, summary: 'Build passed.' }] }] };
    const output = { type: 'text' as const, value: 'status=completed\nexitCode=none\n\n' + JSON.stringify(payload) };
    const report = results({ ...result('r', name), output });
    const active = [user, assistant(call('r', name, { taskId: 'task' })), report];
    expect(chatToolHistory(active).history).toEqual(active);
    const settled = [...active, assistant({ type: 'text', text: 'Done' }), user];
    const replay = JSON.stringify(chatToolHistory(settled).history);
    expect(replay).toContain('Build passed.');
    expect(replay).toContain('earlier-chat');
    expect(replay).toContain('task');
    expect(replay).not.toContain(detail);
    expect(JSON.stringify(settled)).toContain(detail);
  });

  it('handles parallel loads and leaves actual calls and their result pairs intact', () => {
    const load = assistant(call('yes', 'load_tool', { name: 'query_platform' }), call('no', 'load_tool', { name: 'unknown' }));
    const receipts = results(result('yes', 'load_tool'), result('no', 'load_tool', false));
    expect([...chatToolHistory([user, load, receipts]).loaded]).toEqual(['query_platform']);
    const execution = [assistant(call('inspect', 'query_platform', { path: '/skills' }), call('read', 'read_background_progress', {})), results(result('inspect', 'query_platform'), result('read', 'read_background_progress'))];
    expect(chatToolHistory([user, load, receipts, ...execution])).toEqual({
      history: [user, ...execution],
      loaded: new Set(['query_platform']),
    });
  });

  it('keeps the latest module lookup when a batch also returns a real tool result', () => {
    const old = [assistant(call('previous', 'load_tool', { name: 'read_background_progress' })), results(result('previous', 'load_tool'))];
    const mixedCall = assistant(call('progress', 'read_background_progress', {}), call('module', 'load_tool', { name: 'workspace' }));
    const mixedResults = results(result('progress', 'read_background_progress'), result('module', 'load_tool'));
    expect(chatToolHistory([user, ...old, mixedCall, mixedResults])).toEqual({
      history: [user, mixedCall, mixedResults],
      loaded: new Set(['read_background_progress', 'workspace']),
    });
  });
});

describe('recent Chat history', () => {
  const prompt = (content: string): StoredAgentModelMessage => ({ role: 'user', content, displayMessageId: content.slice(0, 12) });
  const reply = (text: string) => assistant({ type: 'text', text });

  it('bounds prior turns and messages independently and keeps the most recent complete batches', () => {
    const users = Array.from({ length: 40 }, (_, i) => prompt(String(i)));
    expect(chatToolHistory([...users, user]).history).toEqual([...users.slice(-30), user]);
    const turns = users.map((msg, i) => [msg, assistant(call(String(i), 'inspect_agents', {})), results(result(String(i), 'inspect_agents'))]);
    expect(chatToolHistory([...turns.flat(), user]).history).toEqual([...turns.slice(-20).flat(), user]);
  });

  it('counts serialized UTF-8 bytes and keeps the active turn with its steering and evidence intact', () => {
    const turns = Array.from({ length: 16 }, (_, i) => [prompt(String(i) + '界'.repeat(8000)), reply('ok')]);
    const current = prompt('active');
    const active = [current, assistant(call('q', 'read_skill', {})), results({ ...result('q', 'read_skill'), output: { type: 'text' as const, value: '界'.repeat(100_000) } }),
      { role: 'user' as const, content: 'one more detail', displayMessageId: 'steer', steering: true as const }];
    expect(chatToolHistory([...turns.flat(), ...active], 'active').history).toEqual([...turns.slice(-10).flat(), ...active]);
  });

  it('compacts a tool-heavy historic turn in pairs and preserves steering in that turn', () => {
    const batches = Array.from({ length: 12 }, (_, i) => [
      assistant(call('a' + i, 'query_agents', {}), call('b' + i, 'query_agents', {})),
      results(result('a' + i, 'query_agents'), result('b' + i, 'query_agents')),
    ]);
    const steer = { role: 'user' as const, content: 'keep this instruction', steering: true as const };
    const past = [user, ...batches.slice(0, 4).flat(), steer, ...batches.slice(4).flat(), reply('finished')];
    expect(chatToolHistory([...past, user]).history).toEqual([user, steer, ...batches.slice(-7).flat(), reply('finished'), user]);
  });
});
