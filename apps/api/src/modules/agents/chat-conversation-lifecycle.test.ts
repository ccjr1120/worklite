// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { CHAT_AGENT_ID } from '@worklite/contracts';
import { createDb, initializeDatabase, agentExecutionColumns, agentExecutions, agents, auditLogs, chatConversationSessions, chatSubmissions, type Database } from '@worklite/db';
import { AgentExecutionsService } from './agent-executions.service';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { listChatCoders } from './chat-coders';
import { readChatBackgroundProgress } from './chat-background-tasks';
import { assertConversationActive, conversationState } from './chat-conversation-lifecycle';

const workspaceId = 'workspace_personal';
const request = {} as never;
let db: Database;
let service: AgentExecutionsService;
let channel: ChatMessageChannelService;
const read = (id: string) => db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, id)).get()!;
beforeEach(async () => {
  db = createDb(':memory:'); await initializeDatabase(db);
  db.insert(agents).values({ id: 'worker-agent', workspaceId, name: 'Worker', responsibility: '', systemPrompt: '', model: 'provider/model' }).run();
  db.insert(chatConversationSessions).values([{ id: 'chat', workspaceId }, { id: 'other', workspaceId }]).run();
  db.insert(agentExecutions).values([
    { id: 'chat', workspaceId, agentId: CHAT_AGENT_ID, conversationId: 'chat', status: 'completed', displayMessages: [{ id: 'history', role: 'assistant', content: 'Saved history', createdAt: new Date().toISOString() }] },
    { id: 'other', workspaceId, agentId: CHAT_AGENT_ID, conversationId: 'other', status: 'completed' },
    { id: 'worker', workspaceId, agentId: 'worker-agent', conversationId: 'chat', status: 'running' },
    { id: 'sibling', workspaceId, agentId: 'worker-agent', conversationId: 'chat', status: 'running' },
    { id: 'finished', workspaceId, agentId: 'worker-agent', conversationId: 'chat', status: 'completed' },
  ]).run();
  for (const id of ['worker', 'sibling']) db.insert(auditLogs).values({ id: `binding:${id}`, workspaceId, action: 'chat_agent.dispatched', resource: id, metadata: { conversationId: 'chat' } }).run();
  const unused = {} as never;
  service = new AgentExecutionsService(db, { getWorkspace: async () => ({ id: workspaceId }) } as never, unused, unused, unused, unused, unused, unused,
    { activeForExecution: () => [], list: () => [], subscriptionsFor: () => [] } as never, unused, unused, { notify: () => {} } as never, unused);
  channel = (service as unknown as { chatMessages: ChatMessageChannelService }).chatMessages;
});
afterEach(() => {
  vi.restoreAllMocks(); db.$client.close();
});

async function ask() {
  const controller = new AbortController();
  (service as unknown as { activeModelRequests: Map<string, AbortController> }).activeModelRequests.set('worker', controller);
  const answer = channel.execute({ workspaceId, executionId: 'worker' }, { format: 'question', payload: { question: 'Which path?', options: ['One', 'Two'] } }, controller.signal);
  await vi.waitFor(() => expect(read('worker').status).toBe('waiting_for_input'));
  return { answer, controller, questionId: read('worker').pendingQuestion!.id };
}

describe('persistent Chat session lifecycle', () => {
  it('creates another idle session without invoking a model or stopping any existing work', async () => {
    const schedule = vi.spyOn(service, 'schedule');
    const created = await service.createConversation(request, 'personal');
    expect(created.messages).toEqual([]);
    expect(conversationState(db, workspaceId, created.id)).toBe('active');
    expect(read('worker').status).toBe('running');
    expect(read('chat').displayMessages[0]!.content).toBe('Saved history');
    expect(schedule).not.toHaveBeenCalled();
  });

  it('answers through the session and resumes the same execution without changing the Chat turn', async () => {
    const { answer, questionId } = await ask();
    await service.answer(request, 'personal', CHAT_AGENT_ID, 'chat', { questionId, answer: 'One' });
    expect(JSON.parse(await answer)).toMatchObject({ answer: 'One' });
    expect(read('worker')).toMatchObject({ id: 'worker', status: 'running', pendingQuestion: null });
    expect(read('chat')).toMatchObject({ status: 'completed', pendingQuestion: null });
    expect(read('worker').displayMessages.at(-1)).toMatchObject({ role: 'user', content: 'One' });
  });

  it('keeps two pending questions on their owners and consumes each exact id only once', async () => {
    const first = await ask();
    const secondAnswer = channel.execute({ workspaceId, executionId: 'sibling' },
      { format: 'question', payload: { question: 'Which file?' } }, first.controller.signal);
    await vi.waitFor(() => expect(read('sibling').pendingQuestion).not.toBeNull());
    const secondId = read('sibling').pendingQuestion!.id;
    expect((await service.get(request, 'personal', CHAT_AGENT_ID, 'chat')).pendingQuestion).toBeNull();
    await expect(service.answer(request, 'personal', CHAT_AGENT_ID, 'other', { questionId: first.questionId, answer: 'Wrong chat' })).rejects.toThrow('no longer pending');
    await service.answer(request, 'personal', CHAT_AGENT_ID, 'chat', { questionId: first.questionId, answer: 'One' });
    expect(JSON.parse(await first.answer)).toMatchObject({ answer: 'One' });
    await expect(service.answer(request, 'personal', CHAT_AGENT_ID, 'chat', { questionId: first.questionId, answer: 'Retry' })).rejects.toThrow('no longer pending');
    expect((await service.get(request, 'personal', CHAT_AGENT_ID, 'chat')).pendingQuestion).toBeNull();
    await service.answer(request, 'personal', CHAT_AGENT_ID, 'chat', { questionId: secondId, answer: 'index.ts' });
    expect(JSON.parse(await secondAnswer)).toMatchObject({ answer: 'index.ts' });
  });

  it('answers with the id read from the coder list through the existing endpoint, without touching Chat context or submissions', async () => {
    const { answer } = await ask();
    const [listed] = listChatCoders(db, workspaceId).filter((coder) => coder.id === 'worker');
    expect(listed!.pendingQuestion).toEqual({ id: read('worker').pendingQuestion!.id, question: 'Which path?', options: ['One', 'Two'] });
    const chatBefore = JSON.stringify(read('chat'));
    const submissionsBefore = db.select().from(chatSubmissions).all().length;
    const reports = () => JSON.stringify(readChatBackgroundProgress(db, workspaceId, 'chat', 'worker').items.map(({ items, reports }) => ({ items, reports })));
    const reportsBefore = reports();
    await service.answer(request, 'personal', CHAT_AGENT_ID, 'chat', { questionId: listed!.pendingQuestion!.id, answer: 'Two' });
    expect(JSON.parse(await answer)).toMatchObject({ answer: 'Two' });
    expect(read('worker')).toMatchObject({ status: 'running', pendingQuestion: null });
    // Chat's own record is byte-identical: no user message, turn or submission was added for the answer.
    expect(JSON.stringify(read('chat'))).toBe(chatBefore);
    expect(db.select().from(chatSubmissions).all()).toHaveLength(submissionsBefore);
    expect(reports()).toBe(reportsBefore);
    // The same id cannot be answered twice, and the coder list no longer offers it.
    await expect(service.answer(request, 'personal', CHAT_AGENT_ID, 'chat', { questionId: listed!.pendingQuestion!.id, answer: 'One' })).rejects.toThrow('no longer pending');
    expect(listChatCoders(db, workspaceId).find((coder) => coder.id === 'worker')).not.toHaveProperty('pendingQuestion');
  });

  it('single execution cancellation retires only its question and leaves siblings running', async () => {
    const { answer } = await ask();
    const rejected = expect(answer).rejects.toBeDefined();
    await service.cancel(request, 'personal', 'worker-agent', 'worker');
    await rejected;
    expect(read('worker')).toMatchObject({ status: 'cancelled', pendingQuestion: null });
    expect(read('chat')).toMatchObject({ status: 'completed', pendingQuestion: null });
    expect(read('sibling').status).toBe('running');
    expect(conversationState(db, workspaceId, 'chat')).toBe('active');
  });

  it('terminates the full tree, retracts outbox and questions, retains history and completed evidence', async () => {
    const { answer } = await ask();
    const rejected = expect(answer).rejects.toBeDefined();
    db.insert(chatSubmissions).values({ id: 'queued', workspaceId, executionId: 'chat', target: { kind: 'conversation' }, message: '' }).run();
    await expect(service.terminateConversation(request, 'personal', 'chat')).resolves.toEqual({ conversationId: 'chat', state: 'terminated' });
    await rejected;
    for (const id of ['worker', 'sibling']) expect(read(id)).toMatchObject({ status: 'cancelled', pendingQuestion: null });
    expect(read('finished').status).toBe('completed');
    expect(read('chat').displayMessages[0]!.content).toBe('Saved history');
    expect(read('other').status).toBe('completed');
    expect(db.select().from(chatSubmissions).get()!.settled).toBe(true);
    expect(() => assertConversationActive(db, workspaceId, 'worker')).toThrow('closed');
    const restarted = new ChatMessageChannelService(db);
    for (const format of ['note', 'progress', 'result', 'question'] as const) {
      const payload = format === 'progress' ? { items: [{ id: 'worker', kind: 'agent', title: 'Worker', status: 'running' }] } : format === 'question' ? { question: 'Late?' } : { text: 'Late' };
      expect(await restarted.send({ workspaceId, executionId: 'worker' }, { format, payload })).toMatchObject({ status: 'rejected', reason: 'conversation_closed' });
    }
    await expect(service.continue(request, 'personal', 'worker-agent', 'worker', { message: 'Resume' })).rejects.toThrow('closed');
    await expect(service.terminateConversation(request, 'personal', 'chat')).resolves.toMatchObject({ state: 'terminated' });
  });

  it('does not report terminal success until every runtime has stopped; a failed stop remains fenced and retryable', async () => {
    const internal = service as unknown as { cancelTurn: (...args: unknown[]) => Promise<unknown> };
    const original = internal.cancelTurn.bind(service);
    let fail = true;
    const stop = vi.spyOn(internal, 'cancelTurn').mockImplementation(async (...args) => {
      if (args[3] === 'worker' && fail) throw new Error('cleanup failed');
      return original(...args);
    });
    await expect(service.terminateConversation(request, 'personal', 'chat')).rejects.toThrow('cleanup failed');
    expect(stop.mock.calls.map((args) => args[3])).toEqual(expect.arrayContaining(['chat', 'worker', 'sibling']));
    expect(conversationState(db, workspaceId, 'chat')).toBe('terminating');
    expect(read('worker').status).toBe('cancelled');
    expect(read('sibling').status).toBe('cancelled');
    expect(() => assertConversationActive(db, workspaceId, 'worker')).toThrow('closed');
    fail = false;
    await expect(service.terminateConversation(request, 'personal', 'chat')).resolves.toMatchObject({ state: 'terminated' });
  });

  it('keeps an engine question on its owner and routes the answer to that execution atomically', async () => {
    const question = { id: 'engine-question', question: 'Approve?', options: [], runtimeInteractionId: 'interaction', createdAt: new Date().toISOString() };
    db.update(agentExecutions).set({ status: 'waiting_for_input', pendingQuestion: question }).where(eq(agentExecutions.id, 'worker')).run();
    expect(await service.get(request, 'personal', CHAT_AGENT_ID, 'chat')).toMatchObject({
      status: 'completed', conversationStatus: 'waiting_for_input', pendingQuestion: null,
    });
    const runtime = { answer: vi.fn(async (_workspace, _execution, _interaction, _answer, accept) => accept(db)) };
    (service as unknown as { agentRuntime: unknown }).agentRuntime = runtime;
    await service.answer(request, 'personal', CHAT_AGENT_ID, 'chat', { questionId: question.id, answer: 'Approved' });
    expect(runtime.answer.mock.calls[0]!.slice(0, 4)).toEqual([workspaceId, 'worker', 'interaction', 'Approved']);
    expect(read('worker')).toMatchObject({ status: 'running', pendingQuestion: null });
    expect(read('chat')).toMatchObject({ status: 'completed', pendingQuestion: null });
  });
});
