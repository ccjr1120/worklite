import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { and, desc, eq, inArray, ne, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { CHAT_AGENT_ID, type ChatAgentBackgroundTask, type ChatBackgroundTask, type ChatTurnBackgroundTask, type AgentToolCallView } from '@worklite/contracts';
import { displayMessagesColumn, agentExecutions, agents, auditLogs, chatBackgroundTasks, type Database } from '@worklite/db';

type Reader = Pick<Database, 'select'>;
type AgentTaskReader = Pick<Database, 'selectDistinct'>;
type Store = Pick<Database, 'select' | 'insert' | 'update' | 'transaction'>;
type Task = typeof chatBackgroundTasks.$inferSelect;
const terminal = (status: string) => ['completed', 'failed', 'cancelled'].includes(status);

export function latestChatBackgroundTask(db: Reader, workspaceId: string, executionId: string): ChatTurnBackgroundTask | undefined {
  const row = db.select().from(chatBackgroundTasks).where(and(eq(chatBackgroundTasks.workspaceId, workspaceId), eq(chatBackgroundTasks.executionId, executionId)))
    .orderBy(desc(sql`${chatBackgroundTasks}.rowid`)).get();
  return row ? chatBackgroundTaskView(row) : undefined;
}

/** Admission and checkpoints share the execution transaction. The conversation remains the
 * context store; a job owns its own identity, start time and immutable terminal outcome.
 * Answers/steering continue an active job. Explicit retries and new turns create a new job.
 */
export function checkpointChatBackgroundTask(db: Store, workspaceId: string, executionId: string, started = false): ChatTurnBackgroundTask | undefined {
  return db.transaction((tx) => {
    const execution = tx.select({ agentId: agentExecutions.agentId, status: agentExecutions.status, phase: agentExecutions.phase, errorCode: agentExecutions.errorCode, error: agentExecutions.error }).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, executionId))).get();
    if (!execution || execution.agentId !== CHAT_AGENT_ID) return undefined;
    const prior = tx.select().from(chatBackgroundTasks).where(and(eq(chatBackgroundTasks.workspaceId, workspaceId), eq(chatBackgroundTasks.executionId, executionId)))
      .orderBy(desc(sql`${chatBackgroundTasks}.rowid`)).get();
    const now = new Date();
    if (!prior || terminal(prior.status)) {
      // Empty conversations and questions owned by another Agent are not Chat jobs.
      if (execution.status !== 'running') return prior ? chatBackgroundTaskView(prior) : undefined;
      const messages = tx.select({ messages: displayMessagesColumn }).from(agentExecutions).where(eq(agentExecutions.id, executionId)).get()!.messages;
      const userMessageId = messages.filter((message) => message.role === 'user').at(-1)?.id;
      if (!userMessageId) return undefined;
      const row = tx.insert(chatBackgroundTasks).values({ id: `cbt_${randomUUID()}`, workspaceId, executionId, userMessageId,
        status: started ? 'running' : 'queued', phase: execution.phase, createdAt: now, updatedAt: now, startedAt: started ? now : null }).returning().get()!;
      return chatBackgroundTaskView(row);
    }
    const status = execution.status === 'running' && prior.status === 'queued' && !started ? 'queued' : execution.status;
    const startedAt = prior.startedAt ?? (started ? now : null);
    if (prior.status === status && prior.phase === execution.phase && prior.errorCode === execution.errorCode && prior.error === execution.error && prior.startedAt === startedAt) return chatBackgroundTaskView(prior);
    const row = tx.update(chatBackgroundTasks).set({ status, phase: execution.phase, errorCode: execution.errorCode, error: execution.error,
      startedAt, finishedAt: terminal(status) ? now : null, updatedAt: now }).where(eq(chatBackgroundTasks.id, prior.id)).returning().get()!;
    return chatBackgroundTaskView(row);
  }, { behavior: 'immediate' });
}

function chatBackgroundTaskView(row: Task): ChatTurnBackgroundTask {
  return { kind: 'chat', id: row.id, executionId: row.executionId, userMessageId: row.userMessageId, status: row.status, phase: row.phase,
    errorCode: row.errorCode, error: row.error, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null, finishedAt: row.finishedAt?.toISOString() ?? null };
}

const agentConversationId = sql<string>`coalesce(${agentExecutions.conversationId}, json_extract(${auditLogs.metadata}, '$.conversationId'))`;
const agentRowId = sql<number>`${agentExecutions}.rowid`;
const turnRowId = sql<number>`${chatBackgroundTasks}.rowid`;

const agentTaskBinding = and(eq(auditLogs.action, 'chat_agent.dispatched'), eq(auditLogs.workspaceId, agentExecutions.workspaceId), eq(auditLogs.resource, agentExecutions.id));

function chatAgentTaskRows(db: AgentTaskReader, workspaceId: string, ...filters: (SQL | undefined)[]) {
  // The execution is the task and owns its current state. Older bindings may only
  // carry the conversation in the audit record.
  return db.selectDistinct({
    id: agentExecutions.id, rowid: agentRowId, conversationId: agentConversationId, agentId: agentExecutions.agentId,
    status: agentExecutions.status, phase: agentExecutions.phase, errorCode: agentExecutions.errorCode, error: agentExecutions.error,
    createdAt: agentExecutions.createdAt, updatedAt: agentExecutions.updatedAt,
  }).from(auditLogs).innerJoin(agentExecutions, agentTaskBinding)
    .where(and(eq(auditLogs.workspaceId, workspaceId), ne(agentExecutions.agentId, CHAT_AGENT_ID), ...filters));
}

function chatAgentTaskView(row: ReturnType<ReturnType<typeof chatAgentTaskRows>['all']>[number]): ChatAgentBackgroundTask {
  return { kind: 'agent', id: row.id, executionId: row.id, conversationId: row.conversationId, agentId: row.agentId,
    status: row.status, phase: row.phase, errorCode: row.errorCode, error: row.error,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), startedAt: row.createdAt.toISOString(),
    finishedAt: terminal(row.status) ? row.updatedAt.toISOString() : null };
}

export function findChatAgentBackgroundTask(db: AgentTaskReader, workspaceId: string, executionId: string): ChatAgentBackgroundTask | undefined {
  const row = chatAgentTaskRows(db, workspaceId, eq(agentExecutions.id, executionId))
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id)).get();
  return typeof row?.conversationId === 'string' ? chatAgentTaskView(row) : undefined;
}

export function transferredChatAgentFailures(db: AgentTaskReader, workspaceId: string, conversationId: string): NonNullable<AgentToolCallView['agentInvocation']>[] {
  return db.selectDistinct({
    agentId: agentExecutions.agentId, agentName: agents.name,
    runId: sql<string>`coalesce(json_extract(${auditLogs.metadata}, '$.invocationId'), ${agentExecutions.id})`,
    task: sql<string>`coalesce(json_extract(${displayMessagesColumn}, '$[0].content'), '')`,
    status: agentExecutions.status, error: agentExecutions.error,
  }).from(auditLogs).innerJoin(agentExecutions, agentTaskBinding)
    .innerJoin(agents, and(eq(agents.id, agentExecutions.agentId), eq(agents.workspaceId, workspaceId)))
    .where(and(eq(auditLogs.workspaceId, workspaceId), eq(agentConversationId, conversationId),
      ne(agentExecutions.agentId, CHAT_AGENT_ID), inArray(agentExecutions.status, ['failed', 'cancelled']),
      sql`(json_extract(${auditLogs.metadata}, '$.dispatchConversationId') <> ${conversationId}
        or json_extract(${auditLogs.metadata}, '$.toolCallId') is null)`)).all();
}

export function activeChatAgentBackgroundTasks(db: AgentTaskReader, workspaceId: string, conversationIds: string[]) {
  return chatAgentTaskRows(db, workspaceId, inArray(agentConversationId, conversationIds), inArray(agentExecutions.status, ['running', 'waiting_for_input']))
    .all().map((row) => ({ executionId: row.conversationId }));
}

export function restartedChatAgentBackgroundExecutions(db: AgentTaskReader) {
  return db.selectDistinct({ workspaceId: agentExecutions.workspaceId, executionId: agentExecutions.id }).from(agentExecutions)
    .innerJoin(auditLogs, agentTaskBinding)
    .where(and(ne(agentExecutions.agentId, CHAT_AGENT_ID), eq(agentExecutions.errorCode, 'restarted'))).all();
}

type TaskPosition = { createdAt: number; rowid: number; kind: ChatBackgroundTask['kind'] };
const TASK_PAGE_SIZE = 50;

export function listChatBackgroundTasks(db: Reader & AgentTaskReader, workspaceId: string, conversationId: string, cursor?: string) {
  const turnScope = and(eq(chatBackgroundTasks.workspaceId, workspaceId), eq(chatBackgroundTasks.executionId, conversationId));
  let before: TaskPosition | undefined;
  if (cursor !== undefined) {
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (parsed.id !== conversationId || !Number.isSafeInteger(parsed.before) || parsed.before <= 0) throw new Error();
      if (parsed.kind === undefined && parsed.createdAt === undefined) {
        const turn = db.select({ createdAt: chatBackgroundTasks.createdAt }).from(chatBackgroundTasks)
          .where(and(turnScope, eq(turnRowId, parsed.before))).get();
        if (!turn) throw new Error();
        before = { kind: 'chat', rowid: parsed.before, createdAt: turn.createdAt.getTime() };
      } else {
        if ((parsed.kind !== 'chat' && parsed.kind !== 'agent') || !Number.isSafeInteger(parsed.createdAt)) throw new Error();
        before = { kind: parsed.kind, rowid: parsed.before, createdAt: parsed.createdAt };
      }
    } catch { throw new BadRequestException('Invalid background task cursor.'); }
  }

  const olderThan = (kind: TaskPosition['kind'], createdAt: SQLWrapper, rowid: SQL<number>) => before
    ? sql`(${createdAt}, ${rowid}, ${kind}) < (${before.createdAt}, ${before.rowid}, ${before.kind})` : undefined;
  const turns = db.select({ task: chatBackgroundTasks, rowid: turnRowId }).from(chatBackgroundTasks)
    .where(and(turnScope, olderThan('chat', chatBackgroundTasks.createdAt, turnRowId)))
    .orderBy(desc(chatBackgroundTasks.createdAt), desc(turnRowId)).limit(TASK_PAGE_SIZE + 1).all();
  const agents = chatAgentTaskRows(db, workspaceId, eq(agentConversationId, conversationId), olderThan('agent', agentExecutions.createdAt, agentRowId))
    .orderBy(desc(agentExecutions.createdAt), desc(agentRowId)).limit(TASK_PAGE_SIZE + 1).all();
  const rows = [
    ...turns.map(({ task, rowid }) => ({ task: chatBackgroundTaskView(task), rowid, createdAt: task.createdAt.getTime() })),
    ...agents.map((row) => ({ task: chatAgentTaskView(row), rowid: row.rowid, createdAt: row.createdAt.getTime() })),
  ].sort((a, b) => b.createdAt - a.createdAt || b.rowid - a.rowid || Number(b.task.kind === 'chat') - Number(a.task.kind === 'chat'));
  const page = rows.slice(0, TASK_PAGE_SIZE);
  const last = page.at(-1);
  return { items: page.map(({ task }) => task), nextCursor: last && rows.length > TASK_PAGE_SIZE
    ? Buffer.from(JSON.stringify({ id: conversationId, before: last.rowid, createdAt: last.createdAt, kind: last.task.kind })).toString('base64url') : null };
}
