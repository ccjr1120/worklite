import { BadRequestException } from '@nestjs/common';
import { and, desc, eq, inArray, isNotNull, ne, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { CHAT_AGENT_ID, type ChatBackgroundTask, type AgentToolCallView, type ChatBackgroundProgressResponse, type ChatBackgroundTaskProgress, type ChatProgressReport } from '@worklite/contracts';
import { displayMessagesColumn, agentExecutions, agentToolCalls, agents, auditLogs, chatConversationSessions, chatTaskProgress, type Database } from '@worklite/db';

type Reader = Pick<Database, 'select'>;
type AgentTaskReader = Pick<Database, 'selectDistinct'>;
const terminal = (status: string) => ['completed', 'failed', 'cancelled'].includes(status);

const agentConversationId = agentExecutions.conversationId;
const agentRowId = sql<number>`${agentExecutions}.rowid`;

const agentTaskBinding = and(eq(auditLogs.action, 'chat_agent.dispatched'), eq(auditLogs.workspaceId, agentExecutions.workspaceId), eq(auditLogs.resource, agentExecutions.id));

const reportsToChat = sql`json_extract(${auditLogs.metadata}, '$.onCompletion') IS NOT 'silent'`;

export function reportsTaskProgress(db: AgentTaskReader, workspaceId: string, executionId: string) {
  return !!chatAgentTaskRows(db, workspaceId, eq(agentExecutions.id, executionId), reportsToChat).get();
}

function chatAgentTaskRows(db: AgentTaskReader, workspaceId: string, ...filters: (SQL | undefined)[]) {
  // The execution is the task and owns its current state.
  return db.selectDistinct({
    id: agentExecutions.id, rowid: agentRowId, conversationId: agentConversationId, agentId: agentExecutions.agentId,
    status: agentExecutions.status, phase: agentExecutions.phase, errorCode: agentExecutions.errorCode, error: agentExecutions.error,
    createdAt: agentExecutions.createdAt, updatedAt: agentExecutions.updatedAt,
  }).from(auditLogs).innerJoin(agentExecutions, agentTaskBinding)
    .where(and(eq(auditLogs.workspaceId, workspaceId), ne(agentExecutions.agentId, CHAT_AGENT_ID), isNotNull(agentExecutions.conversationId), ...filters));
}

function chatAgentTaskView(row: ReturnType<ReturnType<typeof chatAgentTaskRows>['all']>[number]): ChatBackgroundTask {
  return { kind: 'agent', id: row.id, executionId: row.id, conversationId: row.conversationId!, agentId: row.agentId,
    status: row.status, phase: row.phase, errorCode: row.errorCode, error: row.error,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), startedAt: row.createdAt.toISOString(),
    finishedAt: terminal(row.status) ? row.updatedAt.toISOString() : null };
}

export function findChatBackgroundTask(db: AgentTaskReader, workspaceId: string, executionId: string): ChatBackgroundTask | undefined {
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
      ne(agentExecutions.agentId, CHAT_AGENT_ID), inArray(agentExecutions.status, ['failed', 'cancelled']), reportsToChat,
      sql`(json_extract(${auditLogs.metadata}, '$.dispatchConversationId') <> ${conversationId}
        or json_extract(${auditLogs.metadata}, '$.toolCallId') is null)`)).all();
}

export function activeChatBackgroundTasks(db: AgentTaskReader, workspaceId: string, conversationIds: string[]) {
  return chatAgentTaskRows(db, workspaceId, inArray(agentConversationId, conversationIds), reportsToChat, inArray(agentExecutions.status, ['running', 'waiting_for_input']))
    .all().map((row) => ({ executionId: row.conversationId }));
}

export function backgroundChatQuestions(db: AgentTaskReader, workspaceId: string, conversationIds: string[], includeSilent = false) {
  if (!conversationIds.length) return [];
  return db.selectDistinct({
    conversationId: agentConversationId, executionId: agentExecutions.id, question: agentExecutions.pendingQuestion,
  }).from(agentExecutions).leftJoin(auditLogs, agentTaskBinding)
    .where(and(eq(agentExecutions.workspaceId, workspaceId), ne(agentExecutions.agentId, CHAT_AGENT_ID),
      inArray(agentConversationId, conversationIds), includeSilent ? undefined : reportsToChat, eq(agentExecutions.status, 'waiting_for_input'), isNotNull(agentExecutions.pendingQuestion)))
    .orderBy(sql`json_extract(${agentExecutions.pendingQuestion}, '$.createdAt')`, agentExecutions.id).all()
    .map(({ conversationId, executionId, question }) => ({ conversationId, executionId, question: question! }));
}

export function restartedChatAgentBackgroundExecutions(db: AgentTaskReader) {
  return db.selectDistinct({ workspaceId: agentExecutions.workspaceId, executionId: agentExecutions.id }).from(agentExecutions)
    .innerJoin(auditLogs, agentTaskBinding)
    .where(and(ne(agentExecutions.agentId, CHAT_AGENT_ID), eq(agentExecutions.errorCode, 'restarted'))).all();
}

type TaskPosition = { createdAt: number; rowid: number };
const TASK_PAGE_SIZE = 50;

export function listChatBackgroundTasks(db: AgentTaskReader, workspaceId: string, conversationId: string, cursor?: string, scheduleId?: string) {
  let before: TaskPosition | undefined;
  if (cursor !== undefined) {
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (parsed.id !== conversationId || parsed.scheduleId !== scheduleId || !Number.isSafeInteger(parsed.before) || parsed.before <= 0 || !Number.isSafeInteger(parsed.createdAt)) throw new Error();
      before = { rowid: parsed.before, createdAt: parsed.createdAt };
    } catch { throw new BadRequestException('Invalid background task cursor.'); }
  }
  const olderThan = before ? sql`(${agentExecutions.createdAt}, ${agentRowId}) < (${before.createdAt}, ${before.rowid})` : undefined;
  const rows = chatAgentTaskRows(db, workspaceId, eq(agentConversationId, conversationId), olderThan,
    scheduleId ? sql`json_extract(${auditLogs.metadata}, '$.scheduleId') = ${scheduleId}` : undefined)
    .orderBy(desc(agentExecutions.createdAt), desc(agentRowId)).limit(TASK_PAGE_SIZE + 1).all();
  const page = rows.slice(0, TASK_PAGE_SIZE);
  const last = page.at(-1);
  return { items: page.map(chatAgentTaskView), nextCursor: last && rows.length > TASK_PAGE_SIZE
    ? Buffer.from(JSON.stringify({ id: conversationId, scheduleId, before: last.rowid, createdAt: last.createdAt.getTime() })).toString('base64url') : null };
}

type ProgressTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export function saveChatTaskProgress(tx: ProgressTransaction, workspaceId: string, executionId: string, report: ChatProgressReport, now: Date) {
  const prior = tx.select({ items: chatTaskProgress.items }).from(chatTaskProgress)
    .where(and(eq(chatTaskProgress.workspaceId, workspaceId), eq(chatTaskProgress.executionId, executionId))).get();
  const key = (item: ChatProgressReport['items'][number]) => `${item.kind}:${item.id}`;
  const items = new Map(prior?.items.map((item) => [key(item), item]));
  for (const item of report.items) {
    items.delete(key(item));
    items.set(key(item), item);
  }
  const latest = { items: [...items.values()].slice(-100), updatedAt: now };
  tx.insert(chatTaskProgress).values({ workspaceId, executionId, ...latest })
    .onConflictDoUpdate({ target: chatTaskProgress.executionId, set: latest }).run();
}

export function readPreviousAgentProgress(db: Reader & AgentTaskReader, workspaceId: string, conversationId: string, agent: string) {
  const sessions = chatConversationSessions;
  const current = db.select({ instanceId: sessions.instanceId, createdAt: sessions.createdAt, rowid: sql<number>`${sessions}.rowid` })
    .from(sessions).where(and(eq(sessions.workspaceId, workspaceId), eq(sessions.id, conversationId))).get();
  if (!current) return { items: [], hasMore: false };
  const conversations = db.select({ id: sessions.id }).from(sessions).where(and(
    eq(sessions.workspaceId, workspaceId), eq(sessions.instanceId, current.instanceId),
    sql`(${sessions.createdAt}, ${sessions}.rowid) <= (${current.createdAt.getTime()}, ${current.rowid})`,
  ));
  const matchingAgents = db.select({ id: agents.id }).from(agents).where(and(eq(agents.workspaceId, workspaceId),
    sql`(${agents.id} = ${agent} or ${agents.name} = ${agent} collate nocase)`));
  const task = chatAgentTaskRows(db, workspaceId, inArray(agentConversationId, conversations), inArray(agentExecutions.agentId, matchingAgents))
    .orderBy(desc(agentExecutions.createdAt), desc(agentRowId)).limit(1).get();
  if (!task?.conversationId) return { items: [], hasMore: false };
  return { conversationId: task.conversationId, ...readChatBackgroundProgress(db, workspaceId, task.conversationId, task.id) };
}

export function readChatBackgroundProgress(db: Reader & AgentTaskReader, workspaceId: string, conversationId: string, taskId?: string): ChatBackgroundProgressResponse {
  const limit = 6;
  const activeFirst = (status: SQLWrapper) => sql`case when ${status} in ('running', 'waiting_for_input') then 0 else 1 end`;
  const tasks = db.selectDistinct({ taskId: agentExecutions.id, rowid: agentRowId, agentId: agentExecutions.agentId,
    status: agentExecutions.status, error: agentExecutions.error, updatedAt: agentExecutions.updatedAt,
    task: sql<string | null>`substr(json_extract(${agentToolCalls.input}, '$.task'), 1, 240)`,
  }).from(auditLogs).innerJoin(agentExecutions, agentTaskBinding)
    .leftJoin(agentToolCalls, and(eq(agentToolCalls.workspaceId, workspaceId), eq(agentToolCalls.id, sql`json_extract(${auditLogs.metadata}, '$.toolCallId')`)))
    .where(and(eq(auditLogs.workspaceId, workspaceId), ne(agentExecutions.agentId, CHAT_AGENT_ID), eq(agentConversationId, conversationId),
      taskId ? sql`(${agentExecutions.id} = ${taskId} or json_extract(${auditLogs.metadata}, '$.invocationId') = ${taskId})` : undefined))
    .orderBy(activeFirst(agentExecutions.status), desc(agentExecutions.updatedAt), desc(agentRowId)).limit(limit + 1).all();
  const page = tasks.slice(0, limit);
  const names = new Map(page.length ? db.select({ id: agents.id, name: agents.name }).from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, page.map((task) => task.agentId)))).all().map((agent) => [agent.id, agent.name]) : []);
  const blocks = new Map(page.length ? db.select({ executionId: chatTaskProgress.executionId, items: chatTaskProgress.items, updatedAt: chatTaskProgress.updatedAt }).from(chatTaskProgress)
    .where(and(eq(chatTaskProgress.workspaceId, workspaceId), inArray(chatTaskProgress.executionId, page.map((task) => task.taskId)))).all().map((block) => [block.executionId, block]) : []);
  const focused = taskId ? page[0] : undefined;
  const details = focused ? readBackgroundReports(db, workspaceId, focused.taskId) : undefined;
  return {
    items: page.map((task) => {
      const block = blocks.get(task.taskId);
      return { taskId: task.taskId, kind: 'agent' as const, agentId: task.agentId, agentName: names.get(task.agentId), status: task.status,
        ...(task.task ? { task: task.task } : {}), ...(task.status === 'failed' && task.error ? { error: task.error.slice(0, 600) } : {}),
        updatedAt: block?.updatedAt.toISOString() ?? null, items: block?.items ?? [],
        ...(focused && task.taskId === focused.taskId ? details : undefined) };
    }),
    hasMore: tasks.length > limit,
  };
}

/** Context payloads are bounded independently of the complete report used by clients. */
function readBackgroundReports(db: Reader, workspaceId: string, taskId: string): Pick<ChatBackgroundTaskProgress, 'reports' | 'finalReply' | 'pendingQuestion' | 'truncated'> {
  const execution = db.select({ messages: displayMessagesColumn, turnId: agentExecutions.turnUserMessageId, status: agentExecutions.status, pending: agentExecutions.pendingQuestion }).from(agentExecutions)
    .where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, taskId))).get()!;
  const lastInput = execution.messages.findIndex((message) => message.id === execution.turnId);
  const currentTurn = execution.messages.slice(lastInput + 1);
  const saved = currentTurn.flatMap(({ agentMessage, content, createdAt }) => {
    const format = agentMessage?.executionId === taskId ? agentMessage.format : undefined;
    return format === 'note' || format === 'result' || format === 'artifact' ? [{ format, content, createdAt, ...(agentMessage?.format === 'result' && agentMessage.payload.summary ? { summary: agentMessage.payload.summary } : {}) }] : [];
  });
  const maxReports = 4;
  const maxLength = 4000;
  const recent = saved.slice(-maxReports);
  const clip = (content: string) => content.length > maxLength ? `${content.slice(0, maxLength - 1)}…` : content;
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
