import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { CHAT_AGENT_ID, type ChatConversation } from '@worklite/contracts';
import { agentExecutions, chatConversationSessions, chatSubmissions, createDb, externalChats, initializeDatabase, wechatEvents, workspaces, type Database } from '@worklite/db';
import type { WorkspaceService } from '../teams/teams.service';
import type { WorkspaceResourcesService } from '../teams/team-resources.service';
import type { AgentExecutionsService } from './agent-executions.service';
import { ChatConversationsService } from './chat-conversations.service';

const WORKSPACE_ID = 'workspace_personal';
const request = {} as Request;
let db: Database;
let service: ChatConversationsService;

beforeEach(async () => {
  db = createDb(':memory:');
  await initializeDatabase(db);
  const workspaces = { getWorkspace: async () => ({ id: WORKSPACE_ID, slug: 'personal', name: 'Personal' }) } as unknown as WorkspaceService;
  service = new ChatConversationsService(db, workspaces, {} as AgentExecutionsService, {} as WorkspaceResourcesService);
});

afterEach(() => db.$client.close());

const BASE = Date.parse('2026-10-01T00:00:00.000Z');

function seed() {
  // Ids mix case and separators so that localeCompare and binary order disagree.
  const prefixes = ['aex_', 'AEX-', 'aex-', 'Aex_'];
  for (let index = 0; index < 140; index += 1) {
    // Groups of up to 7 conversations share one updatedAt, so ties cross page boundaries.
    const at = new Date(BASE + Math.floor(index / 7) * 1000);
    const id = `${prefixes[index % prefixes.length]}${String(index).padStart(3, '0')}`;
    db.insert(agentExecutions).values({ id, workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID, status: index % 11 === 0 ? 'failed' : 'completed',
      displayMessages: [{ id: `m_${id}`, role: 'user', content: index % 5 === 0 ? `需要部署 ${index}` : `问题 ${index}`, createdAt: at.toISOString() }], createdAt: at, updatedAt: at }).run();
  }
  db.insert(externalChats).values([
    { id: 'oc_bound', workspaceId: WORKSPACE_ID, channel: 'wechat', externalId: 'oc_bound', userId: 'u1', executionId: 'aex_004', updatedAt: new Date(BASE) },
    { id: 'wechat:bound', workspaceId: WORKSPACE_ID, channel: 'wechat', externalId: 'wx_bound', userId: 'u2', executionId: 'AEX-005', updatedAt: new Date(BASE) },
    { id: 'oc_waiting', workspaceId: WORKSPACE_ID, channel: 'wechat', externalId: 'oc_waiting', userId: 'u3', updatedAt: new Date(BASE + 3000) },
    { id: 'wechat:waiting', workspaceId: WORKSPACE_ID, channel: 'wechat', externalId: 'wx_waiting', userId: 'u4', updatedAt: new Date(BASE + 9000) },
  ]).run();
  const target = { kind: 'conversation' as const };
  db.insert(chatSubmissions).values([
    { id: 'message:bound-1', workspaceId: WORKSPACE_ID, chatId: 'oc_bound', executionId: 'aex_004', message: 'hi', target, createdAt: new Date(BASE) },
    { id: 'message:bound-2', workspaceId: WORKSPACE_ID, chatId: 'wechat:bound', executionId: 'AEX-005', message: 'hi', target, createdAt: new Date(BASE) },
  ]).run();
  for (let index = 0; index < 12; index += 1) {
    const at = new Date(BASE + (index % 4) * 1000);
    db.insert(chatSubmissions).values({ id: `web_task_${index}`, workspaceId: WORKSPACE_ID, message: index % 3 === 0 ? `部署任务 ${index}` : `任务 ${index}`, target, reference: { kind: 'project_task', taskId: `t${index}` } as never, error: index === 2 ? 'boom' : null, createdAt: at, updatedAt: at }).run();
  }
  db.insert(wechatEvents).values([
    { id: 'message:om_1', chatId: 'oc_waiting', payload: { text: '等待中的部署问题' }, status: 'queued', createdAt: new Date(BASE + 2000) },
    ...Array.from({ length: 30 }, (_, index) => ({ id: `outbound:delivery:${index}:failed`, chatId: 'oc_waiting', payload: { direction: 'outbound', operation: 'message.send' }, status: 'failed' as const, error: 'rejected', createdAt: new Date(BASE + 2500 + index) })),
  ]).run();
  db.insert(wechatEvents).values([
    { id: 'message:wx_1', chatId: 'wechat:waiting', payload: { text: '微信消息' }, status: 'failed', createdAt: new Date(BASE + 8000) },
    { id: 'outbound:wx:1:done', chatId: 'wechat:waiting', payload: { direction: 'outbound', operation: 'message.send', text: '回复' }, status: 'done', createdAt: new Date(BASE + 8500) },
  ]).run();
}

async function walk(query: { search?: string }) {
  const pages: Array<{ items: ChatConversation[]; nextCursor: string | null }> = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await service.list(request, { ...query, cursor });
    pages.push(page);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return pages;
}

describe('ChatConversationsService.list paging', () => {
  it('does not persist or regenerate channel columns on conversation/session initialization', async () => {
    await initializeDatabase(db);
    for (const table of ['agent_executions', 'agent_runtime_sessions', 'agent_sub_sessions']) {
      const columns = (db.$client.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
      expect(columns.length).toBeGreaterThan(0);
      expect(columns.some((name) => /channel|wechat/.test(name))).toBe(false);
    }
  });

  it('pages all persisted conversations and tasks across tied timestamps without repeats', async () => {
    seed();
    const pages = await walk({});
    const ids = pages.flatMap((page) => page.items.map((item) => item.id));
    expect(ids).toHaveLength(140 + 12);
    expect(new Set(ids).size).toBe(ids.length);
    expect(pages.length).toBeGreaterThan(2);
  });

  it('returns only channel-free conversations and never exposes routes as conversations', async () => {
    seed();
    const items = (await walk({})).flatMap((page) => page.items);
    for (const item of items) expect(Object.keys(item).sort()).toEqual(['createdAt', 'executionId', 'id', ...(item.executionId ? ['state'] : []), 'status', 'title', 'updatedAt']);
    expect(items.map((item) => item.id)).toEqual(expect.arrayContaining(['aex_004', 'AEX-005']));
    expect(items.map((item) => item.id)).not.toEqual(expect.arrayContaining(['oc_waiting', 'wechat:waiting']));
    await expect(service.get(request, 'oc_bound')).rejects.toThrow('not found');
    await expect(service.recordPage(request, 'wechat:bound', 'receipts')).rejects.toThrow('not found');
  });

  it('reads conversation state only from its own workspace and defaults legacy rows to active', async () => {
    seed();
    db.insert(workspaces).values({ id: 'other', slug: 'other', name: 'Other' }).run();
    db.insert(chatConversationSessions).values([
      { id: 'aex-138', workspaceId: WORKSPACE_ID, state: 'terminated' },
      { id: 'Aex_139', workspaceId: 'other', state: 'terminated' },
    ]).run();

    const { items } = await service.list(request, {});
    expect(items.find((item) => item.id === 'aex-138')?.state).toBe('terminated');
    expect(items.find((item) => item.id === 'Aex_139')?.state).toBe('active');
    expect(items.find((item) => item.id === 'AEX-137')?.state).toBe('active');
  });

  it('searches persisted content without searching unbound channel inboxes', async () => {
    seed();
    const found = (await walk({ search: '部署' })).flatMap((page) => page.items.map((item) => item.id));
    expect(found).not.toContain('oc_waiting');
    expect(found).toContain('web_task_0');
    expect(found.length).toBe(28 + 4);
  });

  it('starts a page exactly at a cursor taken from inside a tie group', async () => {
    seed();
    const all = (await walk({})).flatMap((page) => page.items);
    for (const index of [3, 49, 50, 77, 101]) {
      const pivot = all[index];
      const cursor = Buffer.from(JSON.stringify({ updatedAt: pivot.updatedAt, id: pivot.id })).toString('base64url');
      const page = await service.list(request, { cursor });
      expect(page.items[0]?.id).toBe(all[index + 1]?.id);
    }
  });

  it('rejects malformed cursors', async () => {
    await expect(service.list(request, { channel: 'wechat' } as never)).rejects.toThrow('Unsupported conversation query field.');
    await expect(service.list(request, { cursor: 'nope' })).rejects.toThrow('Invalid conversation cursor.');
    const badDate = Buffer.from(JSON.stringify({ updatedAt: 'not-a-date', id: 'x' })).toString('base64url');
    await expect(service.list(request, { cursor: badDate })).rejects.toThrow('Invalid conversation cursor.');
  });
});
