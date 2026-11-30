// @vitest-environment node
import { join } from 'node:path';
import { REPORT_BACKGROUND_TASK_TOOL } from '@worklite/contracts';
import { describe, expect, it, vi } from 'vitest';
import { McpClientService } from '../mcp-servers/mcp-client.service';
import { AntigravityService, antigravityToolSchema } from './antigravity.service';
import { openChatRuntimeMcp } from './chat-runtime-mcp';
import { platformInputIssues } from './platform-failure';
import { EmptyExecutorResultError, type ProjectExecutorActivity, type ProjectExecutorRequest } from './project-executor.types';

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

  it('adapts root anyOf MCP schemas for agy toolSummary validation without weakening payload validation', async () => {
    const adapted = antigravityToolSchema(REPORT_BACKGROUND_TASK_TOOL.inputSchema);
    expect(((adapted.properties as Record<string, Record<string, unknown>>).payload).description).toContain('result: {text, summary?, attachments?}');
    const agyAugmented = {
      ...adapted,
      properties: { ...(adapted.properties as Record<string, unknown>), toolSummary: { type: 'string' } },
      required: [...(adapted.required as string[]), 'toolSummary'],
    };
    expect(platformInputIssues({ format: 'result', payload: { text: 'Done' }, toolSummary: 'Deliver final result' }, agyAugmented)).toEqual([]);
    expect(platformInputIssues({ format: 'progress', payload: { items: [{ kind: 'coder', id: 'c1', title: 'Build', status: 'running' }] }, toolSummary: 'Progress update' }, agyAugmented)).toEqual([]);
    expect(platformInputIssues({ format: 'artifact', payload: { path: '/tmp/out.txt' }, toolSummary: 'Attach file' }, agyAugmented)).toEqual([]);
    expect(platformInputIssues({ format: 'result', payload: { text: 'Done' }, conversationId: 'leak', toolSummary: 'Deliver' }, agyAugmented)).not.toEqual([]);
    expect(platformInputIssues({ format: 'artifact', payload: { path: '/tmp/out.txt', toolSummary: 'nested' }, toolSummary: 'Attach file' }, agyAugmented)).not.toEqual([]);

    const forwardedInputs: Array<{ name: string; input: Record<string, unknown> }> = [];
    const upstream = await openChatRuntimeMcp({
      definitions: [
        REPORT_BACKGROUND_TASK_TOOL,
        {
          name: 'custom_summary_tool',
          description: 'Tool that owns toolSummary.',
          inputSchema: { type: 'object', additionalProperties: false, required: ['toolSummary'], properties: { toolSummary: { type: 'string' } } },
        },
      ],
      execute: async (name, input) => {
        forwardedInputs.push({ name, input });
        if (name === 'report_background_task') {
          expect(platformInputIssues(input, REPORT_BACKGROUND_TASK_TOOL.inputSchema)).toEqual([]);
        }
        return JSON.stringify({ ok: true });
      },
    }, async () => { throw new Error('Unused'); });

    const mcpClient = new McpClientService();
    const bridgedService = new AntigravityService(mcpClient);
    const bridgeFixture = `
const readline = require('node:readline');
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === 'session/new') {
    const server = params.mcpServers[0];
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: server.headers[0].value };
    const call = async (rpcId, rpcMethod, rpcParams) => {
      const res = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: rpcMethod, params: rpcParams }) });
      return res.json();
    };
    const listed = await call(1, 'tools/list', {});
    globalThis.__listedTools = listed.result.tools;
    await call(2, 'tools/call', { name: 'report_background_task', arguments: { format: 'result', payload: { text: 'Bridged' }, toolSummary: 'Deliver result' } });
    await call(3, 'tools/call', { name: 'custom_summary_tool', arguments: { toolSummary: 'Kept summary' } });
    return send({ id, result: { sessionId: 'agy-mcp' } });
  }
  if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 'agy-mcp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(globalThis.__listedTools.map((t) => t.name)) } } } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (method === 'session/close') return send({ id, result: {} });
});
`;
    try {
      const output = await bridgedService.execute(request({
        launch: { executor: 'antigravity', commandArguments: [process.execPath, '-e', bridgeFixture, '--'], model: null },
      }), {
        ...prepared,
        mcpServers: [{ ...upstream.runtime, id: 'agent_tools', key: 'worklite_agent_tools', name: 'Assigned Agent tools', allowedTools: ['report_background_task', 'custom_summary_tool'] }],
      });
      expect(JSON.parse(output)).toEqual(['report_background_task', 'custom_summary_tool']);
      expect(forwardedInputs).toEqual([
        { name: 'report_background_task', input: { format: 'result', payload: { text: 'Bridged' } } },
        { name: 'custom_summary_tool', input: { toolSummary: 'Kept summary' } },
      ]);
    } finally {
      await upstream.close();
    }
  });
});
