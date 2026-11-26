import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { CHAT_AGENT_ID } from '@worklite/contracts';
import { agentExecutions, agentToolCalls, agentRuntimeSessions, agentRuntimeRuns, agentRuntimeEvents, agents, auditLogs, chatConversationSessions, chatProjectTasks, chatProjectTaskSubscriptions, createDb, initializeDatabase, workspaces, type Database, agentExecutionColumns } from '@worklite/db';
import { listChatCoders, transferChatCoder } from './chat-coders';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { listChatBackgroundTasks } from './chat-background-tasks';
import { activeChatBackgroundExecutionIds } from './chat-conversation-status';

let db: Database;
const workspaceId = 'workspace_personal';
const transfer = (id = 'coder', target = 'target', expected: string | null = 'source', kind: 'execution' | 'project_task' = 'execution') => transferChatCoder(db, workspaceId, id, { kind, conversationId: target, expectedConversationId: expected });
const read = (id: string) => db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, id)).get()!;

beforeEach(async () => {
  db = createDb(':memory:'); await initializeDatabase(db);
  db.insert(agents).values({ id: 'developer', workspaceId, name: 'Coder', responsibility: '', systemPrompt: '', model: 'model' }).run();
  for (const id of ['source', 'target']) {
    db.insert(chatConversationSessions).values({ id, workspaceId, instanceId: 'cli' }).run();
    db.insert(agentExecutions).values({ id, workspaceId, agentId: CHAT_AGENT_ID, conversationId: id, status: 'completed', displayMessages: [{ id: `${id}-user`, role: 'user', content: `${id} chat`, createdAt: new Date().toISOString() }] }).run();
  }
  db.insert(agentExecutions).values({ id: 'coder', workspaceId, agentId: 'developer', conversationId: 'source', status: 'running', displayMessages: [{ id: 'task', role: 'user', content: 'Fix the bug', createdAt: new Date().toISOString() }] }).run();
  db.insert(auditLogs).values({ id: 'binding', workspaceId, action: 'chat_agent.dispatched', resource: 'coder', metadata: { conversationId: 'source', invocationId: 'run' } }).run();
});
afterEach(() => db.$client.close());

describe('workspace coders and transfer', () => {
  it('lists global executions with authoritative owner/state and excludes Chat and foreign workspaces', () => {
    db.insert(workspaces).values({ id: 'foreign', slug: 'foreign', name: 'Foreign' }).run();
    db.insert(agentExecutions).values({ id: 'foreign', workspaceId: 'foreign', agentId: 'developer', status: 'running' }).run();
    const createdAt = new Date('2026-11-26T00:00:00Z'), updatedAt = new Date('2026-11-26T00:01:00Z');
    db.update(agentExecutions).set({ createdAt, updatedAt }).where(eq(agentExecutions.id, 'coder')).run();
    expect(listChatCoders(db, workspaceId)).toMatchObject([{ id: 'coder', conversationId: 'source', conversationTitle: 'source chat', status: 'running', task: 'Fix the bug',
      createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() }]);
    transfer();
    expect(listChatCoders(db, workspaceId)).toMatchObject([{ id: 'coder', conversationId: 'target', conversationTitle: 'target chat', status: 'running', createdAt: createdAt.toISOString() }]);
  });

  it('keeps history and running execution, reroutes messages/progress/results and conversation activity', async () => {
    const channel = new ChatMessageChannelService(db);
    const source = { workspaceId, executionId: 'coder' };
    await channel.send(source, { format: 'progress', payload: { items: [{ id: 'before', kind: 'coder', title: 'Before', status: 'running' }] } });
    const original = read('source').displayMessages;
    const execution = read('coder');
    expect(transfer()).toMatchObject({ previousConversationId: 'source', conversationId: 'target' });
    expect(read('coder')).toEqual({ ...execution, conversationId: 'target' });
    expect(await activeChatBackgroundExecutionIds(db, workspaceId, ['source', 'target'])).toEqual(new Set(['target']));
    expect(listChatBackgroundTasks(db, workspaceId, 'source').items).toEqual([]);
    expect(listChatBackgroundTasks(db, workspaceId, 'target').items).toMatchObject([{ kind: 'agent', id: 'coder', conversationId: 'target', status: 'running' }]);
    const progress = await channel.send(source, { format: 'progress', payload: { items: [{ id: 'after', kind: 'coder', title: 'After', status: 'running' }] } });
    expect(progress).toMatchObject({ status: 'accepted' });
    expect(progress.merged).toBeUndefined();
    await channel.send(source, { format: 'result', payload: { text: 'Done' } });
    expect(read('source').displayMessages).toEqual(original);
    expect(read('target').displayMessages.at(-1)?.content).toBe('Done');
    expect(read('target').displayMessages.at(-2)?.progressReport?.items.map((item) => item.id)).toEqual(['after']);
    // Fresh service instances read durable ownership, with no process-local transfer map.
    expect(await new ChatMessageChannelService(db).send(source, { format: 'note', payload: { text: 'After reconnect' } })).toMatchObject({ status: 'accepted' });
    expect(read('target').displayMessages.at(-1)?.content).toBe('After reconnect');
  });

  it('adopts an unbound running execution and retains its existing native invocation ID', async () => {
    db.delete(auditLogs).where(eq(auditLogs.id, 'binding')).run();
    db.update(agentExecutions).set({ conversationId: null }).where(eq(agentExecutions.id, 'coder')).run();
    db.insert(auditLogs).values({ id: 'native-root', workspaceId, action: 'agent.invocation', resource: 'coder', metadata: { agentId: 'developer', status: 'running' } }).run();
    transfer('coder', 'target', null);
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'chat_agent.dispatched')).get()?.metadata).toMatchObject({ conversationId: 'target', invocationId: 'native-root' });
    expect(await new ChatMessageChannelService(db).send({ workspaceId, executionId: 'coder' }, { format: 'note', payload: { text: 'Adopted' } })).toMatchObject({ status: 'accepted' });
    expect(read('target').displayMessages.at(-1)?.content).toBe('Adopted');
  });

  it('replaces live tool activity with the persisted failure reason when execution settles', () => {
    db.insert(agentToolCalls).values({ id: 'live-tool', workspaceId, agentId: 'developer', executionId: 'coder', toolCallId: 'tool', toolName: 'builtin', mcpToolName: 'exec_command', workingDirectory: '', status: 'running' }).run();
    expect(listChatCoders(db, workspaceId)[0].currentActivity).toEqual({ phase: 'tool', toolName: 'exec_command' });
    const error = 'HTTP 403: insufficient quota';
    db.update(agentExecutions).set({ status: 'failed', error }).where(eq(agentExecutions.id, 'coder')).run();
    const [coder] = listChatCoders(db, workspaceId);
    expect(coder).toMatchObject({ status: 'failed', error });
    expect(coder.currentActivity).toBeUndefined();
  });

  it('routes already queued sends using the committed current owner', async () => {
    const channel = new ChatMessageChannelService(db);
    const pending = channel.send({ workspaceId, executionId: 'coder' }, { format: 'note', payload: { text: 'queued' } });
    transfer();
    await pending;
    expect(read('source').displayMessages).toHaveLength(1);
    expect(read('target').displayMessages.at(-1)?.content).toBe('queued');
  });

  it('routes subsequent pending questions to the target', async () => {
    transfer();
    const channel = new ChatMessageChannelService(db);
    expect(await channel.send({ workspaceId, executionId: 'coder' }, { format: 'question', payload: { question: 'Which file?' } })).toMatchObject({ status: 'accepted' });
    expect(read('source').pendingQuestion).toBeNull();
    expect(read('target').pendingQuestion).toBeNull();
    expect(read('coder').pendingQuestion).toMatchObject({ question: 'Which file?', chatMessageExecutionId: 'coder' });
  });

  it('rejects stale ownership, closed/non-Chat/foreign targets and settled or waiting executions atomically', () => {
    expect(() => transfer('coder', 'target', 'wrong')).toThrow('ownership changed');
    expect(() => transfer('coder', 'coder')).toThrow('not found');
    db.insert(workspaces).values({ id: 'foreign', slug: 'foreign', name: 'Foreign' }).run();
    db.insert(agentExecutions).values({ id: 'foreign-chat', workspaceId: 'foreign', agentId: CHAT_AGENT_ID, status: 'completed' }).run();
    expect(() => transfer('coder', 'foreign-chat')).toThrow('not found');
    db.update(chatConversationSessions).set({ state: 'terminated' }).where(eq(chatConversationSessions.id, 'target')).run();
    expect(() => transfer()).toThrow('closed');
    db.update(chatConversationSessions).set({ state: 'active' }).where(eq(chatConversationSessions.id, 'target')).run();
    for (const status of ['completed', 'failed', 'cancelled', 'waiting_for_input'] as const) {
      db.update(agentExecutions).set({ status }).where(eq(agentExecutions.id, 'coder')).run();
      expect(() => transfer()).toThrow('Only running');
    }
    expect(read('coder').conversationId).toBe('source');
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'chat_coder.transferred')).all()).toEqual([]);
  });

  it('makes retries idempotent without duplicating transfer records and prevents stale second transfers', () => {
    transfer(); transfer();
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'chat_coder.transferred')).all()).toHaveLength(1);
    expect(() => transfer('coder', 'source', 'source')).toThrow('ownership changed');
    transfer('coder', 'source', 'target');
    expect(read('coder').conversationId).toBe('source');
  });

  it('moves legacy project-task ownership without moving launch calls and invalidates old subscriptions', async () => {
    db.insert(agentToolCalls).values({ id: 'legacy', workspaceId, agentId: CHAT_AGENT_ID, executionId: 'source', toolCallId: 'legacy', toolName: 'builtin', mcpToolName: 'project_task', workingDirectory: '', status: 'completed' }).run();
    const createdAt = new Date('2026-11-26T00:00:00Z');
    db.insert(chatProjectTasks).values({ id: 'legacy', workspaceId, executionId: 'source', goal: 'Legacy task', projectDirectory: '/project', model: 'model', snapshot: {} as never, status: 'running', createdAt }).run();
    db.insert(chatProjectTaskSubscriptions).values({ id: 'old-sub', workspaceId, taskId: 'legacy', subscriberExecutionId: 'source' }).run();
    db.update(chatProjectTasks).set({ activities: [
      { phase: 'codex.usage', usage: { totalTokens: 120 } }, { phase: 'codex.usage', usage: { totalTokens: 120 } },
      { phase: 'codex.item_started', itemId: 'cmd', itemType: 'commandExecution', summary: 'bun test', text: '验证中' },
    ] }).where(eq(chatProjectTasks.id, 'legacy')).run();
    expect(listChatCoders(db, workspaceId).find((item) => item.id === 'legacy')).toMatchObject({ kind: 'project_task', conversationId: 'source', model: 'model', totalTokens: 120, stage: 'working', progress: '验证中', currentActivity: { phase: 'tool', toolName: 'bun test' }, createdAt: createdAt.toISOString() });
    transfer('legacy', 'target', 'source', 'project_task');
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'legacy')).get()?.executionId).toBe('source');
    expect(db.select().from(chatProjectTasks).get()?.executionId).toBe('target');
    const channel = new ChatMessageChannelService(db);
    expect(await channel.send({ workspaceId, executionId: 'source', projectTaskId: 'legacy' }, { format: 'note', payload: { text: 'Legacy finished' } })).toMatchObject({ status: 'accepted' });
    expect(read('source').displayMessages).toHaveLength(1);
    expect(read('target').displayMessages.at(-1)?.content).toBe('Legacy finished');
    expect(await channel.send({ workspaceId, executionId: 'source', projectTaskId: 'legacy', subscriptionId: 'old-sub' }, { format: 'note', payload: { text: 'Old subscription' } })).toMatchObject({ status: 'rejected', reason: 'subscription_unavailable' });
  });
});


describe('coder runtime metrics', () => {
  it('uses the root invocation model and usage without adding children or substituting current configuration', () => {
    expect(listChatCoders(db, workspaceId)[0]).not.toHaveProperty('model');
    expect(listChatCoders(db, workspaceId)[0]).not.toHaveProperty('totalTokens');
    db.insert(auditLogs).values({ id: 'root', workspaceId, action: 'agent.invocation', resource: 'coder', metadata: { id: 'root', parentRunId: null, model: 'actual-model', usage: { totalTokens: 120 } } }).run();
    db.insert(auditLogs).values({ id: 'child', workspaceId, action: 'agent.invocation', resource: 'coder', metadata: { parentRunId: 'root', model: 'child-model', usage: { totalTokens: 900 } } }).run();
    expect(listChatCoders(db, workspaceId)[0]).toMatchObject({ model: 'actual-model', totalTokens: 120 });
    db.update(agents).set({ model: 'changed-config' }).where(eq(agents.id, 'developer')).run();
    db.update(agentExecutions).set({ status: 'completed' }).where(eq(agentExecutions.id, 'coder')).run();
    expect(listChatCoders(db, workspaceId)[0]).toMatchObject({ model: 'actual-model', totalTokens: 120 });
  });

  it.each(['codex', 'claude', 'antigravity'] as const)('reads %s launch and usage events with engine-specific accumulation across resumptions', (runtime) => {
    const launch = runtime === 'codex'
      ? { executor: 'codex' as const, commandArguments: [], model: 'captured-model' }
      : runtime === 'claude'
        ? { executor: 'claude' as const, commandArguments: [], baseUrl: '', model: 'captured-model' }
        : { executor: 'antigravity' as const, commandArguments: [], model: 'captured-model' };
    db.insert(agentRuntimeSessions).values({ id: 'coder', workspaceId, runtime, resourceDirectory: '/unused', launch }).run();
    const turns = runtime === 'codex' ? [[120, 120], [180]] : runtime === 'claude' ? [[120, 60], [180]] : [[60, 120], [180]];
    for (const [i, values] of turns.entries()) {
      const runId = `turn-${i}`;
      db.insert(agentRuntimeRuns).values({ id: runId, sessionId: 'coder', status: i ? 'running' : 'completed', createdAt: new Date(i * 1000) }).run();
      for (const [sequence, totalTokens] of values.entries()) db.insert(agentRuntimeEvents).values({ id: `${runId}-${sequence}`, runId, sequence, data: { kind: 'activity', phase: `${runtime}.usage`, usage: { inputTokens: null, outputTokens: null, totalTokens } } }).run();
    }
    const expectedTotal = runtime === 'codex' ? 180 : runtime === 'claude' ? 360 : 300;
    expect(listChatCoders(db, workspaceId)[0]).toMatchObject({ model: 'captured-model', totalTokens: expectedTotal });
    db.update(agentRuntimeSessions).set({ launch: { executor: 'codex', commandArguments: [], model: null } }).where(eq(agentRuntimeSessions.id, 'coder')).run();
    expect(listChatCoders(db, workspaceId)[0]).not.toHaveProperty('model');
  });

  it('keeps reported progress in the global list and preserves authoritative status and transferred ownership', async () => {
    const channel = new ChatMessageChannelService(db);
    await channel.send({ workspaceId, executionId: 'coder' }, { format: 'progress', payload: { items: [{ id: 'work', kind: 'coder', title: 'Fix', status: 'completed', stage: '验证', progress: '正在测试' }] } });
    expect(listChatCoders(db, workspaceId)[0]).toMatchObject({ status: 'running', stage: '验证', progress: '正在测试' });
    db.insert(agentExecutions).values({ id: 'other-coder', workspaceId, agentId: 'developer', conversationId: 'source', status: 'running' }).run();
    expect(listChatCoders(db, workspaceId).find((coder) => coder.id === 'other-coder')?.progress).toBeUndefined();
    transfer();
    expect(listChatCoders(db, workspaceId).find((coder) => coder.id === 'coder')).toMatchObject({ conversationId: 'target', progress: '正在测试' });
    await channel.send({ workspaceId, executionId: 'coder' }, { format: 'progress', payload: { items: [{ id: 'work', kind: 'coder', title: 'Fix', status: 'running', progress: '转交后继续' }] } });
    expect(listChatCoders(db, workspaceId).find((coder) => coder.id === 'coder')).toMatchObject({ conversationId: 'target', progress: '转交后继续' });
  });
});
