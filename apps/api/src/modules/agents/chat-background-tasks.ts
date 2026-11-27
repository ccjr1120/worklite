import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { and, desc, eq, inArray, isNotNull, ne, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { CHAT_AGENT_ID, type ChatAgentBackgroundTask, type ChatBackgroundTask, type ChatTurnBackgroundTask, type AgentToolCallView, type ChatBackgroundProgressResponse, type ChatBackgroundTaskProgress, type ChatProgressReport } from '@worklite/contracts';
import { displayMessagesColumn, agentExecutions, agents, auditLogs, chatBackgroundTasks, chatTaskProgress, type Database } from '@worklite/db';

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

const agentConversationId = agentExecutions.conversationId;
const agentRowId = sql<number>`${agentExecutions}.rowid`;
const turnRowId = sql<number>`${chatBackgroundTasks}.rowid`;

const agentTaskBinding = and(eq(auditLogs.action, 'chat_agent.dispatched'), eq(auditLogs.workspaceId, agentExecutions.workspaceId), eq(auditLogs.resource, agentExecutions.id));

function chatAgentTaskRows(db: AgentTaskReader, workspaceId: string, ...filters: (SQL | undefined)[]) {
  // The execution is the task and owns its current state.
  return db.selectDistinct({
    id: agentExecutions.id, rowid: agentRowId, conversationId: agentConversationId, agentId: agentExecutions.agentId,
    status: agentExecutions.status, phase: agentExecutions.phase, errorCode: agentExecutions.errorCode, error: agentExecutions.error,
    createdAt: agentExecutions.createdAt, updatedAt: agentExecutions.updatedAt,
  }).from(auditLogs).innerJoin(agentExecutions, agentTaskBinding)
    .where(and(eq(auditLogs.workspaceId, workspaceId), ne(agentExecutions.agentId, CHAT_AGENT_ID), isNotNull(agentExecutions.conversationId), ...filters));
}

function chatAgentTaskView(row: ReturnType<ReturnType<typeof chatAgentTaskRows>['all']>[number]): ChatAgentBackgroundTask {
  return { kind: 'agent', id: row.id, executionId: row.id, conversationId: row.conversationId!, agentId: row.agentId,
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

export function backgroundChatQuestions(db: AgentTaskReader, workspaceId: string, conversationIds: string[]) {
  if (!conversationIds.length) return [];
  return db.selectDistinct({
    conversationId: agentConversationId, executionId: agentExecutions.id, question: agentExecutions.pendingQuestion,
  }).from(agentExecutions).leftJoin(auditLogs, agentTaskBinding)
    .where(and(eq(agentExecutions.workspaceId, workspaceId), ne(agentExecutions.agentId, CHAT_AGENT_ID),
      inArray(agentConversationId, conversationIds), eq(agentExecutions.status, 'waiting_for_input'), isNotNull(agentExecutions.pendingQuestion)))
    .orderBy(sql`json_extract(${agentExecutions.pendingQuestion}, '$.createdAt')`, agentExecutions.id).all()
    .map(({ conversationId, executionId, question }) => ({ conversationId, executionId, question: question! }));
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


type ProgressTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export function saveChatTaskProgress(tx: ProgressTransaction, workspaceId: string, executionId: string, taskId: string, report: ChatProgressReport, now: Date) {
  const prior = tx.select({ items: chatTaskProgress.items }).from(chatTaskProgress)
    .where(and(eq(chatTaskProgress.workspaceId, workspaceId), eq(chatTaskProgress.taskId, taskId))).get();
  const key = (item: ChatProgressReport['items'][number]) => `${item.kind}:${item.id}`;
  const items = new Map(prior?.items.map((item) => [key(item), item]));
  for (const item of report.items) {
    items.delete(key(item));
    items.set(key(item), item);
  }
  const latest = { items: [...items.values()].slice(-100), updatedAt: now };
  tx.insert(chatTaskProgress).values({ workspaceId, executionId, taskId, ...latest })
    .onConflictDoUpdate({ target: chatTaskProgress.taskId, set: latest }).run();
}

export function readChatBackgroundProgress(db: Reader & AgentTaskReader, workspaceId: string, conversationId: string, taskId?: string, ignoreChatTaskId?: string): ChatBackgroundProgressResponse {
  const limit = 6;
  const activeFirst = (status: SQLWrapper) => sql`case when ${status} in ('queued', 'running', 'waiting_for_input') then 0 else 1 end`;
  const turns = db.select({ taskId: chatBackgroundTasks.id, status: chatBackgroundTasks.status, updatedAt: chatBackgroundTasks.updatedAt }).from(chatBackgroundTasks)
    .where(and(eq(chatBackgroundTasks.workspaceId, workspaceId), eq(chatBackgroundTasks.executionId, conversationId),
      taskId ? eq(chatBackgroundTasks.id, taskId) : ignoreChatTaskId ? ne(chatBackgroundTasks.id, ignoreChatTaskId) : undefined))
    .orderBy(activeFirst(chatBackgroundTasks.status), desc(chatBackgroundTasks.updatedAt), desc(turnRowId)).limit(limit + 1).all();
  const agentTasks = db.selectDistinct({ taskId: agentExecutions.id, rowid: agentRowId, agentId: agentExecutions.agentId,
    status: agentExecutions.status, updatedAt: agentExecutions.updatedAt }).from(auditLogs).innerJoin(agentExecutions, agentTaskBinding)
    .where(and(eq(auditLogs.workspaceId, workspaceId), ne(agentExecutions.agentId, CHAT_AGENT_ID), eq(agentConversationId, conversationId),
      taskId ? sql`(${agentExecutions.id} = ${taskId} or json_extract(${auditLogs.metadata}, '$.invocationId') = ${taskId})` : undefined))
    .orderBy(activeFirst(agentExecutions.status), desc(agentExecutions.updatedAt), desc(agentRowId)).limit(limit + 1).all();
  const tasks = [
    ...turns.map((task) => ({ ...task, kind: 'chat' as const })),
    ...agentTasks.map((task) => ({ taskId: task.taskId, kind: 'agent' as const, agentId: task.agentId, status: task.status, updatedAt: task.updatedAt })),
  ].sort((a, b) => Number(terminal(a.status)) - Number(terminal(b.status)) || b.updatedAt.getTime() - a.updatedAt.getTime());
  const page = tasks.slice(0, limit);
  const agentIds = page.flatMap((task) => 'agentId' in task ? [task.agentId] : []);
  const names = new Map(agentIds.length ? db.select({ id: agents.id, name: agents.name }).from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, agentIds))).all().map((agent) => [agent.id, agent.name]) : []);
  const blocks = new Map(page.length ? db.select({ taskId: chatTaskProgress.taskId, items: chatTaskProgress.items, updatedAt: chatTaskProgress.updatedAt }).from(chatTaskProgress)
    .where(and(eq(chatTaskProgress.workspaceId, workspaceId), inArray(chatTaskProgress.taskId, page.map((task) => task.taskId)))).all().map((block) => [block.taskId, block]) : []);
  const focusedAgent = taskId && page.find((task) => task.kind === 'agent');
  const details = focusedAgent ? readBackgroundReports(db, workspaceId, focusedAgent.taskId) : undefined;
  return {
    items: page.map(({ updatedAt: _stateUpdatedAt, ...task }) => {
      const block = blocks.get(task.taskId);
      return { ...task, ...('agentId' in task ? { agentName: names.get(task.agentId) } : {}),
        updatedAt: block?.updatedAt.toISOString() ?? null, items: block?.items ?? [],
        ...(focusedAgent && task.taskId === focusedAgent.taskId ? details : undefined) };
    }),
    hasMore: tasks.length > limit,
  };
}

/** Context payloads are bounded independently of the complete report used by clients. */
function readBackgroundReports(db: Reader, workspaceId: string, taskId: string): Pick<ChatBackgroundTaskProgress, 'reports' | 'finalReply' | 'pendingQuestion' | 'truncated'> {
  const execution = db.select({ messages: displayMessagesColumn, status: agentExecutions.status, pending: agentExecutions.pendingQuestion }).from(agentExecutions)
    .where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, taskId))).get()!;
  const saved = execution.messages.flatMap(({ agentMessage, content, createdAt }) => {
    const format = agentMessage?.executionId === taskId ? agentMessage.format : undefined;
    return format === 'note' || format === 'result' || format === 'artifact' ? [{ format, content, createdAt }] : [];
  });
  const maxReports = 4;
  const maxLength = 4000;
  const recent = saved.slice(-maxReports);
  const clip = (content: string) => content.length > maxLength ? `${content.slice(0, maxLength - 1)}…` : content;
  const lastInput = execution.messages.map((message) => message.role).lastIndexOf('user');
  const currentTurn = execution.messages.slice(lastInput + 1);
  const resultReported = currentTurn.some((message) => message.agentMessage?.format === 'result');
  const finalReply = execution.status === 'completed' && !resultReported
    ? currentTurn.filter((message) => message.role === 'assistant' && !message.agentMessage && message.content.trim()).at(-1)?.content
    : undefined;
  const truncated = saved.length > maxReports || recent.some((report) => report.content.length > maxLength) || (finalReply?.length ?? 0) > maxLength;
  const reports = recent.map((report) => ({ ...report, content: clip(report.content) }));
  const { pending } = execution;
  const pendingQuestion = pending ? { id: pending.id, question: pending.question, options: pending.options, ...(pending.recovery ? { recovery: pending.recovery } : {}) } : undefined;
  return { reports, ...(finalReply ? { finalReply: clip(finalReply) } : {}), ...(pendingQuestion ? { pendingQuestion } : {}), ...(truncated ? { truncated: true } : {}) };
}

export function compactChatBackgroundProgress(response: ChatBackgroundProgressResponse, focused: boolean): ChatBackgroundProgressResponse {
  const maxItems = focused ? 6 : 2;
  return { ...response, items: response.items.map((task) => {
    let truncated = task.items.length > maxItems;
    const clip = (text: string | undefined, limit: number) => {
      if (text && text.length > limit) { truncated = true; return `${text.slice(0, limit - 1)}…`; }
      return text;
    };
    const items = task.items.slice(-maxItems).map((item) => ({
      id: clip(item.id, 96)!, kind: item.kind, title: clip(item.title, 96)!, status: clip(item.status, 48)!,
      runId: clip(item.runId, 96), stage: clip(item.stage, 96), progress: clip(item.progress, focused ? 450 : 240), updatedAt: clip(item.updatedAt, 40),
    }));
    const agentName = clip(task.agentName, 96);
    return { ...task, agentName, items, ...(truncated ? { truncated: true as const } : {}) };
  }) };
}
