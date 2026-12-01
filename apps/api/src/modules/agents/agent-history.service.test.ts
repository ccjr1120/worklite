import { PENDING_TOOL_RESULT } from '@worklite/model-gateway';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentCapabilityResults, agentExecutions, agentRuntimeEvents, agentRuntimeRuns, agentRuntimeSessions, agents, agentToolCalls, artifacts, auditLogs, createDb, initializeDatabase, type Database } from '@worklite/db';
import type { AgentRunView } from '@worklite/contracts';
import type { Request } from 'express';
import type { WorkspaceService } from '../teams/teams.service';
import { AgentHistoryService } from './agent-history.service';
import type { GatewayService } from '../model-providers/gateway.service';

let db: Database;
let service: AgentHistoryService;
const request = {} as Request;
const workspaceId = 'workspace_personal';
function record(id: string, agentId: string, parentRunId: string | null = null, executionId = 'execution') {
  const run: AgentRunView = { id, executionId, agentId, agentName: agentId, parentRunId, task: `Task ${id}`, status: 'completed', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, output: `Output ${id}`, error: null, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString() };
  db.insert(auditLogs).values({ id, workspaceId, action: 'agent.invocation', resource: executionId, metadata: { ...run } }).run();
}
beforeEach(async () => {
  db = createDb(':memory:'); await initializeDatabase(db);
  for (const id of ['lead', 'child', 'sibling']) db.insert(agents).values({ id, workspaceId, name: id, kind: 'custom', responsibility: '', systemPrompt: '', model: '' }).run();
  db.insert(agentExecutions).values({ id: 'execution', workspaceId, agentId: 'lead', status: 'completed', displayMessages: [{ id: 'message', role: 'user', content: 'Original task', createdAt: new Date().toISOString() }] }).run();
  service = new AgentHistoryService(db, { getWorkspace: async () => ({ id: workspaceId }) } as unknown as WorkspaceService);
});
afterEach(() => db.$client.close());

describe('Agent history', () => {
  it('orders native messages, reasoning and tools while excluding user messages', async () => {
    db.update(agentExecutions).set({ displayMessages: [
      { id: 'question', role: 'user', content: 'User instruction', createdAt: '2026-11-01T00:00:00Z' },
      { id: 'step', role: 'assistant', content: 'Inspecting the component', reasoning: 'Check the data source', createdAt: '2026-11-01T00:00:01Z' },
      { id: 'result', role: 'assistant', content: 'Verified', createdAt: '2026-11-01T00:00:03Z' },
    ] }).where(eq(agentExecutions.id, 'execution')).run();
    db.insert(agentToolCalls).values({ id: 'test', executionId: 'execution', workspaceId, agentId: 'lead', toolCallId: 'test', toolName: 'builtin', mcpToolName: 'bash', workingDirectory: '', input: { command: 'pnpm test' }, output: 'Tests passed', status: 'completed', createdAt: new Date('2026-11-01T00:00:02Z') }).run();
    const { run } = await service.detail(request, 'lead', 'execution');
    expect(run.activities).toEqual([
      expect.objectContaining({ kind: 'reasoning', text: 'Check the data source' }),
      expect.objectContaining({ kind: 'message', text: 'Inspecting the component' }),
      expect.objectContaining({ kind: 'tool', toolName: 'bash', input: JSON.stringify({ command: 'pnpm test' }, null, 2), output: 'Tests passed' }),
      expect.objectContaining({ kind: 'message', text: 'Verified' }),
    ]);
    expect(JSON.stringify(run.activities)).not.toContain('User instruction');
  });

  it('shows a pending recovery checkpoint as running, then uses the actual tool outcome', async () => {
    record('root', 'lead');
    const root = db.select().from(auditLogs).where(eq(auditLogs.id, 'root')).get()!;
    db.update(auditLogs).set({ metadata: { ...root.metadata, status: 'running' } }).where(eq(auditLogs.id, 'root')).run();
    db.insert(auditLogs).values({ id: 'root:state', workspaceId, resource: 'execution', action: 'agent.invocation_state', metadata: { messages: [
      { role: 'assistant', content: [{ type: 'tool-call', toolName: 'run_sub_agent', toolCallId: 'model-call', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'model-call', output: { type: 'error-text', value: PENDING_TOOL_RESULT } }] },
    ] } }).run();
    const activity = async () => (await service.detail(request, 'lead', 'root')).run.activities?.[0];
    expect(await activity()).toMatchObject({ toolName: 'run_sub_agent', status: 'running' });
    db.insert(agentToolCalls).values({ id: 'call', workspaceId, executionId: 'execution', agentId: 'lead', toolCallId: 'model-call',
      mcpToolName: 'run_sub_agent', toolName: 'builtin', workingDirectory: '', input: { __agentRunId: 'root' }, status: 'completed' }).run();
    expect(await activity()).toMatchObject({ status: 'completed' });
    db.update(agentToolCalls).set({ status: 'failed' }).where(eq(agentToolCalls.id, 'call')).run();
    expect(await activity()).toMatchObject({ status: 'failed' });
  });

  it('reads every saved native invocation step from its own checkpoint', async () => {
    record('root', 'lead'); record('selected', 'child', 'root');
    db.insert(auditLogs).values({ id: 'selected:state', workspaceId, resource: 'execution', action: 'agent.invocation_state', metadata: { messages: [
      { role: 'user', content: 'private user context' },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'Check the data source' }, { type: 'text', text: 'Reading the component' }, { type: 'tool-call', toolCallId: 'read', toolName: 'read_file', input: { path: 'component.tsx' } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'read', output: { type: 'text', value: 'Source code' } }] },
      { role: 'assistant', content: [{ type: 'text', text: 'The component is verified' }] },
    ] } }).run();
    const { run } = await service.detail(request, 'child', 'selected');
    expect(run.activities).toEqual([
      expect.objectContaining({ kind: 'reasoning', text: 'Check the data source' }),
      expect.objectContaining({ kind: 'message', text: 'Reading the component' }),
      expect.objectContaining({ kind: 'tool', toolName: 'read_file', input: JSON.stringify({ path: 'component.tsx' }, null, 2), status: 'completed', output: 'Source code' }),
      expect.objectContaining({ kind: 'message', text: 'The component is verified' }),
    ]);
    expect(JSON.stringify(run.activities)).not.toContain('private user context');
  });

  it('keeps native child tool evidence scoped to the selected invocation', async () => {
    record('root', 'lead'); record('selected', 'child', 'root'); record('sibling-run', 'sibling', 'root');
    for (const id of ['selected', 'sibling-run']) db.insert(agentToolCalls).values({ id, executionId: 'execution', workspaceId, agentId: 'lead', toolCallId: id, toolName: 'builtin', mcpToolName: 'read', workingDirectory: '', input: { __agentRunId: id, path: id }, output: `${id} output`, status: 'completed' }).run();
    const { run } = await service.detail(request, 'child', 'selected');
    expect(run.activities).toHaveLength(1);
    expect(run.activities?.[0]).toMatchObject({ kind: 'tool', output: 'selected output' });
    expect(JSON.stringify(run.activities)).not.toContain('sibling-run');
    expect(JSON.stringify(run.activities)).not.toContain('__agentRunId');
  });

  it.each(['codex', 'claude'] as const)('shows %s lead messages and active tools across resumed turns without leaking other executions', async (runtime) => {
    const launch = runtime === 'claude' ? { executor: 'claude' as const, commandArguments: [], baseUrl: 'http://127.0.0.1:23392', model: null } : { executor: 'codex' as const, commandArguments: [], model: null };
    db.insert(agentRuntimeSessions).values({ id: 'execution', workspaceId, runtime, launch, resourceDirectory: '/tmp/session' }).run();
    const createdAt = new Date('2026-11-09T00:00:00Z');
    db.insert(agentRuntimeRuns).values([{ id: 'previous', sessionId: 'execution', status: 'failed', createdAt }, { id: 'current', sessionId: 'execution', status: 'running', createdAt }]).run();
    const toolStart = runtime === 'codex' ? 'codex.item_started' : 'claude.tool_started';
    const toolEnd = runtime === 'codex' ? 'codex.item_completed' : 'claude.tool_completed';
    const toolType = runtime === 'codex' ? 'commandExecution' : 'Bash';
    db.insert(agentRuntimeEvents).values([
      { id: 'interrupted-tool', runId: 'previous', sequence: 1, data: { kind: 'activity', phase: toolStart, itemId: 'reused-id', itemType: toolType, summary: 'old command' } },
      { id: 'commentary', runId: 'current', sequence: 1, data: { kind: 'activity', phase: runtime === 'codex' ? 'codex.item_completed' : 'claude.agent_message', itemId: 'message', itemType: runtime === 'codex' ? 'agentMessage' : 'agent_message', text: '我正在检查测试结果' } },
      { id: 'finished-start', runId: 'current', sequence: 2, data: { kind: 'activity', phase: toolStart, itemId: 'finished-tool', itemType: toolType, summary: 'pnpm build' } },
      { id: 'finished-end', runId: 'current', sequence: 3, data: { kind: 'activity', phase: toolEnd, itemId: 'finished-tool', itemType: toolType, status: 'failed' } },
      { id: 'current-tool', runId: 'current', sequence: 4, data: { kind: 'activity', phase: toolStart, itemId: 'reused-id', itemType: toolType, summary: 'pnpm test' } },
      { id: 'reasoning', runId: 'current', sequence: 5, data: { kind: 'activity', phase: 'codex.item_completed', itemType: 'reasoning', itemId: 'private', text: '检查测试覆盖范围' } },
    ]).run();
    db.insert(agentExecutions).values({ id: 'other-execution', workspaceId, agentId: 'sibling' }).run();
    db.insert(agentRuntimeSessions).values({ id: 'other-execution', workspaceId, runtime, launch, resourceDirectory: '/tmp/other' }).run();
    db.insert(agentRuntimeRuns).values({ id: 'other-turn', sessionId: 'other-execution', status: 'running' }).run();
    db.insert(agentRuntimeEvents).values({ id: 'other-message', runId: 'other-turn', sequence: 1, data: { kind: 'activity', phase: 'claude.agent_message', text: 'other execution reply' } }).run();
    db.update(agentExecutions).set({ status: 'running' }).where(eq(agentExecutions.id, 'execution')).run();
    const detail = await service.detail(request, 'lead', 'execution');
    expect(detail.run.runtime).toBe(runtime);
    expect(detail.run.currentActivity).toEqual({ phase: 'tool', toolName: 'pnpm test' });
    expect(detail.run.activities).toEqual([
      expect.objectContaining({ kind: 'tool', summary: 'old command', status: 'interrupted' }),
      expect.objectContaining({ kind: 'message', text: '我正在检查测试结果' }),
      expect.objectContaining({ kind: 'tool', summary: 'pnpm build', status: 'failed' }),
      expect.objectContaining({ kind: 'tool', summary: 'pnpm test', status: 'running' }),
      expect.objectContaining({ kind: 'reasoning', text: '检查测试覆盖范围' }),
    ]);
    expect(new Set(detail.run.activities!.map((activity) => activity.id)).size).toBe(5);
    expect(detail.invocations[0]).toEqual(detail.run);
    expect(JSON.stringify(detail)).toContain('检查测试覆盖范围');
    expect(JSON.stringify(detail)).not.toContain('other execution reply');
    expect((await service.list(request, 'lead')).items[0].activities).toBeUndefined();
    db.update(agentExecutions).set({ status: 'cancelled' }).where(eq(agentExecutions.id, 'execution')).run();
    const cancelled = await service.detail(request, 'lead', 'execution');
    expect(cancelled.run.currentActivity).toBeNull();
    expect(cancelled.run.activities?.find((activity) => activity.kind === 'tool' && activity.summary === 'pnpm test')).toMatchObject({ status: 'interrupted' });
  });

  it('keeps saved replies available after runtime events expire', async () => {
    db.insert(agentRuntimeSessions).values({ id: 'execution', workspaceId, runtime: 'claude', launch: { executor: 'claude', commandArguments: [], baseUrl: 'http://127.0.0.1:23392', model: null }, resourceDirectory: '/tmp/session' }).run();
    db.update(agentExecutions).set({ displayMessages: [{ id: 'reply', role: 'assistant', content: '最终回复', createdAt: new Date().toISOString() }] }).where(eq(agentExecutions.id, 'execution')).run();
    expect((await service.detail(request, 'lead', 'execution')).run).toMatchObject({ output: '最终回复', activities: [], currentActivity: null });
  });

  it('shows the latest Codex thread snapshot across resumed turns without Gateway traffic or double counting', async () => {
    db.insert(agentRuntimeSessions).values({ id: 'execution', workspaceId, runtime: 'codex', launch: { executor: 'codex', commandArguments: ['codex'], model: null }, resourceDirectory: '/tmp/session' }).run();
    const createdAt = new Date('2026-11-05T00:00:00Z');
    // Same timestamp and fewer events in the second turn reproduce the ordering boundary.
    for (const id of ['first-turn', 'second-turn', 'failed-without-usage']) db.insert(agentRuntimeRuns).values({ id, sessionId: 'execution', status: id.startsWith('failed') ? 'failed' : 'completed', createdAt }).run();
    const usage = (inputTokens: number, outputTokens: number, cacheReadTokens: number) => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, cacheReadTokens, cacheCreationTokens: null });
    for (const [id, runId, sequence, value] of [
      ['first-usage', 'first-turn', 8, usage(100, 20, 80)],
      ['second-usage', 'second-turn', 1, usage(150, 30, 120)],
      ['duplicate', 'second-turn', 2, usage(150, 30, 120)],
    ] as const) db.insert(agentRuntimeEvents).values({ id, runId, sequence, data: { kind: 'activity', phase: 'codex.usage', usage: value } }).run();
    db.update(agentExecutions).set({ status: 'failed' }).where(eq(agentExecutions.id, 'execution')).run();
    const detail = await service.detail(request, 'lead', 'execution');
    expect(detail.run.usage).toEqual(usage(150, 30, 120));
    expect(detail.gatewayUsage?.status).toBe('unavailable');
    expect((await service.usage(workspaceId, 'execution')).invocations[0].usage?.totalTokens).toBe(180);
    expect((await service.list(request, 'lead')).items[0].usage?.totalTokens).toBe(180);
  });

  it('resolves an execution id to its recorded invocation tree and excludes sibling Gateway usage from a child', async () => {
    record('root', 'lead'); record('child-run', 'child', 'root'); record('sibling-run', 'sibling', 'root');
    const group = (agentRunId: string, totalTokens: number) => ({ key: agentRunId, agentRunId, agentExecutionId: 'execution', executor: agentRunId === 'root' ? null : 'codex', surface: 'agent', requests: 1, successful: 1, failed: 0, averageLatencyMs: 10, promptTokens: totalTokens, completionTokens: 0, cacheReadTokens: null, cacheCreationTokens: null, totalTokens, usageRequests: 1 });
    const stats = vi.fn(async () => ({ attribution: { groups: [group('root', 100), group('child-run', 200), group('sibling-run', 300)] } }));
    service = new AgentHistoryService(db, { getWorkspace: async () => ({ id: workspaceId }) } as unknown as WorkspaceService, { stats } as unknown as GatewayService);
    const root = await service.detail(request, 'lead', 'execution');
    expect(root.run.id).toBe('root');
    expect(root.invocations).toHaveLength(3);
    expect(root.gatewayUsage?.summary?.totalTokens).toBe(600);
    expect(stats).toHaveBeenCalledWith(expect.objectContaining({ agentExecutionId: 'execution', groupBy: 'agent_run' }), { startGateway: false, timeoutMs: 3000 });
    const child = await service.detail(request, 'child', 'child-run');
    expect(child.gatewayUsage?.groups.map((item) => item.agentRunId)).toEqual(['child-run']);
    expect(child.gatewayUsage?.summary).toMatchObject({ totalTokens: 200, cacheReadTokens: null, cacheCreationTokens: null });
    expect(child.run.usage?.totalTokens).toBe(120);
  });

  it('keeps historical empty Gateway usage unknown and saved runtime usage readable during an outage', async () => {
    record('root', 'lead');
    const stats = vi.fn().mockResolvedValueOnce({ attribution: { groups: [] } }).mockRejectedValueOnce(new Error('unavailable'));
    service = new AgentHistoryService(db, { getWorkspace: async () => ({ id: workspaceId }) } as unknown as WorkspaceService, { stats } as unknown as GatewayService);
    expect((await service.detail(request, 'lead', 'root')).gatewayUsage).toEqual({ status: 'available', summary: null, groups: [] });
    const detail = await service.detail(request, 'lead', 'root');
    expect(detail.gatewayUsage).toEqual({ status: 'unavailable', summary: null, groups: [] });
    expect(detail.run.usage?.totalTokens).toBe(120);
  });

  it('resolves usage using only a run id, including a private child, without returning task output', async () => {
    record('root', 'lead'); record('child-run', 'child', 'root'); record('sibling-run', 'sibling', 'root');
    expect((await service.usage(workspaceId, 'execution')).invocations).toHaveLength(3);
    const child = await service.usage(workspaceId, 'child-run');
    expect(child.invocations.map((run) => run.id)).toEqual(['child-run']);
    expect(child.run.usage?.totalTokens).toBe(120);
    expect(child.run).not.toHaveProperty('output');
    await expect(service.usage(workspaceId, 'missing')).rejects.toThrow('Agent run not found');
    const otherWorkspace = new AgentHistoryService(db, { getWorkspace: async () => ({ id: 'other' }) } as unknown as WorkspaceService);
    await expect(otherWorkspace.usage('other', 'root')).rejects.toThrow('Agent run not found');
  });

  it('does not duplicate a background launch as a legacy Chat invocation', async () => {
    db.insert(agentExecutions).values({ id: 'chat', workspaceId, agentId: 'agt_system_helper_chat', status: 'completed' }).run();
    db.insert(agentToolCalls).values({ id: 'launch', executionId: 'chat', workspaceId, agentId: 'agt_system_helper_chat', toolCallId: 'launch', toolName: 'builtin', mcpToolName: 'run_bg_task', workingDirectory: '', input: { agentId: 'lead' }, dispatchReceipt: { agentId: 'lead', agentName: 'Lead', executionId: 'execution', runId: 'execution', backgroundTaskId: 'execution', background: true, status: 'running' }, status: 'completed' }).run();
    record('background-root', 'lead');
    expect((await service.list(request, 'lead')).items.map((item) => item.id)).toEqual(['background-root']);
  });

  it('lists recorded calls without duplicating their owning execution and includes older direct runs', async () => {
    record('root', 'lead');
    record('child-call', 'child', 'root');
    expect((await service.list(request, 'lead')).items.map((run) => run.id)).toEqual(['root']);
    expect((await service.list(request, 'child')).items[0]).toMatchObject({ id: 'child-call', output: '', usage: { totalTokens: 120 } });
    db.insert(agentExecutions).values({ id: 'older', workspaceId, agentId: 'lead', status: 'completed' }).run();
    expect((await service.detail(request, 'lead', 'older')).run.usage).toBeNull();
    expect((await service.list(request, 'lead')).items).toHaveLength(2);
  });

  it('retains repeated child calls and scopes child detail and artifacts to its own subtree', async () => {
    record('root', 'lead'); record('child-1', 'child', 'root'); record('child-2', 'child', 'root'); record('sibling', 'sibling', 'root');
    for (const id of ['child-1', 'sibling']) {
      db.insert(artifacts).values({ id: `artifact-${id}`, workspaceId, name: id, format: 'text', content: id }).run();
      db.insert(agentCapabilityResults).values({ id: `result-${id}`, executionId: 'execution', value: { output: { type: 'artifact', artifactId: `artifact-${id}` } } }).run();
      db.insert(agentToolCalls).values({ id: `call-${id}`, executionId: 'execution', workspaceId, agentId: 'lead', toolCallId: id, toolName: 'builtin', workingDirectory: '', input: { __agentRunId: id }, output: JSON.stringify({ resultRef: `result-${id}` }) }).run();
    }
    expect((await service.detail(request, 'lead', 'root')).invocations).toHaveLength(4);
    const child = await service.detail(request, 'child', 'child-1');
    expect(child.invocations.map((run) => run.id)).toEqual(['child-1']);
    expect(child.artifacts).toEqual([{ id: 'artifact-child-1', name: 'child-1' }]);
    await expect(service.detail(request, 'child', 'root')).rejects.toThrow('Agent run not found');
  });

  it('reports an active tool for older direct executions and clears activity after cancellation', async () => {
    db.update(agentExecutions).set({ status: 'running' }).where(eq(agentExecutions.id, 'execution')).run();
    db.insert(agentToolCalls).values({ id: 'active-tool', executionId: 'execution', workspaceId, agentId: 'lead', toolCallId: 'active-tool', toolName: 'builtin', mcpToolName: 'bash', workingDirectory: '', status: 'running' }).run();
    expect((await service.detail(request, 'lead', 'execution')).run.currentActivity).toEqual({ phase: 'tool', toolName: 'bash' });
    db.update(agentExecutions).set({ status: 'cancelled' }).where(eq(agentExecutions.id, 'execution')).run();
    const detail = await service.detail(request, 'lead', 'execution');
    expect(detail.run.status).toBe('cancelled');
    expect(detail.run.currentActivity).toBeFalsy();
  });

  it('paginates the run directory', async () => {
    db.insert(agentExecutions).values({ id: 'new-execution', workspaceId, agentId: 'lead', status: 'completed' }).run();
    for (let i = 0; i < 22; i++) record(`run-${i}`, 'child', null, 'new-execution');
    const first = await service.list(request, 'child');
    const next = await service.list(request, 'child', 20);
    expect(first.items).toHaveLength(20); expect(first.hasMore).toBe(true);
    expect(next.items).toHaveLength(2); expect(next.hasMore).toBe(false);
    expect(new Set([...first.items, ...next.items].map((run) => run.id)).size).toBe(22);
  });
});
