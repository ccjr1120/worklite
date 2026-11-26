// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { CHAT_AGENT_ID, type AgentExecutionEvent } from '@worklite/contracts';
import { agents, agentExecutions, agentExecutionEvents, agentToolCalls, auditLogs, chatBackgroundTasks, createDb, initializeDatabase, type Database } from '@worklite/db';
import { compactChatBackgroundProgress, readChatBackgroundProgress } from './chat-background-tasks';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { AgentExecutionsService } from './agent-executions.service';
import { ChatConversationsService } from './chat-conversations.service';
import { ChatDispatchService } from './chat-dispatch.service';
import { WorkspaceService } from '../teams/teams.service';

const gateway = vi.hoisted(() => ({ generateAgentStep: vi.fn() }));
vi.mock('@worklite/model-gateway', async (original) => ({ ...(await original<typeof import('@worklite/model-gateway')>()), createModelGateway: () => gateway }));
const request = {} as never;
const workspaceId = 'workspace_personal';
const reply = (text: string) => ({ text, toolCalls: [], responseMessages: [{ role: 'assistant', content: [{ type: 'text', text }] }], contextDropped: 0 });
let db: Database;
let executions: AgentExecutionsService;
let conversations: ChatConversationsService;
let dispatch: ChatDispatchService;
let release: (() => void) | undefined;
let events: AgentExecutionEvent[];
const tasks = () => db.select().from(chatBackgroundTasks).all();
const get = (id: string) => executions.get(request, 'personal', CHAT_AGENT_ID, id);
async function settled(id: string) {
  await vi.waitFor(async () => expect((await get(id)).status).not.toBe('running'));
  await vi.waitFor(() => expect((executions as unknown as { scheduledExecutions: Map<string, unknown> }).scheduledExecutions.has(id)).toBe(false));
  return get(id);
}
function blockedReply() {
  gateway.generateAgentStep.mockImplementationOnce(({ abortSignal }: { abortSignal: AbortSignal }) => new Promise((resolve, reject) => {
    release = () => resolve(reply('First result'));
    abortSignal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));
}

beforeEach(async () => {
  db = createDb(':memory:'); await initializeDatabase(db);
  gateway.generateAgentStep.mockReset();
  db.update(agents).set({ providerId: 'provider', model: 'model' }).where(eq(agents.id, CHAT_AGENT_ID)).run();
  const workspace = new WorkspaceService(db);
  const resources = { reconcileWorkspaceSkills: async () => {}, providerRuntime: async () => ({ provider: { id: 'provider', adapter: 'openai' }, model: 'model', protocol: 'openai/responses' }) };
  const unused = {} as never;
  executions = new AgentExecutionsService(db, workspace, resources as never, unused, { discover: async () => [] } as never, unused, unused, unused,
    { list: () => [], activeForExecution: () => [], subscriptionsFor: () => [], unreportedSettled: () => [], pendingSubscriptionReports: () => [], reconcileInterruptedMerges: async () => {} } as never,
    { describe: () => undefined, load: () => undefined } as never, unused, { notify: () => {} } as never, unused);
  conversations = new ChatConversationsService(db, workspace, executions, resources as never);
  dispatch = new ChatDispatchService(db, workspace, executions);
  events = []; executions.subscribe((event) => events.push(event));
  await executions.onModuleInit();
});
afterEach(async () => {
  release?.(); release = undefined;
  await vi.waitFor(() => expect((executions as unknown as { scheduledExecutions: Map<string, unknown> }).scheduledExecutions.size).toBe(0));
  db.$client.close(); vi.restoreAllMocks();
});

describe('Chat background task lifecycle', () => {
  it('returns a durable launch receipt before inference finishes and reports task state independently', async () => {
    blockedReply();
    const input = { submissionId: 'first', message: 'Do work', target: { kind: 'conversation' as const } };
    const accepted = await dispatch.dispatch(request, input);
    expect(accepted.reference.kind).toBe('conversation');
    if (accepted.reference.kind !== 'conversation') throw new Error('Expected conversation');
    const { executionId, backgroundTaskId } = accepted.reference;
    expect(backgroundTaskId).toMatch(/^cbt_/);
    await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledOnce());
    expect(await get(executionId)).toMatchObject({ status: 'running', backgroundTask: { id: backgroundTaskId, status: 'running', startedAt: expect.any(String), finishedAt: null } });
    expect(await dispatch.dispatch(request, input)).toEqual(accepted);
    executions.schedule(request, 'personal', executionId);
    expect(gateway.generateAgentStep).toHaveBeenCalledOnce();
    release!();
    const done = await settled(executionId);
    expect(done.backgroundTask).toMatchObject({ kind: 'chat', id: backgroundTaskId, status: 'completed', finishedAt: expect.any(String) });
    expect(events.filter((event) => event.data.kind === 'background_task').map((event) => event.data.kind === 'background_task' && event.data.task.status)).toEqual(['queued', 'running', 'completed']);
    expect(events.some((event) => event.data.kind === 'native_activity' && event.data.taskId === backgroundTaskId)).toBe(true);
    const count = events.filter((event) => event.data.kind === 'background_task').length;
    await Promise.all([executions.publishSnapshotForExecution(workspaceId, executionId), executions.publishSnapshotForExecution(workspaceId, executionId)]);
    expect(events.filter((event) => event.data.kind === 'background_task')).toHaveLength(count);
    gateway.generateAgentStep.mockResolvedValueOnce(reply('Next result'));
    await executions.continue(request, 'personal', CHAT_AGENT_ID, executionId, { message: 'Next task' });
    const next = await settled(executionId);
    expect(next.backgroundTask?.id).not.toBe(backgroundTaskId);
    expect(tasks()).toHaveLength(2);
    expect(tasks()[0]).toMatchObject({ id: backgroundTaskId, status: 'completed' });
    expect((await conversations.backgroundTasks(request, executionId)).items.map((task) => task.id)).toEqual([next.backgroundTask!.id, backgroundTaskId]);
  });

  it('stores task-bound progress across reports and serves the owner’s status after a transfer', async () => {
    db.insert(agents).values({ id: 'worker_agent', workspaceId, name: 'Worker', kind: 'custom', responsibility: 'Verify changes', model: 'model' }).run();
    db.insert(agentExecutions).values([
      { id: 'chat_source', workspaceId, agentId: CHAT_AGENT_ID, status: 'completed', modelMessages: [{ role: 'user', content: 'private context' }] },
      { id: 'chat_target', workspaceId, agentId: CHAT_AGENT_ID, status: 'completed' },
      { id: 'aex_worker', workspaceId, agentId: 'worker_agent', status: 'running' },
    ]).run();
    db.insert(auditLogs).values({ id: 'binding', workspaceId, action: 'chat_agent.dispatched', resource: 'aex_worker',
      metadata: { conversationId: 'chat_source', invocationId: 'air_worker' } }).run();
    const scope = { workspaceId, executionId: 'aex_worker' };
    const channel = new ChatMessageChannelService(db);
    const report = { format: 'progress' as const, payload: { items: [
      { kind: 'task' as const, id: 'check', title: 'Check', status: 'completed', progress: 'First result' },
      { kind: 'task' as const, id: 'review', title: 'Review', status: 'running', progress: 'Initial review' },
    ] } };
    const receipt = await channel.send(scope, report);
    expect(receipt).toMatchObject({ status: 'accepted' });
    await channel.send(scope, { format: 'progress', payload: { items: [{ ...report.payload.items[1]!, progress: 'x'.repeat(4000) }] } });
    expect(await channel.send(scope, report)).toEqual(receipt);

    const before = await conversations.backgroundProgress(request, 'chat_source', 'air_worker');
    expect(before.items).toHaveLength(1);
    expect(before.items[0]).toMatchObject({ taskId: 'aex_worker', agentName: 'Worker', status: 'running',
      items: [{ id: 'check', progress: 'First result' }, { id: 'review', progress: 'x'.repeat(4000) }] });
    expect(JSON.stringify(compactChatBackgroundProgress(before, true))).not.toContain('x'.repeat(451));
    expect(compactChatBackgroundProgress(before, true).items[0]?.truncated).toBe(true);
    expect(JSON.stringify(before)).not.toContain('private context');
    expect(readChatBackgroundProgress(db, 'other_workspace', 'chat_source').items).toEqual([]);

    // Existing structured messages can reconstruct the block on an upgraded database.
    db.$client.exec('DROP TABLE chat_task_progress');
    db.$client.exec(readFileSync('packages/db/drizzle/0090_chat_task_progress.sql', 'utf8'));
    expect((await conversations.backgroundProgress(request, 'chat_source', 'aex_worker')).items).toEqual(before.items);

    await executions.transferCoder(request, 'personal', 'aex_worker', { kind: 'execution', expectedConversationId: null, conversationId: 'chat_target' });
    expect((await conversations.backgroundProgress(request, 'chat_source')).items).toEqual([]);
    db.update(agentExecutions).set({ status: 'failed' }).where(eq(agentExecutions.id, 'aex_worker')).run();
    expect((await conversations.backgroundProgress(request, 'chat_target', 'aex_worker')).items).toEqual([
      { ...before.items[0], status: 'failed' },
    ]);
  });

  it('delivers identical updates in separate jobs while keeping retries within a job idempotent', async () => {
    const input = { format: 'note', payload: { text: 'Update' }, dedupeKey: 'update' };
    const toolReply = () => ({ ...reply(''), toolCalls: [{ toolCallId: 'send', toolName: 'send_chat_message', input }],
      responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'send', toolName: 'send_chat_message', input }] }] });
    gateway.generateAgentStep.mockResolvedValueOnce(toolReply()).mockResolvedValueOnce(reply('Done'))
      .mockResolvedValueOnce(toolReply()).mockResolvedValueOnce(reply('Done'));
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'First task' });
    await settled(first.id);
    const channel = new ChatMessageChannelService(db);
    const source = { workspaceId, executionId: first.id, backgroundTaskId: first.backgroundTask!.id };
    const original = await channel.send(source, input);
    expect(await channel.send(source, input)).toEqual(original);
    await executions.continue(request, 'personal', CHAT_AGENT_ID, first.id, { message: 'Second task' });
    const done = await settled(first.id);
    expect(done.status).toBe('completed');
    const updates = done.messages.filter((message) => message.agentMessage?.format === 'note');
    expect(updates.map((message) => message.content)).toEqual(['Update', 'Update']);
    expect(updates.map((message) => message.agentMessage!.backgroundTaskId)).toEqual(tasks().map((task) => task.id));
  });

  it('rejects a late result from an old job after the conversation has started a new job', async () => {
    gateway.generateAgentStep.mockResolvedValueOnce(reply('First result'));
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'First task' });
    await settled(first.id);
    blockedReply();
    await executions.continue(request, 'personal', CHAT_AGENT_ID, first.id, { message: 'Second task' });
    const channel = new ChatMessageChannelService(db);
    const old = { workspaceId, executionId: first.id, backgroundTaskId: first.backgroundTask!.id };
    expect(await channel.send(old, { format: 'result', payload: { text: 'Old late result' } })).toMatchObject({ status: 'rejected', reason: 'execution_terminal' });
    expect(await channel.send(old, { format: 'note', payload: { text: 'First result' } })).toMatchObject({ status: 'accepted' });
    await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledTimes(2));
    release!();
    const done = await settled(first.id);
    // A late note with the same text must not suppress the current job's reply.
    expect(done.messages.filter((message) => message.role === 'assistant' && !message.agentMessage)).toHaveLength(2);
  });

  it('keeps question/answer and tool phases on the same background task', async () => {
    const input = { format: 'question', payload: { question: 'Which project?', options: ['WorkLite'] } };
    gateway.generateAgentStep.mockResolvedValueOnce({ ...reply(''), toolCalls: [{ toolCallId: 'ask', toolName: 'send_chat_message', input }],
      responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'ask', toolName: 'send_chat_message', input }] }] }).mockResolvedValueOnce(reply('Answer received'));
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'Start task' });
    await vi.waitFor(async () => expect((await get(first.id)).backgroundTask?.status).toBe('waiting_for_input'));
    const waiting = await get(first.id);
    expect(waiting.backgroundTask?.phase).toBe('skill');
    const answered = await dispatch.dispatch(request, { submissionId: 'answer', executionId: first.id, message: 'WorkLite', questionId: waiting.pendingQuestion!.id, target: { kind: 'conversation' } });
    expect(answered.reference).toMatchObject({ backgroundTaskId: first.backgroundTask!.id });
    expect((await settled(first.id)).backgroundTask).toMatchObject({ id: first.backgroundTask!.id, status: 'completed' });
    expect(tasks()).toHaveLength(1);
  });

  it('retains failure evidence when an explicit retry creates a new attempt', async () => {
    const error = 'HTTP 403: insufficient quota';
    gateway.generateAgentStep.mockRejectedValueOnce(new Error(error)).mockResolvedValueOnce(reply('Recovered'));
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'Task' });
    const failed = await settled(first.id);
    const failure = { status: 'failed', errorCode: 'provider_request', error, finishedAt: expect.any(String) };
    expect(failed.backgroundTask).toMatchObject(failure);
    expect((await conversations.backgroundTasks(request, first.id)).items).toMatchObject([failure]);
    await executions.retry(request, 'personal', CHAT_AGENT_ID, first.id);
    const done = await settled(first.id);
    expect(done.backgroundTask).toMatchObject({ status: 'completed', userMessageId: failed.backgroundTask!.userMessageId });
    expect(done.backgroundTask!.id).not.toBe(failed.backgroundTask!.id);
    expect(tasks()[0]).toMatchObject({ ...failure, finishedAt: expect.any(Date) });
  });

  it('cancels the running job before accepting a replacement direction', async () => {
    blockedReply(); gateway.generateAgentStep.mockResolvedValueOnce(reply('Replacement'));
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'Old task' });
    await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledOnce());
    await executions.continue(request, 'personal', CHAT_AGENT_ID, first.id, { message: 'New direction' });
    expect((await settled(first.id)).backgroundTask?.status).toBe('completed');
    expect(tasks().map((task) => task.status)).toEqual(['cancelled', 'completed']);
  });

  it('starts queued follow-ups as separate jobs and preserves the original outcome', async () => {
    blockedReply(); gateway.generateAgentStep.mockResolvedValueOnce(reply('Follow-up result'));
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'First task' });
    await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledOnce());
    await executions.queueMessage(request, 'personal', CHAT_AGENT_ID, first.id, { message: 'Then do this', mode: 'follow_up' });
    expect(tasks()).toHaveLength(1);
    release!(); await settled(first.id);
    expect(tasks().map((task) => task.status)).toEqual(['completed', 'completed']);
    expect(tasks()[0].userMessageId).not.toBe(tasks()[1].userMessageId);
  });

  it('settles the job when the whole conversation is terminated', async () => {
    blockedReply();
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'Task' });
    await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledOnce());
    await executions.terminateConversation(request, 'personal', first.id);
    expect(tasks()[0]).toMatchObject({ status: 'cancelled', finishedAt: expect.any(Date) });
    expect((await conversations.backgroundTasks(request, first.id)).items[0].status).toBe('cancelled');
  });

  it('rolls back job admission together with a rejected conversation submission', async () => {
    await expect(executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'Task' }, () => { throw new Error('Admission rejected'); })).rejects.toThrow('Admission rejected');
    expect(tasks()).toEqual([]);
    expect(db.select().from(agentExecutions).all()).toEqual([]);
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
  });

  it.each(['queued', 'running', 'waiting_for_input'] as const)('recovers an interrupted %s job without replaying model or tool work', async (status) => {
    db.insert(agentExecutions).values({ id: 'restarted', workspaceId, agentId: CHAT_AGENT_ID, status: status === 'waiting_for_input' ? status : 'running',
      modelMessages: [{ role: 'user', content: 'Task' }, { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'tool', toolName: 'send_chat_message', input: {} }] }],
      pendingQuestion: status === 'waiting_for_input' ? { id: 'question', question: 'Question', options: [], createdAt: new Date().toISOString(), chatMessageExecutionId: 'restarted' } : null,
      displayMessages: [{ id: 'user', role: 'user', content: 'Task', createdAt: new Date().toISOString() }] }).run();
    db.insert(chatBackgroundTasks).values({ id: 'job', workspaceId, executionId: 'restarted', userMessageId: 'user', status }).run();
    db.insert(agentToolCalls).values({ id: 'tool', executionId: 'restarted', workspaceId, agentId: CHAT_AGENT_ID, toolCallId: 'tool', toolName: 'builtin', mcpToolName: 'send_chat_message', workingDirectory: '', status: 'running' }).run();
    await initializeDatabase(db);
    expect(tasks()[0]).toMatchObject({ status: 'failed', errorCode: 'restarted', finishedAt: expect.any(Date) });
    expect(db.select().from(agentToolCalls).get()).toMatchObject({ status: 'failed', resultAppended: true });
    await executions.onModuleInit();
    expect((await get('restarted')).backgroundTask).toMatchObject({ id: 'job', status: 'failed', errorCode: 'restarted' });
    expect(db.select().from(agentExecutionEvents).all().some((event) => event.kind === 'background_task')).toBe(true);
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
  });

  it('publishes an interrupted Agent task from saved state without restarting it', async () => {
    const chat = await executions.createConversation(request, 'personal');
    db.insert(agents).values({ id: 'agent', workspaceId, name: 'Agent', responsibility: '', systemPrompt: '', model: 'model' }).run();
    db.insert(agentExecutions).values({ id: 'aex_agent', workspaceId, conversationId: chat.id, agentId: 'agent', status: 'running' }).run();
    db.insert(auditLogs).values({ id: 'agent_binding', workspaceId, action: 'chat_agent.dispatched', resource: 'aex_agent',
      metadata: { conversationId: chat.id, reportedStatus: 'failed' } }).run();
    await executions.publishSnapshotForExecution(workspaceId, 'aex_agent');
    await initializeDatabase(db);
    await executions.onModuleInit();
    const expected = { kind: 'agent', id: 'aex_agent', status: 'failed', errorCode: 'restarted' };
    expect((await conversations.backgroundTasks(request, chat.id)).items).toMatchObject([expected]);
    expect(events.filter((event) => event.executionId === chat.id && event.data.kind === 'background_task').at(-1)?.data).toMatchObject({ task: expected });
    expect((await get(chat.id)).conversationStatus).toBe('completed');
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
  });

  it('pages task history with equal timestamps and validates conversation scope', async () => {
    const first = await executions.createConversation(request, 'personal');
    expect(first.backgroundTask).toBeUndefined();
    for (let index = 0; index < 52; index++) db.insert(chatBackgroundTasks).values({ id: `job_${index}`, workspaceId, executionId: first.id, userMessageId: 'user', status: 'completed', createdAt: new Date(0) }).run();
    db.insert(agents).values({ id: 'agent', workspaceId, name: 'Agent', responsibility: '', systemPrompt: '', model: 'model' }).run();
    db.insert(agentExecutions).values({ id: 'aex_agent', workspaceId, conversationId: first.id, agentId: 'agent', status: 'running', createdAt: new Date(0) }).run();
    db.insert(auditLogs).values({ id: 'agent_binding', workspaceId, action: 'chat_agent.dispatched', resource: 'aex_agent', metadata: { conversationId: first.id } }).run();
    const page = await conversations.backgroundTasks(request, first.id);
    expect(page.items).toHaveLength(50);
    const next = await conversations.backgroundTasks(request, first.id, page.nextCursor!);
    expect(next.items.map((task) => task.id)).toEqual(['job_1', 'aex_agent', 'job_0']);
    expect(next.items[1]).toMatchObject({ kind: 'agent', status: 'running', conversationId: first.id });
    expect(next.nextCursor).toBeNull();
    const previousCursor = Buffer.from(JSON.stringify({ id: first.id, before: 3 })).toString('base64url');
    expect(await conversations.backgroundTasks(request, first.id, previousCursor)).toEqual(next);
    await expect(conversations.backgroundTasks(request, 'missing')).rejects.toThrow('Chat conversation not found');
    const foreign = Buffer.from(JSON.stringify({ id: 'other', before: 10 })).toString('base64url');
    await expect(conversations.backgroundTasks(request, first.id, foreign)).rejects.toThrow('Invalid background task cursor');
  });
});
