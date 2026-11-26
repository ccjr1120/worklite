import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { chatConversationSessions, agentExecutionColumns, createDb, initializeDatabase, agentExecutions, chatChannels, chatSubmissions, externalChats, type Database } from '@worklite/db';
import type { ChatProgressReport } from '@worklite/contracts';
import { AgentExecutionsService } from './agent-executions.service';
import type { HostNotificationsService } from '../notifications/host-notifications.service';

// A background progress report must leave a settled=false conversation submission so channel
// adapters such as WeChat redeliver it outside a brand-new user message.
const WORKSPACE_ID = 'workspace_personal';
const CHAT_AGENT_ID = 'agt_system_helper_chat';

const dbs: Database[] = [];

async function setup() {
  const db = createDb(':memory:');
  dbs.push(db);
  await initializeDatabase(db);
  db.update(chatChannels).set({ wechatEnabled: true, wechatStatus: 'connected' }).run();
  // Minimal stand-ins: the code paths under test never call these collaborators.
  const unused = {} as never;
  // schedule() fires the model turn in the background (fire-and-forget); these tests only assert
  // on the synchronous settlement-transaction side effect, so a rejecting getWorkspace is fine as
  // long as it is observed (avoids an unhandled-rejection warning from the untested background path).
  const workspaces = { getWorkspace: async () => { throw new Error('not exercised by this test'); } };
  // A stub sender keeps these tests from posting real host notifications when a snapshot publishes.
  const hostNotifications = { notify: () => {} } as unknown as HostNotificationsService;
  const service = new AgentExecutionsService(db, workspaces as never, unused, unused, unused, unused, unused, unused, unused, unused, hostNotifications, unused);
  return { db, service };
}

function insertExecution(db: Database, id: string, status: 'running' | 'completed' | 'failed' | 'cancelled' = 'completed') {
  db.insert(agentExecutions).values({ id, workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID, status }).run();
}

function bindWechatChat(db: Database, chatId: string, executionId: string) {
  db.insert(externalChats).values({ id: chatId, workspaceId: WORKSPACE_ID, channel: 'wechat', externalId: 'user-a', userId: 'user-a', contextToken: 'valid', executionId }).run();
  db.insert(chatConversationSessions).values({ id: executionId, workspaceId: WORKSPACE_ID, instanceId: 'wechat' }).onConflictDoUpdate({ target: chatConversationSessions.id, set: { instanceId: 'wechat' } }).run();
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.$client.close();
});

describe('AgentExecutionsService.reportActiveWorkProgress opens a conversation delivery window', () => {
  it('leaves a settled=false conversation submission a channel adapter can redeliver', async () => {
    const { db, service } = await setup();
    insertExecution(db, 'aex_3', 'completed');
    bindWechatChat(db, 'wechat:user-b', 'aex_3');
    const report: ChatProgressReport = { items: [{ kind: 'task', id: 'acall_3', title: '进度', status: 'running' }] };

    const result = await service.reportActiveWorkProgress(WORKSPACE_ID, 'aex_3', '[活跃工作进展提醒] ...', report);

    expect(result).toBe('reported');
    const rows = db.select().from(chatSubmissions).all() as Array<{ chatId: string | null; executionId: string | null; settled: boolean; reference: { kind: string } | null }>;
    const opened = rows.filter((row) => row.executionId === 'aex_3' && row.reference?.kind === 'conversation');
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every((row) => row.settled === false)).toBe(true);
    expect(opened.some((row) => row.chatId === 'wechat:user-b')).toBe(true);
  });

  it('writes progress while running without starting another turn', async () => {
    const { db, service } = await setup();
    insertExecution(db, 'aex_4', 'running');
    bindWechatChat(db, 'wechat:user-c', 'aex_4');
    const report: ChatProgressReport = { items: [{ kind: 'task', id: 'acall_4', title: '进度', status: 'running' }] };

    const result = await service.reportActiveWorkProgress(WORKSPACE_ID, 'aex_4', '[活跃工作进展提醒] ...', report);

    expect(result).toBe('reported');
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'aex_4')).get()!.status).toBe('running');
    const rows = db.select().from(chatSubmissions).all();
    expect(rows).toHaveLength(1);
  });
});
