// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { CHAT_AGENT_ID, type AgentExecutionEvent } from '@worklite/contracts';
import { agents, agentExecutions, agentExecutionEvents, agentToolCalls, auditLogs, createDb, initializeDatabase, type Database, chatConversationSessions } from '@worklite/db';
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
const taskEvents = () => events.filter((event) => event.data.kind === 'background_task');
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
    { list: () => [], activeForExecution: () => [], subscriptionsFor: () => [], unreportedSettled: () => [], pendingSubscriptionReports: () => [], reconcileInterruptedMerges: async () => {} } as never, unused, { notify: () => {} } as never, unused);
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
  it('runs Chat turns from the execution itself and never records them as background tasks', async () => {
    blockedReply();
    const input = { submissionId: 'first', message: 'Do work', target: { kind: 'conversation' as const } };
    const accepted = await dispatch.dispatch(request, input);
    expect(accepted.reference.kind).toBe('conversation');
    if (accepted.reference.kind !== 'conversation') throw new Error('Expected conversation');
    const { executionId } = accepted.reference;
    expect(accepted.reference).not.toHaveProperty('backgroundTaskId');
    await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledOnce());
    expect(await get(executionId)).toMatchObject({ status: 'running' });
    expect((await conversations.backgroundTasks(request, executionId)).items).toEqual([]);
    expect(await dispatch.dispatch(request, input)).toEqual(accepted);
    executions.schedule(request, 'personal', executionId);
    expect(gateway.generateAgentStep).toHaveBeenCalledOnce();
    release!();
    expect(await settled(executionId)).toMatchObject({ status: 'completed' });
    expect(await get(executionId)).not.toHaveProperty('backgroundTask');
    gateway.generateAgentStep.mockResolvedValueOnce(reply('Next result'));
    await executions.continue(request, 'personal', CHAT_AGENT_ID, executionId, { message: 'Next task' });
    expect(await settled(executionId)).toMatchObject({ status: 'completed' });
    expect(taskEvents()).toEqual([]);
    const replay = await executions.events(request, 'personal', CHAT_AGENT_ID, executionId, 0, 50);
    expect(replay.at(-1)?.data).toMatchObject({ kind: 'snapshot', execution: { status: 'completed' } });
    expect(replay.some((event) => event.data.kind === 'background_task')).toBe(false);
    expect((await conversations.backgroundTasks(request, executionId)).items).toEqual([]);
    expect((await conversations.backgroundProgress(request, executionId)).items).toEqual([]);
  });

  it('stores task-bound progress across reports and serves the owner’s status after a transfer', async () => {
    db.insert(agents).values({ id: 'worker_agent', workspaceId, name: 'Worker', kind: 'custom', responsibility: 'Verify changes', model: 'model' }).run();
    db.insert(chatConversationSessions).values([{ id: 'chat_source', workspaceId }, { id: 'chat_target', workspaceId }]).run();
    db.insert(agentExecutions).values([
      { id: 'chat_source', workspaceId, agentId: CHAT_AGENT_ID, status: 'completed', modelMessages: [{ role: 'user', content: 'private context' }] },
      { id: 'chat_target', workspaceId, agentId: CHAT_AGENT_ID, status: 'completed' },
      { id: 'aex_worker', workspaceId, agentId: 'worker_agent', conversationId: 'chat_source', status: 'running' },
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

    await executions.transferCoder(request, 'personal', 'aex_worker', { kind: 'execution', expectedConversationId: 'chat_source', conversationId: 'chat_target' });
    expect((await conversations.backgroundProgress(request, 'chat_source')).items).toEqual([]);
    db.update(agentExecutions).set({ status: 'failed' }).where(eq(agentExecutions.id, 'aex_worker')).run();
    expect((await conversations.backgroundProgress(request, 'chat_target', 'aex_worker')).items).toEqual([
      { ...before.items[0], status: 'failed' },
    ]);
  });

  it('keeps question and answer on the waiting execution', async () => {
    const input = { question: 'Which project?', options: ['WorkLite'] };
    gateway.generateAgentStep.mockResolvedValueOnce({ ...reply(''), toolCalls: [{ toolCallId: 'ask', toolName: 'ask_question', input }],
      responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'ask', toolName: 'ask_question', input }] }] }).mockResolvedValueOnce(reply('Answer received'));
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'Start task' });
    await vi.waitFor(async () => expect((await get(first.id)).status).toBe('waiting_for_input'));
    const waiting = await get(first.id);
    expect(waiting.pendingQuestion).toMatchObject({ question: 'Which project?', options: ['WorkLite'] });
    const answered = await dispatch.dispatch(request, { submissionId: 'answer', executionId: first.id, message: 'WorkLite', questionId: waiting.pendingQuestion!.id, target: { kind: 'conversation' } });
    expect(answered.reference).not.toHaveProperty('backgroundTaskId');
    expect(await settled(first.id)).toMatchObject({ status: 'completed' });
  });

  it('retries a failed turn on the same execution', async () => {
    const error = 'HTTP 403: insufficient quota';
    gateway.generateAgentStep.mockRejectedValueOnce(new Error(error)).mockResolvedValueOnce(reply('Recovered'));
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'Task' });
    expect(await settled(first.id)).toMatchObject({ status: 'failed', errorCode: 'provider_request', error });
    await executions.retry(request, 'personal', CHAT_AGENT_ID, first.id);
    expect(await settled(first.id)).toMatchObject({ status: 'completed', error: null });
  });

  it('cancels the running turn before accepting a replacement direction', async () => {
    blockedReply(); gateway.generateAgentStep.mockResolvedValueOnce(reply('Replacement'));
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'Old task' });
    await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledOnce());
    await executions.continue(request, 'personal', CHAT_AGENT_ID, first.id, { message: 'New direction' });
    expect(await settled(first.id)).toMatchObject({ status: 'completed' });
  });

  it('starts queued follow-ups as a new turn after the current one completes', async () => {
    blockedReply(); gateway.generateAgentStep.mockResolvedValueOnce(reply('Follow-up result'));
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'First task' });
    await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledOnce());
    await executions.queueMessage(request, 'personal', CHAT_AGENT_ID, first.id, { message: 'Then do this', mode: 'follow_up' });
    const firstUser = db.select({ turn: agentExecutions.turnUserMessageId }).from(agentExecutions).where(eq(agentExecutions.id, first.id)).get()!.turn;
    release!();
    const done = await settled(first.id);
    expect(done.messages.filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['First task', 'Then do this']);
    expect(db.select({ turn: agentExecutions.turnUserMessageId }).from(agentExecutions).where(eq(agentExecutions.id, first.id)).get()!.turn)
      .toBe(done.messages.filter((message) => message.role === 'user')[1]!.id);
    expect(firstUser).toBe(done.messages[0]!.id);
  });

  it('cancels the execution when the whole conversation is terminated', async () => {
    blockedReply();
    const first = await executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'Task' });
    await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledOnce());
    await executions.terminateConversation(request, 'personal', first.id);
    expect(db.select({ status: agentExecutions.status }).from(agentExecutions).where(eq(agentExecutions.id, first.id)).get()).toEqual({ status: 'cancelled' });
  });

  it('rolls back admission together with a rejected conversation submission', async () => {
    await expect(executions.create(request, 'personal', CHAT_AGENT_ID, { message: 'Task' }, () => { throw new Error('Admission rejected'); })).rejects.toThrow('Admission rejected');
    expect(db.select().from(agentExecutions).all()).toEqual([]);
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
  });

  it.each(['running', 'waiting_for_input'] as const)('recovers an interrupted %s Chat execution without replaying model or tool work', async (status) => {
    db.insert(agentExecutions).values({ id: 'restarted', workspaceId, agentId: CHAT_AGENT_ID, status,
      modelMessages: [{ role: 'user', content: 'Task' }, { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'tool', toolName: 'ask_question', input: { question: 'Question' } }] }],
      pendingQuestion: status === 'waiting_for_input' ? { id: 'question', question: 'Question', options: [], createdAt: new Date().toISOString(), chatMessageExecutionId: 'restarted' } : null,
      displayMessages: [{ id: 'user', role: 'user', content: 'Task', createdAt: new Date().toISOString() }] }).run();
    db.insert(agentToolCalls).values({ id: 'tool', executionId: 'restarted', workspaceId, agentId: CHAT_AGENT_ID, toolCallId: 'tool', toolName: 'builtin', mcpToolName: 'ask_question', workingDirectory: '', status: 'running' }).run();
    await initializeDatabase(db);
    expect(db.select().from(agentToolCalls).get()).toMatchObject({ status: 'failed', resultAppended: true });
    await executions.onModuleInit();
    expect(await get('restarted')).toMatchObject({ status: 'failed', errorCode: 'restarted', pendingQuestion: null });
    expect(events.some((event) => event.executionId === 'restarted' && event.data.kind === 'snapshot')
      || db.select().from(agentExecutionEvents).all().some((event) => event.executionId === 'restarted' && event.kind === 'snapshot')).toBe(true);
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
  });

  it('publishes an interrupted Agent task from saved state without restarting it', async () => {
    vi.spyOn(executions, 'schedule').mockImplementation(() => {});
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

  it('pages Agent task history with equal timestamps and validates conversation scope', async () => {
    const first = await executions.createConversation(request, 'personal');
    db.insert(agents).values({ id: 'agent', workspaceId, name: 'Agent', responsibility: '', systemPrompt: '', model: 'model' }).run();
    for (let index = 0; index < 52; index++) {
      db.insert(agentExecutions).values({ id: `aex_${index}`, workspaceId, conversationId: first.id, agentId: 'agent', status: index === 0 ? 'running' : 'completed', createdAt: new Date(0) }).run();
      db.insert(auditLogs).values({ id: `binding_${index}`, workspaceId, action: 'chat_agent.dispatched', resource: `aex_${index}`, metadata: { conversationId: first.id } }).run();
    }
    const global = await conversations.backgroundTasks(request);
    expect(global.items).toHaveLength(50);
    await expect(conversations.backgroundTasks(request, first.id, global.nextCursor!)).rejects.toThrow('Invalid background task cursor');
    expect(readChatBackgroundProgress(db, workspaceId, undefined, undefined, true).items.map(item => item.taskId)).toEqual(['aex_0']);
    const progress = readChatBackgroundProgress(db, workspaceId);
    expect(progress.nextOffset).toBe(6);
    const more = readChatBackgroundProgress(db, workspaceId, undefined, undefined, false, progress.nextOffset);
    expect(more.items.some(item => progress.items.some(previous => previous.taskId === item.taskId))).toBe(false);
    expect(readChatBackgroundProgress(db, 'other_workspace').items).toEqual([]);
    const page = await conversations.backgroundTasks(request, first.id);
    expect(page.items).toHaveLength(50);
    expect(page.items.every((task) => task.kind === 'agent' && task.conversationId === first.id)).toBe(true);
    const next = await conversations.backgroundTasks(request, first.id, page.nextCursor!);
    expect(next.items.map((task) => task.id)).toEqual(['aex_1', 'aex_0']);
    expect(next.items[1]).toMatchObject({ kind: 'agent', status: 'running', conversationId: first.id });
    expect(next.nextCursor).toBeNull();
    await expect(conversations.backgroundTasks(request, 'missing')).rejects.toThrow('Chat conversation not found');
    const foreign = Buffer.from(JSON.stringify({ id: 'other', before: 10, createdAt: 0 })).toString('base64url');
    await expect(conversations.backgroundTasks(request, first.id, foreign)).rejects.toThrow('Invalid background task cursor');
    const legacy = Buffer.from(JSON.stringify({ id: first.id, before: 3 })).toString('base64url');
    await expect(conversations.backgroundTasks(request, first.id, legacy)).rejects.toThrow('Invalid background task cursor');
  });
});
