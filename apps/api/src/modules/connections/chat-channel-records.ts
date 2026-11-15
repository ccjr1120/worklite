import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { externalChats, wechatEvents, chatSubmissions, type Database } from '@worklite/db';
import type { ChatConversationRecords, ChatSubmissionView } from '@worklite/contracts';

/** Resolve diagnostics from channel-owned routes and immutable delivery submissions. */
function routes(workspaceId: string, executionId: string): SQL {
  return sql`select id from external_chats where workspace_id = ${workspaceId} and
    (execution_id = ${executionId} or id in
      (select chat_id from chat_submissions where workspace_id = ${workspaceId} and execution_id = ${executionId}))`;
}

function receiptsQuery(workspaceId: string, executionId: string, pending: boolean): SQL {
  const chatIds = routes(workspaceId, executionId);
  return sql`select 'wechat:' || id as id,
    payload, status, error, created_at from ${wechatEvents} where chat_id in (${chatIds})
    ${pending ? sql`and status in ('queued', 'failed') and id not like 'outbound:%'
      and json_extract(payload, '$.direction') is null and json_type(payload, '$.text') = 'text'
      and json_extract(payload, '$.action') is null` : sql``}`;
}

export function channelReceipts(db: Database, workspaceId: string, executionId: string, options: { pending?: boolean; limit?: number; before?: { at: number; id: string } } = {}): ChatConversationRecords['receipts'] {
  const rows = db.all<{ id: string; payload: string; status: 'queued' | 'done' | 'failed'; error: string | null; created_at: number }>(sql`
    select * from (${receiptsQuery(workspaceId, executionId, options.pending === true)})
    ${options.before ? sql`where created_at < ${options.before.at} or (created_at = ${options.before.at} and id < ${options.before.id})` : sql``}
    order by created_at desc, id desc ${options.limit === undefined ? sql`` : sql`limit ${options.limit}`}`);
  return rows.map(({ created_at, payload, ...row }) => ({ ...row, payload: JSON.parse(payload), createdAt: new Date(created_at).toISOString() }));
}

export function channelReceiptCount(db: Database, workspaceId: string, executionId: string): number {
  return db.get<{ count: number }>(sql`select count(*) as count from (${receiptsQuery(workspaceId, executionId, false)})`)!.count;
}

/** Origin is a fact of each submission, never a property inferred for a conversation. */
export function submissionViews(db: Database, workspaceId: string, rows: Array<typeof chatSubmissions.$inferSelect>): ChatSubmissionView[] {
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const inbound = new Map<string, string>();
  for (const [channel, table] of [['wechat', wechatEvents]] as const) {
    for (const event of db.select({ id: table.id, chatId: table.chatId }).from(table).innerJoin(externalChats, eq(table.chatId, externalChats.id))
      .where(and(eq(externalChats.workspaceId, workspaceId), eq(externalChats.channel, channel), inArray(table.id, ids),
        sql`${table.id} not like 'outbound:%'`, sql`json_extract(${table.payload}, '$.direction') is null`)).all()) inbound.set(`${event.chatId}:${event.id}`, channel);
  }
  return rows.map(({ id, executionId, chatId, message, reference, outputMessageId, settled, error, createdAt, updatedAt }) => ({
    id, origin: chatId === null ? 'web' : inbound.get(`${chatId}:${id}`) ?? 'agent', executionId, message, reference, outputMessageId, settled, error,
    createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString(),
  }));
}
