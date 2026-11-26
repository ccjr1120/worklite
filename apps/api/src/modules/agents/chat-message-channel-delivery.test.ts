import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_AGENT_ID, type AgentExecutionView, type AgentExecutionEvent } from '@worklite/contracts';
import { createDb, initializeDatabase, agents, agentExecutions, agentExecutionColumns, auditLogs, appendExecutionMessages, executionUpdates, chatChannels, chatConversationSessions, chatSubmissions, externalChats, type Database } from '@worklite/db';
import { eq } from 'drizzle-orm';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { ChatConversationsService } from './chat-conversations.service';
import { openConversationReportWindow } from '../connections/chat-channel-routing';
import { WechatService } from '../connections/wechat/wechat.service';

let db: Database;
const workspaceId = 'workspace_personal';
const executionId = 'chat';
const report = { items: [{ kind: 'agent' as const, id: 'worker', title: 'Agent', status: 'running', stage: '验证', progress: '类型检查通过' }] };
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

  it('saves, pushes and delivers one canonical reply without any conversation channel fields', async () => {
    const channel = new ChatMessageChannelService(db);
    const pushed: AgentExecutionEvent[] = [];
    channel.subscribe((event) => pushed.push(event));
    const input = { format: 'note', payload: { text: '统一回复，所有渲染端共享。' } };
    const receipt = await channel.send({ workspaceId, executionId }, input);
    expect(receipt.status).toBe('accepted');
    const views = new ChatConversationsService(db, { getWorkspace: async () => ({ id: workspaceId }) } as never, { get } as never, {} as never);
    const view = await views.get({} as never, executionId);
    expect(Object.keys(view).sort()).toEqual(['conversation', 'execution', 'pendingReceipts', 'submissions']);
    expect(Object.keys(view.conversation).sort()).toEqual(['createdAt', 'executionId', 'id', 'state', 'status', 'title', 'updatedAt']);
    expect(view.execution!.messages).toHaveLength(1);
    expect(view.execution!.messages[0].content).toBe(input.payload.text);
    expect(pushed).toHaveLength(1);
    expect(pushed[0].data).toMatchObject({ kind: 'agent_message', messageId: receipt.messageId, content: input.payload.text });
    const windows = db.select().from(chatSubmissions).all();
    expect(windows.map((row) => row.chatId).sort()).toEqual(['wx']);
    const failed = wechat();
    Object.assign(failed.service, { fetchImpl: async () => { throw new Error('network offline'); } });
    await expect(failed.service.deliver(windows.find((row) => row.chatId === 'wx')!)).rejects.toThrow();
    expect(db.select().from(chatSubmissions).where(eq(chatSubmissions.chatId, 'wx')).get()!.settled).toBe(false);
    expect((await views.get({} as never, executionId)).execution!.messages).toEqual(view.execution!.messages);
    const restored = wechat();
    await restored.service.deliver(db.select().from(chatSubmissions).where(eq(chatSubmissions.chatId, 'wx')).get()!);
    expect(restored.texts.join('\n')).toContain(input.payload.text);
    expect(db.select().from(chatSubmissions).where(eq(chatSubmissions.chatId, 'wx')).get()!.settled).toBe(true);
    expect(await channel.send({ workspaceId, executionId }, input)).toEqual(receipt);
    expect(pushed).toHaveLength(1);
    expect((await get()).messages).toHaveLength(1);
  });

  it('keeps Web output in Web even with a stale WeChat route and durable delivery window', async () => {
    db.insert(chatConversationSessions).values({ id: executionId, workspaceId, instanceId: 'web' }).onConflictDoUpdate({ target: chatConversationSessions.id, set: { instanceId: 'web' } }).run();
    const channel = new ChatMessageChannelService(db);
    const receipt = await channel.send({ workspaceId, executionId }, { format: 'note', payload: { text: 'Web only' } });
    expect(receipt.status).toBe('accepted');
    expect(db.select().from(chatSubmissions).all()).toEqual([]);
    db.insert(chatSubmissions).values({ id: 'stale-window', workspaceId, chatId: 'wx', executionId, message: '', target: { kind: 'conversation' },
      reference: { kind: 'conversation', executionId, afterMessageId: null, afterSequence: 0, dispatchNotice: 'Web only' } }).run();
    const { service, texts } = wechat();
    await service.deliver(db.select().from(chatSubmissions).get()!);
    expect(texts).toEqual([]);
    const views = new ChatConversationsService(db, { getWorkspace: async () => ({ id: workspaceId }) } as never, { get } as never, {} as never);
    expect((await views.get({} as never, executionId)).execution!.messages.map((message) => message.content)).toEqual(['Web only']);
  });

  it('exposes WeChat input, replies and attachment references in Web without copying messages or routes', async () => {
    db.insert(chatConversationSessions).values({ id: executionId, workspaceId, instanceId: 'wechat' }).onConflictDoUpdate({ target: chatConversationSessions.id, set: { instanceId: 'wechat' } }).run();
    db.update(agentExecutions).set({ displayMessages: [{ id: 'wechat-input', role: 'user', content: '微信问题', createdAt: new Date().toISOString() }] }).run();
    const channel = new ChatMessageChannelService(db);
    await channel.send({ workspaceId, executionId }, { format: 'note', payload: { text: '微信回复\n![图片](/api/chat/attachments/image/content)' } });
    const views = new ChatConversationsService(db, { getWorkspace: async () => ({ id: workspaceId }) } as never, { get } as never, {} as never);
    expect((await views.list({} as never, {})).items.map((item) => item.id)).toContain(executionId);
    const first = await views.get({} as never, executionId);
    const second = await views.get({} as never, executionId);
    expect(second.execution!.messages).toEqual(first.execution!.messages);
    expect(first.execution!.messages.map((message) => message.content)).toEqual(['微信问题', '微信回复\n![图片](/api/chat/attachments/image/content)']);
    expect(db.select().from(externalChats).all()).toHaveLength(1);
    expect(db.select().from(chatSubmissions).all()).toHaveLength(1);
  });

  it('delivers a Coder result and the following native Chat reply exactly once', async () => {
    db.insert(chatConversationSessions).values({ id: executionId, workspaceId, instanceId: 'wechat' }).onConflictDoUpdate({ target: chatConversationSessions.id, set: { instanceId: 'wechat' } }).run();
    const append = (id: string, role: 'user' | 'assistant', content: string) => appendExecutionMessages(executionId, 'display', [{ id, role, content, createdAt: new Date().toISOString() }]);
    db.update(agentExecutions).set(executionUpdates(executionId, { displayMessages: append('user-input', 'user', '微信问题') })).run();
    db.insert(chatSubmissions).values({ id: 'incoming', workspaceId, chatId: 'wx', executionId, message: '微信问题', target: { kind: 'conversation' },
      reference: { kind: 'conversation', executionId, afterMessageId: null, afterSequence: 0 } }).run();
    db.insert(agents).values({ id: 'coder', workspaceId, name: 'Coder', systemPrompt: 'Coder', responsibility: 'Investigate', model: '' }).run();
    db.insert(agentExecutions).values({ id: 'coder-execution', workspaceId, agentId: 'coder', conversationId: executionId, status: 'running' }).run();
    db.insert(auditLogs).values({ id: 'coder-binding', workspaceId, resource: 'coder-execution', action: 'chat_agent.dispatched', metadata: { conversationId: executionId } }).run();
    const channel = new ChatMessageChannelService(db);
    const receipt = await channel.send({ workspaceId, executionId: 'coder-execution' }, { format: 'result', payload: { text: 'Coder 报告' } });
    expect(receipt.status).toBe('accepted');

    const load = async (): Promise<AgentExecutionView> => ({ ...await get(), conversationStatus: 'running' });
    const { service, texts } = wechat(load);
    const originalWindows = db.select().from(chatSubmissions).all();
    for (const submission of originalWindows) await service.deliver(submission);
    expect(texts).toEqual(['@Coder\nCoder 报告']);
    expect(db.select().from(chatSubmissions).where(eq(chatSubmissions.id, 'incoming')).get()?.settled).toBe(false);

    db.update(agentExecutions).set(executionUpdates(executionId, { status: 'completed', displayMessages: append('chat-reply', 'assistant', 'Chat 正文') }))
      .where(eq(agentExecutions.id, executionId)).run();
    const restarted = wechat(load);
    for (const submission of originalWindows) await restarted.service.deliver(submission);
    expect(restarted.texts).toEqual(['Chat 正文']);
    expect(db.select().from(chatSubmissions).all().every((submission) => submission.settled)).toBe(true);
    const replayed = wechat(load);
    for (const submission of originalWindows) await replayed.service.deliver(submission);
    expect(replayed.texts).toEqual([]);

    const views = new ChatConversationsService(db, { getWorkspace: async () => ({ id: workspaceId }) } as never, { get: load } as never, {} as never);
    expect((await views.get({} as never, executionId)).execution?.messages.map((message) => message.content)).toEqual(['微信问题', 'Coder 报告', 'Chat 正文']);
  });

  it('sends only the delivered result when the turn also saved model text', async () => {
    db.insert(chatSubmissions).values({ id: 'legacy-input', workspaceId, chatId: 'wx', executionId, message: 'Question', target: { kind: 'conversation' },
      reference: { kind: 'conversation', executionId, afterMessageId: null, afterSequence: 0 } }).run();
    const channel = new ChatMessageChannelService(db);
    expect(await channel.send({ workspaceId, executionId, agentName: 'Chat' }, { format: 'result', payload: { text: 'Legacy result' } }))
      .toMatchObject({ status: 'accepted' });
    db.update(agentExecutions).set(executionUpdates(executionId, { status: 'completed', displayMessages: appendExecutionMessages(executionId, 'display', [
      { id: 'legacy-echo', role: 'assistant', content: 'Old model text', createdAt: new Date().toISOString() },
    ]) })).where(eq(agentExecutions.id, executionId)).run();
    const { service, texts } = wechat();
    for (const submission of db.select().from(chatSubmissions).all()) await service.deliver(submission);
    expect(texts).toEqual(['@Chat\nLegacy result']);
    expect(db.select().from(chatSubmissions).all().every((submission) => submission.settled)).toBe(true);
  });

  it('stores one long reply and lets only the WeChat renderer split its transport messages', async () => {
    const text = '渠道无关正文。'.repeat(400) + '\n结尾必须保留';
    const channel = new ChatMessageChannelService(db);
    expect(await channel.send({ workspaceId, executionId }, { format: 'note', payload: { text } })).toMatchObject({ status: 'accepted' });
    const messages = (await get()).messages;
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe(text);
    const { service, texts } = wechat();
    await service.deliver(db.select().from(chatSubmissions).get()!);
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.every((part) => Buffer.byteLength(part) <= 3500)).toBe(true);
    expect(texts.join('')).toContain('结尾必须保留');
    expect((await get()).messages).toEqual(messages);
  });

  it('renders every structured progress item instead of folding to a channel budget', async () => {
    const items = Array.from({ length: 30 }, (_, i) => ({ ...report.items[0], id: String(i), title: `Agent-${i}`, progress: '完整进展'.repeat(25) }));
    const channel = new ChatMessageChannelService(db);
    await channel.send({ workspaceId, executionId }, { format: 'progress', payload: { items } });
    expect((await get()).messages[0].progressReport?.items).toHaveLength(30);
    const { service, texts } = wechat();
    await service.deliver(db.select().from(chatSubmissions).get()!);
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.join('\n')).toContain('@Agent-29');
    expect(texts.join('\n')).not.toContain('…另有');
  });

  it('sends items as WeChat text, ignores model prose and deduplicates a retried window', async () => {
    const channel = new ChatMessageChannelService(db);
    await channel.send({ workspaceId, executionId }, { format: 'progress', payload: { ...report, text: '一切顺利的模型自述' }, dedupeKey: 'p' });
    const { service, texts } = wechat();
    const submission = db.select().from(chatSubmissions).get()!;
    await service.deliver(submission);
    const refreshed = db.select().from(chatSubmissions).get()!;
    await service.deliver(refreshed);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('@Agent 执行中 — 阶段 验证 — 类型检查通过');
    expect(texts[0]).not.toContain('模型自述'); expect(Buffer.byteLength(texts[0])).toBeLessThanOrEqual(3500);
    expect(refreshed.settled).toBe(true);
  });
  it('retains a merged summary that arrives while the previous revision is sending', async () => {
    const channel = new ChatMessageChannelService(db);
    await channel.send({ workspaceId, executionId }, { format: 'progress', payload: report });
    const { service, texts } = wechat();
    const original = (service as unknown as { fetchImpl: (url: string, init?: RequestInit) => Promise<unknown> }).fetchImpl;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let delayed = false;
    Object.assign(service, { fetchImpl: async (url: string, init?: RequestInit) => {
      const result = await original(url, init);
      if (url.includes('sendmessage') && !delayed) { delayed = true; await pending; }
      return result;
    } });
    const sending = service.deliver(db.select().from(chatSubmissions).get()!);
    await vi.waitFor(() => expect(texts).toHaveLength(1));
    await channel.send({ workspaceId, executionId }, { format: 'progress', payload: { items: [{ ...report.items[0], progress: '新的验证结果' }] } });
    release(); await sending;
    const window = db.select().from(chatSubmissions).get()!;
    expect(window.settled).toBe(false);
    expect(window.reference).toMatchObject({ agentMessageSeq: 2, deliverAfter: expect.any(String) });
    if (window.reference?.kind !== 'conversation') throw new Error('Missing conversation window');
    const ready = { ...window, reference: { ...window.reference, deliverAfter: new Date(0).toISOString() } };
    db.update(chatSubmissions).set({ reference: ready.reference }).where(eq(chatSubmissions.id, window.id)).run();
    await service.deliver(ready);
    expect(texts).toHaveLength(2); expect(texts[1]).toContain('新的验证结果');
    expect(db.select().from(chatSubmissions).get()!.settled).toBe(true);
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

describe('Agent question delivery ownership', () => {
  it('persists one question and sends it once across original, duplicate reports and restarts', async () => {
    db.insert(chatSubmissions).values({ id: 'original', workspaceId, chatId: 'wx', executionId, message: 'question task', target: { kind: 'conversation' }, reference: { kind: 'conversation', executionId, afterMessageId: null, afterSequence: 0 } }).run();
    const channel = new ChatMessageChannelService(db);
    const input = { format: 'question', payload: { question: '继续实现吗？', options: ['继续', '停止'] }, dedupeKey: 'question-one' };
    const receipt = await channel.send({ workspaceId, executionId }, input);
    const restartedChannel = new ChatMessageChannelService(db);
    expect(await restartedChannel.send({ workspaceId, executionId }, input)).toEqual(receipt);
    expect((await get()).messages).toHaveLength(1);
    const original = db.select().from(chatSubmissions).where(eq(chatSubmissions.id, 'original')).get()!;
    const reportWindow = db.select().from(chatSubmissions).all().find((row) => row.id !== 'original')!;
    const { service, texts } = wechat();
    await service.deliver(original);
    expect(texts).toHaveLength(0);
    const legacy = { ...reportWindow, id: 'legacy-duplicate' };
    db.insert(chatSubmissions).values(legacy).run();
    await Promise.all([service.deliver(reportWindow), service.deliver(legacy)]);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('继续实现吗？');
    // A new service shares persisted question receipts, even for another old report window.
    const retryWindow = { ...reportWindow, id: 'legacy-after-restart', settled: false };
    db.insert(chatSubmissions).values(retryWindow).run();
    const restarted = wechat();
    await restarted.service.deliver(retryWindow);
    expect(restarted.texts).toHaveLength(0);
    // Answering does not turn the original window into an extra empty completion message.
    db.update(agentExecutions).set({ status: 'completed', pendingQuestion: null }).where(eq(agentExecutions.id, executionId)).run();
    await service.deliver(original);
    expect(texts).toHaveLength(1);
    expect(db.select().from(chatSubmissions).where(eq(chatSubmissions.id, 'original')).get()!.settled).toBe(true);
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
