import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHAT_AGENT_ID } from '@worklite/contracts';
import { agentExecutions, auditLogs, chatConversationSessions, chatSubmissions, createDb, externalChats, initializeDatabase, workspaces, type Database } from '@worklite/db';
import { conversationChannelBindings, queueAgentDispatch, queueAuthorizationNotice } from './chat-channel-routing';

let db: Database;
const workspaceId = 'workspace_personal';
beforeEach(async () => {
  db = createDb(':memory:');
  await initializeDatabase(db);
  db.insert(workspaces).values({ id: 'foreign', slug: 'foreign', name: 'Foreign' }).run();
  db.insert(agentExecutions).values({ id: 'conversation', workspaceId, agentId: CHAT_AGENT_ID }).run();
  db.insert(externalChats).values([
    { id: 'wx1', workspaceId, channel: 'wechat', externalId: 'u1', userId: 'u1', executionId: 'conversation' },
    { id: 'wx2', workspaceId, channel: 'wechat', externalId: 'u2', userId: 'u2', executionId: 'conversation' },
    { id: 'foreign-wx', workspaceId: 'foreign', channel: 'wechat', externalId: 'u4', userId: 'u4', executionId: 'conversation' },
  ]).run();
  db.insert(chatConversationSessions).values({ id: 'conversation', workspaceId, instanceId: 'wechat' }).run();
});
afterEach(() => db.$client.close());

describe('independent channel bindings', () => {
  it('resolves every workspace route without exposing credentials or reply contexts', () => {
    expect(conversationChannelBindings(db, workspaceId, 'conversation')).toEqual([
      { id: 'wx1', workspaceId, conversationId: 'conversation', channel: 'wechat', externalId: 'u1' },
      { id: 'wx2', workspaceId, conversationId: 'conversation', channel: 'wechat', externalId: 'u2' },
    ]);
  });

  it('fans out presentation notices once per eligible binding with one key per recipient', () => {
    const queue = () => db.transaction((tx) => queueAgentDispatch(tx, workspaceId, 'conversation', 'call', 'Agent', 'Task'));
    queue(); queue();
    const rows = db.select().from(chatSubmissions).all();
    expect(rows.map((row) => row.chatId).sort()).toEqual(['wx1', 'wx2']);
    expect(rows.map((row) => row.id).sort()).toEqual(['dispatch_call:wx1', 'dispatch_call:wx2']);
    expect(rows.every((row) => row.reference?.kind === 'conversation' && row.reference.dispatchNotice === '已派 @Agent：Task，正在执行')).toBe(true);
  });

  it('rolls all routes back with the acceptance transaction', () => {
    expect(() => db.transaction((tx) => {
      queueAgentDispatch(tx, workspaceId, 'conversation', 'call', 'Agent', 'Task');
      throw new Error('acceptance failed');
    })).toThrow('acceptance failed');
    expect(db.select().from(chatSubmissions).all()).toEqual([]);
  });

  it('deduplicates Chat-owned authorization notices and keeps task authorizations private', () => {
    db.insert(auditLogs).values({ id: 'origin', workspaceId, action: 'chat_agent.dispatched', resource: 'worker', metadata: { conversationId: 'conversation' } }).run();
    const delivery = { id: 'action', qrCode: null, expiresAt: null, scanUrl: 'https://example.com', markdown: 'Authorization' };
    expect(queueAuthorizationNotice(db, workspaceId, 'worker', delivery)).toBe(false);
    expect(db.select().from(chatSubmissions).all()).toEqual([]);
    expect(queueAuthorizationNotice(db, workspaceId, 'conversation', delivery)).toBe(true);
    expect(queueAuthorizationNotice(db, workspaceId, 'conversation', delivery)).toBe(true);
    expect(db.select().from(chatSubmissions).all().map((row) => row.chatId).sort()).toEqual(['wx1', 'wx2']);
    expect(queueAuthorizationNotice(db, workspaceId, 'unbound', delivery)).toBe(false);
  });
});
