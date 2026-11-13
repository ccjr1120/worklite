import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_AGENT_ID, chatProgressText, type AgentExecutionView } from '@worklite/contracts';
import { createDb, initializeDatabase, agentExecutions, agentExecutionColumns, chatChannels, chatSubmissions, externalChats, type Database } from '@worklite/db';
import { eq } from 'drizzle-orm';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { WechatService } from '../connections/wechat/wechat.service';
import { FeishuService } from '../connections/feishu/feishu.service';
import type { SavedCard } from '../connections/feishu/feishu-cards';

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
  db.update(chatChannels).set({ wechatEnabled: true, wechatStatus: 'connected', feishuEnabled: true, feishuStatus: 'connected' }).run();
  db.insert(agentExecutions).values({ id: executionId, workspaceId, agentId: CHAT_AGENT_ID, status: 'running' }).run();
  db.insert(externalChats).values({ id: 'wx', workspaceId, channel: 'wechat', externalId: 'u', userId: 'u', contextToken: 'valid', executionId }).run();
});
afterEach(() => db.$client.close());
function wechat() {
  const texts: string[] = [];
  const service = new WechatService(db, {} as never, {} as never, { get } as never, {} as never, {} as never, {} as never);
  Object.assign(service, { baseUrl: 'https://ilink.example', token: 'fake', fetchImpl: async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.includes('sendmessage')) texts.push(body.msg.item_list[0].text_item.text);
    return { ok: true, status: 200, text: async () => '{"ret":0}' };
  } });
  return { service: service as unknown as { deliver: (submission: typeof chatSubmissions.$inferSelect) => Promise<void> }, texts };
}

describe('structured delivery windows', () => {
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
  it('renders Feishu progress from the same fields and preserves pending-question buttons', async () => {
    const channel = new ChatMessageChannelService(db);
    await channel.send({ workspaceId, executionId }, { format: 'progress', payload: { ...report, text: '不应出现在卡片' } });
    const delivered: SavedCard[] = [];
    const service = new FeishuService(db, {} as never, {} as never, { get } as never, {} as never, {} as never, {} as never, {} as never);
    Object.assign(service, { deliverCard: async (_submission: unknown, _slot: unknown, saved: SavedCard) => { delivered.push(saved); } });
    const deliver = (value: typeof chatSubmissions.$inferSelect) => (service as unknown as { deliver: (value: typeof chatSubmissions.$inferSelect) => Promise<void> }).deliver(value);
    await deliver(db.select().from(chatSubmissions).get()!);
    expect(delivered[0].content).toBe(chatProgressText(report, (await get()).messages[0].createdAt));
    expect(delivered[0].content).not.toContain('不应出现在卡片');
    await channel.send({ workspaceId, executionId }, { format: 'question', payload: { question: '选择？', options: ['A', 'B'] } });
    const windows = db.select().from(chatSubmissions).all();
    await deliver(windows[1]);
    expect(Object.values(delivered[1].actions)).toContainEqual({ kind: 'agent_answer', executionId, questionId: (await get()).pendingQuestion!.id, answer: 'A' });
  });
});
