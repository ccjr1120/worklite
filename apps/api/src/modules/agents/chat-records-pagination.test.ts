// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentExecutionEvents, agentExecutions, chatSubmissions, createDb, externalChats, initializeDatabase, wechatEvents, type Database } from '@worklite/db';
import { CHAT_AGENT_ID } from '@worklite/contracts';
import { ChatConversationsService } from './chat-conversations.service';

let db: Database;
let service: ChatConversationsService;
const request = {} as never;
beforeEach(async () => {
  db = createDb(':memory:');
  await initializeDatabase(db);
  service = new ChatConversationsService(db, { getWorkspace: async () => ({ id: 'workspace_personal' }) } as never, {} as never, {} as never);
  db.insert(agentExecutions).values({ id: 'chat', workspaceId: 'workspace_personal', agentId: CHAT_AGENT_ID, status: 'failed' }).run();
});
afterEach(() => db.$client.close());

describe('conversation record pages', () => {
  it('merges independent recipient receipts and paginates tied times without dropping rows', async () => {
    db.insert(externalChats).values([
      { id: 'wx', workspaceId: 'workspace_personal', channel: 'wechat', externalId: 'wx', userId: 'user', executionId: 'chat' },
      { id: 'fs', workspaceId: 'workspace_personal', channel: 'wechat', externalId: 'fs', userId: 'user', executionId: 'chat' },
    ]).run();
    for (let i = 0; i < 53; i++) {
      const row = { id: `receipt_${i}`, payload: { text: String(i) }, createdAt: new Date(1000) };
      db.insert(wechatEvents).values({ ...row, chatId: 'wx' }).run();
      db.insert(wechatEvents).values({ ...row, id: `other_receipt_${i}`, chatId: 'fs' }).run();
    }
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.recordPage(request, 'chat', 'receipts', cursor);
      ids.push(...page.items.map((row) => (row as { id: string }).id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(ids).toHaveLength(106);
    expect(new Set(ids).size).toBe(106);
    expect(ids).toContain('wechat:receipt_52');
    expect(ids).toContain('wechat:other_receipt_52');
  });

  it('reads 50 events per page in sequence order without repeats and retains only the latest snapshot', async () => {
    for (let sequence = 1; sequence <= 137; sequence++) db.insert(agentExecutionEvents).values({ executionId: 'chat', sequence, kind: sequence % 10 === 0 ? 'snapshot' : 'native_activity', data: { kind: 'native_activity', phase: 'model_start' } }).run();
    const all: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.recordPage(request, 'chat', 'events', cursor);
      expect(page.items.length).toBeLessThanOrEqual(50);
      all.push(...page.items.map((item) => (item as { sequence: number }).sequence));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(all).toEqual(Array.from({ length: 137 }, (_, i) => 137 - i).filter((n) => n % 10 !== 0 || n === 130));
  });

  it('pages equal-time submissions by id and does not repeat records when a newer one arrives', async () => {
    const at = new Date('2026-11-01T00:00:00Z');
    for (let i = 0; i < 108; i++) db.insert(chatSubmissions).values({ id: `web_${String(i).padStart(3, '0')}`, workspaceId: 'workspace_personal', executionId: 'chat', message: 'Hello', target: { kind: 'conversation' }, createdAt: at }).run();
    const first = await service.recordPage(request, 'chat', 'submissions');
    expect(first.items).toHaveLength(50);
    db.insert(chatSubmissions).values({ id: 'web_new', workspaceId: 'workspace_personal', executionId: 'chat', message: 'New', target: { kind: 'conversation' }, createdAt: new Date(at.getTime() + 1000) }).run();
    const second = await service.recordPage(request, 'chat', 'submissions', first.nextCursor!);
    const third = await service.recordPage(request, 'chat', 'submissions', second.nextCursor!);
    expect(third.items).toHaveLength(8);
    expect(third.nextCursor).toBeNull();
    const ids = [...first.items, ...second.items, ...third.items].map((row) => (row as { id: string }).id);
    expect(new Set(ids).size).toBe(108);
    expect(ids).not.toContain('web_new');
  });

  it('allows reading channel receipts beyond the old 500-row cap', async () => {
    db.insert(externalChats).values({ id: 'wx', workspaceId: 'workspace_personal', channel: 'wechat', externalId: 'wx', userId: 'user', executionId: 'chat' }).run();
    db.insert(chatSubmissions).values({ id: 'binding', workspaceId: 'workspace_personal', chatId: 'wx', executionId: 'chat', message: 'Hello', target: { kind: 'conversation' } }).run();
    for (let i = 0; i < 503; i++) db.insert(wechatEvents).values({ id: `receipt_${i}`, chatId: 'wx', payload: {}, createdAt: new Date(1000 + i) }).run();
    let count = 0; let cursor: string | undefined;
    do {
      const page = await service.recordPage(request, 'chat', 'receipts', cursor);
      count += page.items.length;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(count).toBe(503);
  });

  it('rejects invalid, cross-conversation and cross-section cursors and scopes access to the workspace', async () => {
    for (let sequence = 1; sequence <= 51; sequence++) db.insert(agentExecutionEvents).values({ executionId: 'chat', sequence, kind: 'native_activity', data: { kind: 'native_activity', phase: 'model_start' } }).run();
    const page = await service.recordPage(request, 'chat', 'events');
    await expect(service.recordPage(request, 'chat', 'events', 'garbage')).rejects.toThrow('Invalid record cursor');
    await expect(service.recordPage(request, 'other', 'events', page.nextCursor!)).rejects.toThrow('Invalid record cursor');
    await expect(service.recordPage(request, 'chat', 'receipts', page.nextCursor!)).rejects.toThrow('Invalid record cursor');
    await expect(service.recordPage(request, 'chat', 'wrong' as never)).rejects.toThrow('Invalid record section');
    const other = new ChatConversationsService(db, { getWorkspace: async () => ({ id: 'another_workspace' }) } as never, {} as never, {} as never);
    await expect(other.recordPage(request, 'chat', 'events')).rejects.toThrow('not found');
  });

  it('keeps the overview off full execution, submissions and event history', async () => {
    const overview = vi.fn(async () => ({ id: 'chat', agentId: CHAT_AGENT_ID, status: 'failed', phase: 'model', messages: [{ id: 'first', role: 'user', content: 'Goal' }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
    const get = vi.fn();
    const records = new ChatConversationsService(db, { getWorkspace: async () => ({ id: 'workspace_personal' }) } as never, { recordsOverview: overview, get } as never, {} as never);
    const result = await records.records(request, 'chat', true);
    expect(result).toMatchObject({ conversation: { title: 'Goal' }, execution: { messages: [], toolCalls: [] }, events: [], submissions: [], receipts: [], deliveries: [] });
    expect(overview).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
  });
});
