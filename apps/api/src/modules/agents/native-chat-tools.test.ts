import { describe, expect, it } from 'vitest';
import type { StoredAgentModelMessage } from '@worklite/db';
import type { GatewayToolDefinition } from '@worklite/model-gateway';
import { chatToolHistory, chatToolLoader, chatToolLoadResult, chatWorkspaceSkillTool } from './native-chat-tools';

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

  it('keeps load exchanges in history so their schemas stay visible across steps and turns', () => {
    const load = [
      assistant({ type: 'reasoning', text: 'Select the image tool.' }, call('load', 'load_tool', { name: 'upload_local_images' })),
      results(result('load', 'load_tool')),
    ];
    expect(chatToolHistory([user, ...load])).toEqual({ history: [user, ...load], loaded: new Set(['upload_local_images']) });
    const actual = [assistant(call('send', 'call_tool', { name: 'upload_local_images', arguments: { files: ['/tmp/image.png'] } })), results(result('send', 'upload_local_images'))];
    expect(chatToolHistory([user, ...load, ...actual])).toEqual({ history: [user, ...load, ...actual], loaded: new Set(['upload_local_images']) });
    expect(chatToolHistory([user, ...load, user])).toEqual({ history: [user, ...load, user], loaded: new Set(['upload_local_images']) });
  });

  it('describes a module operation list or a loaded tool schema as the load result', () => {
    const tool = { name: 'query_platform', description: 'Read platform facts. Returns JSON.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } };
    const modules = [{ name: 'workspace', tools: [tool] }];
    expect(chatToolLoadResult('workspace', [tool], modules)).toContain('query_platform: Read platform facts');
    const loaded = chatToolLoadResult('query_platform', [tool], modules)!;
    expect(loaded).toContain('call_tool');
    expect(loaded).toContain('"path"');
    expect(chatToolLoadResult('missing', [tool], modules)).toBeUndefined();
  });

  it('replays a finished task report verbatim and condenses it only when the window trims', () => {
    const name = 'read_background_progress';
    const detail = 'Detailed evidence. '.repeat(120);
    const payload = { conversationId: 'earlier-chat', items: [{ taskId: 'task', status: 'completed', reports: [{ format: 'result', content: detail, summary: 'Build passed.' }] }] };
    const output = { type: 'text' as const, value: 'status=completed\nexitCode=none\n\n' + JSON.stringify(payload) };
    const report = [user, assistant(call('r', 'call_tool', { name, arguments: { taskId: 'task' } })), results({ ...result('r', name), output }), assistant({ type: 'text', text: 'Done' })];
    const simple = (count: number) => Array.from({ length: count }, (_, i) => [{ role: 'user' as const, content: String(i) }, assistant({ type: 'text', text: 'ok' })]).flat();
    expect(chatToolHistory([...report.slice(0, 3)]).history).toEqual(report.slice(0, 3));
    const beforeTrim = [...simple(28), ...report, user];
    expect(chatToolHistory(beforeTrim).history).toEqual(beforeTrim);
    const replay = JSON.stringify(chatToolHistory([...simple(29), ...report, user]).history);
    expect(replay).toContain('Build passed.');
    expect(replay).toContain('earlier-chat');
    expect(replay).not.toContain(detail);
  });

  it('counts only successful loads that remain visible, including parallel ones', () => {
    const load = assistant(call('yes', 'load_tool', { name: 'query_platform' }), call('no', 'load_tool', { name: 'unknown' }));
    const receipts = results(result('yes', 'load_tool'), result('no', 'load_tool', false));
    expect([...chatToolHistory([user, load, receipts]).loaded]).toEqual(['query_platform']);
    const execution = [assistant(call('inspect', 'call_tool', { name: 'query_platform', arguments: { path: '/skills' } })), results(result('inspect', 'query_platform'))];
    expect(chatToolHistory([user, load, receipts, ...execution])).toEqual({ history: [user, load, receipts, ...execution], loaded: new Set(['query_platform']) });
  });
});

describe('recent Chat history', () => {
  const prompt = (content: string): StoredAgentModelMessage => ({ role: 'user', content, displayMessageId: content.slice(0, 12) });
  const reply = (text: string) => assistant({ type: 'text', text });

  it('bounds prior turns and messages independently, trimming to half the budget at once', () => {
    const users = Array.from({ length: 40 }, (_, i) => prompt(String(i)));
    // Turn 31 overflows 30 turns: keep 15, then grow again.
    expect(chatToolHistory([...users, user]).history).toEqual([...users.slice(16), user]);
    const turns = users.map((msg, i) => [msg, assistant(call(String(i), 'inspect_agents', {})), results(result(String(i), 'inspect_agents'))]);
    // 60 messages hold 20 turns; trims at turns 21 and 32 each keep 10.
    expect(chatToolHistory([...turns.flat(), user]).history).toEqual([...turns.slice(22).flat(), user]);
  });

  it('only extends the previous request between trims', () => {
    const history: StoredAgentModelMessage[] = [];
    let previous: StoredAgentModelMessage[] = [];
    let rewrites = 0;
    for (let i = 0; i < 100; i++) {
      history.push(prompt('turn ' + i), assistant(call('c' + i, 'query_agents', {})), results(result('c' + i, 'query_agents')), reply('done ' + i));
      const sent = chatToolHistory([...history, user]).history.slice(0, -1);
      if (JSON.stringify(sent.slice(0, previous.length)) !== JSON.stringify(previous)) rewrites++;
      previous = sent;
    }
    expect(rewrites).toBeLessThanOrEqual(14);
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
    expect(chatToolHistory([...past, user]).history).toEqual([...past, user]);
    // 17 short turns plus the heavy one overflow 60 messages; the trim compacts it.
    const short = Array.from({ length: 17 }, (_, i) => [prompt('short ' + i), reply('ok')]);
    expect(chatToolHistory([...short.flat(), ...past, user]).history)
      .toEqual([...short.slice(-6).flat(), user, steer, ...batches.slice(-7).flat(), reply('finished'), user]);
  });
});
