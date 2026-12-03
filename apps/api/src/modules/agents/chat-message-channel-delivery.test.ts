import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_AGENT_ID, type AgentExecutionView } from '@worklite/contracts';
import { createDb, initializeDatabase, agents, agentExecutions, agentExecutionColumns, auditLogs, chatChannels, chatConversationSessions, chatSubmissions, externalChats, type Database } from '@worklite/db';
import { eq } from 'drizzle-orm';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { ChatConversationsService } from './chat-conversations.service';
import { queueChatTaskNotice, setBackgroundReporting } from './chat-task-notice';
import { findChatBackgroundTask, readChatBackgroundProgress } from './chat-background-tasks';
import { openConversationReportWindow } from '../connections/chat-channel-routing';
import { WechatService } from '../connections/wechat/wechat.service';

let db: Database;
const workspaceId = 'workspace_personal';
const executionId = 'chat';
const get = async () => {
  const row = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, executionId)).get()!;
  return { ...row, messages: row.displayMessages, toolCalls: [] } as unknown as AgentExecutionView;
};
beforeEach(async () => {
  db = createDb(':memory:'); await initializeDatabase(db);
  db.update(chatChannels).set({ wechatEnabled: true, wechatStatus: 'connected' }).run();
  db.insert(agentExecutions).values({ id: executionId, workspaceId, agentId: CHAT_AGENT_ID, status: 'running' }).run();
  db.insert(externalChats).values({ id: 'wx', workspaceId, channel: 'wechat', externalId: 'u', userId: 'u', contextToken: 'valid', executionId }).run();
  db.insert(chatConversationSessions).values({ id: executionId, workspaceId, instanceId: 'wechat' }).onConflictDoUpdate({ target: chatConversationSessions.id, set: { instanceId: 'wechat' } }).run();
});
afterEach(() => db.$client.close());
function wechat(load = get) {
  const texts: string[] = [];
  const service = new WechatService(db, {} as never, {} as never, { get: load } as never, {} as never, {} as never, {} as never);
  Object.assign(service, { baseUrl: 'https://ilink.example', token: 'fake', fetchImpl: async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.includes('sendmessage')) texts.push(body.msg.item_list[0].text_item.text);
    return { ok: true, status: 200, text: async () => '{"ret":0}' };
  } });
  return { service: service as unknown as { deliver: (submission: typeof chatSubmissions.$inferSelect) => Promise<void> }, texts };
}

describe('structured delivery windows', () => {
  it.each(['wechat'] as const)('does not backfill a Web submission from %s conversation history', async () => {
    db.insert(chatSubmissions).values([
      { id: 'prior', workspaceId, chatId: 'wx', executionId, message: 'Earlier input', target: { kind: 'conversation' }, settled: true },
      { id: 'web-current', workspaceId, executionId, message: 'Web input', target: { kind: 'conversation' } },
    ]).run();
    const service = new WechatService(db, {} as never, {} as never, { get } as never, {} as never, {} as never, {} as never);
    const deliver = vi.fn();
    Object.assign(service, { token: 'fake', stopped: false, allowedUserId: 'u', client: {}, socket: { getConnectionStatus: () => ({ state: 'connected' }) }, deliver });
    await (service as unknown as { work(): Promise<void> }).work();
    expect(db.select().from(chatSubmissions).where(eq(chatSubmissions.id, 'web-current')).get()!.chatId).toBeNull();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('keeps Web output in Web even with a stale WeChat route and durable delivery window', async () => {
    db.insert(chatConversationSessions).values({ id: executionId, workspaceId, instanceId: 'web' }).onConflictDoUpdate({ target: chatConversationSessions.id, set: { instanceId: 'web' } }).run();
    db.update(agentExecutions).set({ displayMessages: [{ id: 'web-result', role: 'assistant', content: 'Web only', createdAt: new Date().toISOString() }] }).run();
    expect(db.select().from(chatSubmissions).all()).toEqual([]);
    db.insert(chatSubmissions).values({ id: 'stale-window', workspaceId, chatId: 'wx', executionId, message: '', target: { kind: 'conversation' },
      reference: { kind: 'conversation', executionId, afterMessageId: null, afterSequence: 0 } }).run();
    const { service, texts } = wechat();
    await service.deliver(db.select().from(chatSubmissions).get()!);
    expect(texts).toEqual([]);
    const views = new ChatConversationsService(db, { getWorkspace: async () => ({ id: workspaceId }) } as never, { get } as never, {} as never);
    expect((await views.get({} as never, executionId)).execution!.messages.map((message) => message.content)).toEqual(['Web only']);
  });

  it('exposes WeChat input, replies and attachment references in Web without copying messages or routes', async () => {
    db.insert(chatConversationSessions).values({ id: executionId, workspaceId, instanceId: 'wechat' }).onConflictDoUpdate({ target: chatConversationSessions.id, set: { instanceId: 'wechat' } }).run();
    db.update(agentExecutions).set({ displayMessages: [{ id: 'wechat-input', role: 'user', content: '微信问题', createdAt: new Date().toISOString() }] }).run();
    db.update(agentExecutions).set({ displayMessages: [...(await get()).messages, { id: 'wechat-reply', role: 'assistant', content: '微信回复\n![图片](/api/chat/attachments/image/content)', createdAt: new Date().toISOString() }] }).run();
    const views = new ChatConversationsService(db, { getWorkspace: async () => ({ id: workspaceId }) } as never, { get } as never, {} as never);
    expect((await views.list({} as never, {})).items.map((item) => item.id)).toContain(executionId);
    const first = await views.get({} as never, executionId);
    const second = await views.get({} as never, executionId);
    expect(second.execution!.messages).toEqual(first.execution!.messages);
    expect(first.execution!.messages.map((message) => message.content)).toEqual(['微信问题', '微信回复\n![图片](/api/chat/attachments/image/content)']);
    expect(db.select().from(externalChats).all()).toHaveLength(1);
    expect(db.select().from(chatSubmissions).all()).toEqual([]);
  });

  it('withdraws only the muted task’s pending deliveries and restores its previous mode for future reports', async () => {
    db.insert(agents).values({ id: 'agent', workspaceId, name: 'Coder', responsibility: '', model: '' }).run();
    const channel = new ChatMessageChannelService(db);
    const progress = (taskId: string, title: string) => channel.send({ workspaceId, executionId: taskId }, {
      format: 'progress', payload: { items: [{ id: 'step', kind: 'task', title, status: 'running' }] },
    });
    for (const taskId of ['worker', 'other']) {
      db.insert(agentExecutions).values({ id: taskId, workspaceId, agentId: 'agent', conversationId: executionId }).run();
      db.insert(auditLogs).values({ id: 'bind-' + taskId, workspaceId, action: 'chat_agent.dispatched', resource: taskId, metadata: { onCompletion: 'deliver' } }).run();
      await progress(taskId, 'Before');
    }
    const openWindows = () => db.select().from(chatSubmissions).where(eq(chatSubmissions.settled, false)).all();
    expect(openWindows()).toHaveLength(2);
    // The first completion is already in Chat but has not yet gone out over WeChat.
    db.update(agentExecutions).set({ status: 'completed' }).where(eq(agentExecutions.id, executionId)).run();
    const notice = (status: 'running' | 'completed') => {
      db.update(agentExecutions).set({ status }).where(eq(agentExecutions.id, 'worker')).run();
      return queueChatTaskNotice(db, workspaceId, findChatBackgroundTask(db, workspaceId, 'worker')!);
    };
    await channel.send({ workspaceId, executionId: 'worker' }, { format: 'result', payload: { outcome: 'fulfilled', text: 'Verified' } });
    notice('completed');
    expect(openWindows()).toHaveLength(3);
    notice('running');
    const queued = ['worker', 'other'].map((taskId) => ({ id: taskId, message: taskId, taskNotice: { taskId }, mode: 'follow_up' as const, createdAt: new Date().toISOString() }));
    db.update(agentExecutions).set({ queuedMessages: queued }).where(eq(agentExecutions.id, executionId)).run();
    const toggle = (enabled: boolean) => setBackgroundReporting(db, workspaceId, 'worker', enabled);
    toggle(false);
    toggle(false);
    expect((await get()).queuedMessages).toEqual([queued[1]]);
    expect(openWindows().map((row) => row.reference)).toEqual([expect.objectContaining({ taskProgress: expect.objectContaining({ taskId: 'other' }) })]);
    await progress('worker', 'While muted');
    expect(readChatBackgroundProgress(db, workspaceId, executionId, 'worker').items[0]?.items[0]?.title).toBe('While muted');
    expect(notice('completed')).toBeUndefined();
    expect(toggle(true).onCompletion).toBe('deliver');
    expect(notice('completed')).toBeUndefined();
    expect(openWindows()).toHaveLength(1);
    notice('running');
    await progress('worker', 'After');
    expect(openWindows()).toHaveLength(2);
    expect(notice('completed')).toEqual({ chatStatus: 'completed' });
    expect((await get()).queuedMessages?.at(-1)).toMatchObject({ directResult: { taskId: 'worker' } });
  });

  it('retains silent progress, results and questions without creating a channel delivery', async () => {
    db.insert(agents).values({ id: 'agent', workspaceId, name: 'Coder', responsibility: '', model: '' }).run();
    db.insert(agentExecutions).values({ id: 'worker', workspaceId, agentId: 'agent', conversationId: executionId }).run();
    db.insert(auditLogs).values({ id: 'dispatch', workspaceId, action: 'chat_agent.dispatched', resource: 'worker', metadata: { conversationId: executionId, onCompletion: 'silent' } }).run();
    const channel = new ChatMessageChannelService(db);
    for (const input of [
      { format: 'progress', payload: { items: [{ id: 'step', kind: 'task', title: 'Checking', status: 'running' }] } },
      { format: 'result', payload: { text: 'Deployment ready' } },
      { format: 'question', payload: { question: 'Which branch?' } },
    ]) expect(await channel.send({ workspaceId, executionId: 'worker' }, input)).toMatchObject({ status: 'accepted' });
    expect(db.select().from(chatSubmissions).all()).toEqual([]);
    const views = new ChatConversationsService(db, { getWorkspace: async () => ({ id: workspaceId }) } as never, { get } as never, {} as never);
    expect(await views.backgroundProgress({} as never, executionId, 'worker')).toMatchObject({ items: [{
      items: [{ title: 'Checking' }], reports: [{ content: 'Deployment ready' }], pendingQuestion: { question: 'Which branch?' },
    }] });
  });

  it('keeps reports on the task and skips a pending progress notification once input is needed', async () => {
    db.insert(agents).values({ id: 'agent', workspaceId, name: 'Coder', responsibility: '', model: '' }).run();
    db.insert(agentExecutions).values({ id: 'worker', workspaceId, agentId: 'agent', conversationId: executionId }).run();
    db.insert(auditLogs).values({ id: 'dispatch', workspaceId, action: 'chat_agent.dispatched', resource: 'worker', metadata: { conversationId: executionId } }).run();
    const channel = new ChatMessageChannelService(db);
    const source = { workspaceId, executionId: 'worker' };
    for (const input of [
      { format: 'result', payload: { text: 'Task result' } },
      { format: 'progress', payload: { items: [{ id: 'one', kind: 'task', title: 'Task progress', status: 'running' }] } },
      { format: 'question', payload: { question: 'Task question' } },
    ]) expect(await channel.send(source, input)).toMatchObject({ status: 'accepted' });

    expect((await get()).messages).toEqual([]);
    const [window] = db.select().from(chatSubmissions).all();
    expect(window.reference).toMatchObject({ taskProgress: { taskId: 'worker' } });
    expect(window.settled).toBe(true);
    const adapter = wechat();
    await adapter.service.deliver({ ...window, reference: { ...window.reference!, deliverAfter: new Date(0).toISOString() } as typeof window.reference });
    expect(adapter.texts).toEqual([]);
    expect(db.select().from(chatSubmissions).get()?.settled).toBe(true);
    const views = new ChatConversationsService(db, { getWorkspace: async () => ({ id: workspaceId }) } as never, { get } as never, {} as never);
    expect(await views.backgroundProgress({} as never, executionId, 'worker')).toMatchObject({ items: [{
      status: 'waiting_for_input', items: [{ title: 'Task progress' }], reports: [{ content: 'Task result' }], pendingQuestion: { question: 'Task question' },
    }] });
  });

  it('coalesces a burst, survives adapter restart, and suppresses repeated or obsolete steps', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      db.insert(agents).values({ id: 'coder', workspaceId, name: 'Coder', responsibility: '', model: 'model' }).run();
      db.insert(agentExecutions).values({ id: 'work', workspaceId, agentId: 'coder', conversationId: executionId, turnUserMessageId: 'first' }).run();
      db.insert(auditLogs).values({ id: 'binding', workspaceId, action: 'chat_agent.dispatched', resource: 'work', metadata: { conversationId: executionId } }).run();
      const reporting = new ChatMessageChannelService(db);
      const step = (progress: string) => reporting.send({ workspaceId, executionId: 'work' }, { format: 'progress',
        payload: { items: [{ id: 'step', kind: 'task', title: 'Review', status: 'running', progress, updatedAt: new Date().toISOString() }] } });
      const pending = () => db.select().from(chatSubmissions).where(eq(chatSubmissions.settled, false)).all();
      const clock = (ms: number) => vi.setSystemTime(Date.now() + ms);
      await step('Reading'); const [old] = pending();
      clock(5000); await step('Testing');
      const [latest] = pending(); expect(pending()).toHaveLength(1);
      const adapter = wechat();
      await adapter.service.deliver(old); await adapter.service.deliver(latest);
      expect(adapter.texts).toEqual([]);
      clock(5000); await adapter.service.deliver(latest);
      expect(adapter.texts).toEqual(['@Coder\nTesting']);
      expect(pending()).toEqual([]);
      const restarted = wechat();
      await restarted.service.deliver(latest);
      clock(1000); await step('Testing');
      expect(pending()).toEqual([]);
      await step('Packaging'); const [next] = pending();
      clock(58_000); await restarted.service.deliver(next);
      expect(restarted.texts).toEqual([]);
      clock(1000); await restarted.service.deliver(next);
      expect(restarted.texts).toEqual(['@Coder\nPackaging']);
      await step('Publishing');
      const [stale] = pending(); clock(60_000);
      db.update(agentExecutions).set({ turnUserMessageId: 'second' }).where(eq(agentExecutions.id, 'work')).run();
      await restarted.service.deliver(stale);
      expect(restarted.texts).toHaveLength(1);
      expect(pending()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each([['completed', null, '完成（无结果输出）'], ['failed', 'provider', '失败：provider'], ['cancelled', null, '已取消']] as const)('never settles a %s empty turn silently', async (status, errorCode, expected) => {
    db.update(agentExecutions).set({ status, errorCode }).where(eq(agentExecutions.id, executionId)).run();
    db.insert(chatSubmissions).values({ id: 'terminal', workspaceId, executionId, chatId: 'wx', message: '', target: { kind: 'conversation' }, reference: { kind: 'conversation', executionId, afterMessageId: null, afterSequence: 0 } }).run();
    const { service, texts } = wechat();
    await service.deliver(db.select().from(chatSubmissions).get()!);
    expect(texts.join('\n')).toContain(expected);
    expect(db.select().from(chatSubmissions).get()!.settled).toBe(true);
  });
});

describe('Chat question delivery ownership', () => {
  it('persists and delivers a Chat-owned question through WeChat', async () => {
    const channel = new ChatMessageChannelService(db);
    const abort = new AbortController();
    const reply = channel.askChat({ workspaceId, executionId }, { question: '继续实现吗？', options: ['继续', '停止'] }, 'ask-tool-call', abort.signal);
    try {
      await vi.waitFor(() => expect(db.select().from(chatSubmissions).all()).toHaveLength(1));
      const window = db.select().from(chatSubmissions).get()!;
      const wechatClient = wechat();
      await wechatClient.service.deliver(window);
      expect(wechatClient.texts.join('\n')).toContain('继续实现吗？');
      const question = (await get()).pendingQuestion!;
      channel.answer(workspaceId, executionId, question.id, '继续');
      expect(JSON.parse(await reply)).toMatchObject({ answer: '继续' });
      expect((await get()).pendingQuestion).toBeNull();
    } finally {
      abort.abort();
      await reply.catch(() => {});
    }
  });

  it('keeps native questions deliverable and permits an identical question in a later instance', async () => {
    db.update(agentExecutions).set({ status: 'waiting_for_input', pendingQuestion: { id: 'native', question: '继续吗？', options: [], createdAt: new Date().toISOString() } }).run();
    db.insert(chatSubmissions).values({ id: 'native-window', workspaceId, chatId: 'wx', executionId, message: 'native', target: { kind: 'conversation' }, reference: { kind: 'conversation', executionId, afterMessageId: null, afterSequence: 0 } }).run();
    const { service, texts } = wechat();
    await service.deliver(db.select().from(chatSubmissions).get()!);
    expect(texts).toHaveLength(1);
    db.update(agentExecutions).set({ pendingQuestion: { id: 'native-next', question: '继续吗？', options: [], createdAt: new Date().toISOString() } }).run();
    db.insert(chatSubmissions).values({ id: 'native-window-next', workspaceId, chatId: 'wx', executionId, message: 'next', target: { kind: 'conversation' }, reference: { kind: 'conversation', executionId, afterMessageId: null, afterSequence: 0 } }).run();
    await service.deliver(db.select().from(chatSubmissions).where(eq(chatSubmissions.id, 'native-window-next')).get()!);
    expect(texts).toHaveLength(2);
  });
});


describe('durable report window idempotency', () => {
  it('does not reopen a merged revision after it has been settled', () => {
    const open = (seq: number) => db.transaction((tx) => openConversationReportWindow(tx, workspaceId, executionId, [], 'message', undefined, seq));
    open(1); open(2);
    expect(db.select().from(chatSubmissions).all()).toHaveLength(1);
    db.update(chatSubmissions).set({ settled: true }).run();
    open(2); open(1);
    expect(db.select().from(chatSubmissions).all()).toHaveLength(1);
  });
  it('reuses the same committed revision after settlement, but admits a new progress revision', () => {
    const open = (seq: number) => db.transaction((tx) => openConversationReportWindow(tx, workspaceId, executionId, [], 'message', undefined, seq));
    open(1);
    db.update(chatSubmissions).set({ settled: true }).run();
    open(1);
    expect(db.select().from(chatSubmissions).all()).toHaveLength(1);
    open(2);
    expect(db.select().from(chatSubmissions).all()).toHaveLength(2);
  });
});
