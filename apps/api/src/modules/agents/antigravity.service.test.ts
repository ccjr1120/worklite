// @vitest-environment node
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AntigravityService } from './antigravity.service';
import { EmptyExecutorResultError, type ProjectExecutorActivity, type ProjectExecutorRequest } from './project-executor.types';
import type { McpClientService } from '../mcp-servers/mcp-client.service';

const fixture = `
const readline = require('node:readline');
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const response = (id, result) => send({ id, result });
const update = (sessionUpdate, data) => send({ method: 'session/update', params: { sessionId: 'agy-session', update: { sessionUpdate, ...data } } });
let promptId;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  switch (method) {
    case 'initialize': return response(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    case 'session/resume': return send({ id, error: { code: -32601, message: 'Unsupported method' } });
    case 'session/load':
      if (params.sessionId !== 'agy-session') return send({ id, error: { code: -32602, message: 'Session not found' } });
      update('agent_message_chunk', { content: { type: 'text', text: 'old message' } });
      return response(id, {});
    case 'session/new': return response(id, { sessionId: 'agy-session' });
    case 'session/close': return response(id, {});
    case 'session/prompt': {
      promptId = id;
      const input = params.prompt[0].text;
      if (input === 'wait') return update('agent_message_chunk', { content: { type: 'text', text: 'partial' } });
      if (input === 'empty') return response(id, { stopReason: 'end_turn' });
      if (input === 'limit') return response(id, { stopReason: 'max_tokens' });
      update('agent_thought_chunk', { content: { type: 'text', text: 'Plan' } });
      update('agent_message_chunk', { content: { type: 'text', text: 'Looking at the file.' } });
      update('tool_call', { toolCallId: 'read-1', title: 'Read file', rawInput: { path: 'README.md' }, status: 'pending' });
      return send({ id: 'permission', method: 'session/request_permission', params: { sessionId: 'agy-session',
        toolCall: { title: 'Read file' }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
    }
    case 'session/cancel':
      return response(promptId, { stopReason: 'cancelled', usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 } });
    default:
      if (id !== 'permission') return;
      const choice = result.outcome.optionId;
      update('tool_call_update', { toolCallId: 'read-1', status: choice === 'allow' ? 'completed' : 'failed', rawOutput: choice });
      for (const text of ['Result: ', choice]) update('agent_message_chunk', { content: { type: 'text', text } });
      return response(promptId, { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2, cachedReadTokens: 7, cachedWriteTokens: 3, totalTokens: 17 } });
  }
});
`;

const service = new AntigravityService({} as McpClientService);
const prepared = { directory: process.cwd(), systemPrompt: 'WorkLite instructions', mcpServers: [] };
function request(overrides: Partial<ProjectExecutorRequest> = {}): ProjectExecutorRequest {
  return {
    owner: 'agent', workspaceId: 'personal', launch: { executor: 'antigravity', commandArguments: [process.execPath, '-e', fixture, '--'], model: null },
    model: null, systemPrompt: prepared.systemPrompt, input: 'read', projectDirectory: prepared.directory,
    skills: [], mcpServers: [], signal: AbortSignal.timeout(5_000), ...overrides,
  };
}

describe('Antigravity ACP runtime', () => {
  it('restores the saved session, skips history replay, and streams tool activity and usage', async () => {
    const activity: ProjectExecutorActivity[] = [];
    const delta = vi.fn();
    const onSession = vi.fn();
    const onApproval = vi.fn(async () => true);
    await expect(service.execute(request({
      runtimeSession: { resumeId: 'agy-session', onSession }, onTextDelta: delta, onApproval,
      approvalPolicy: 'ask', onEvent: (event) => { activity.push(event); },
    }), prepared)).resolves.toBe('Result: allow');
    expect(onSession).toHaveBeenCalledExactlyOnceWith('agy-session');
    expect(onApproval).toHaveBeenCalledExactlyOnceWith('Read file');
    expect(delta.mock.calls).toEqual([['Looking at the file.'], ['Result: '], ['allow']]);
    expect(activity).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: 'antigravity.reasoning', text: 'Plan' }),
      expect.objectContaining({ phase: 'antigravity.tool_started', itemType: 'Read file', status: 'running', input: '{"path":"README.md"}' }),
      expect.objectContaining({ phase: 'antigravity.tool_completed', itemType: 'Read file', status: 'completed', output: 'allow' }),
      expect.objectContaining({ phase: 'antigravity.usage', usage: { inputTokens: 15, outputTokens: 2, cacheReadTokens: 7, cacheCreationTokens: 3, totalTokens: 17 } }),
    ]));
  });

  it('sends cancellation to the running CLI and retains returned usage', async () => {
    const controller = new AbortController();
    const reason = new Error('User cancelled');
    const activity = vi.fn();
    await expect(service.execute(request({
      input: 'wait', signal: controller.signal, onEvent: activity, onTextDelta: () => controller.abort(reason),
    }), prepared)).rejects.toBe(reason);
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ phase: 'antigravity.usage' }));
  });

  it('requires an approval callback for ask mode, and refuses to replace a missing session', async () => {
    await expect(service.execute(request({ approvalPolicy: 'ask' }), prepared)).resolves.toBe('Result: deny');
    const onSession = vi.fn();
    await expect(service.execute(request({ runtimeSession: { resumeId: 'missing', onSession } }), prepared)).rejects.toThrow('Session not found');
    expect(onSession).not.toHaveBeenCalled();
  });

  it('distinguishes a delivered result from an empty turn or an incomplete generation', async () => {
    await expect(service.execute(request({ input: 'empty' }), prepared)).rejects.toBeInstanceOf(EmptyExecutorResultError);
    await expect(service.execute(request({ input: 'empty', hasDeliveredResult: () => true }), prepared)).resolves.toBe('');
    await expect(service.execute(request({ input: 'limit', hasDeliveredResult: () => true }), prepared)).rejects.toThrow('max_tokens');
  });

  it('reports a missing executable and rejects Gateway model IDs', async () => {
    await expect(service.execute(request({
      launch: { executor: 'antigravity', commandArguments: [join(process.cwd(), 'missing-agy')], model: null },
    }), prepared)).rejects.toThrow('Antigravity CLI (agy) was not found');
    expect(() => service.captureLaunch('gateway/model')).toThrow('local agy model ID');
  });
});
