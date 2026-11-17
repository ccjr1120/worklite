import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { CHAT_AGENT_ID, type ChatBackgroundTask } from '@worklite/contracts';
import { displayMessagesColumn, agentExecutions, chatBackgroundTasks, type Database } from '@worklite/db';

type Reader = Pick<Database, 'select'>;
type Store = Pick<Database, 'select' | 'insert' | 'update' | 'transaction'>;
type Task = typeof chatBackgroundTasks.$inferSelect;
const terminal = (status: string) => ['completed', 'failed', 'cancelled'].includes(status);

export function latestChatBackgroundTask(db: Reader, workspaceId: string, executionId: string): ChatBackgroundTask | undefined {
  const row = db.select().from(chatBackgroundTasks).where(and(eq(chatBackgroundTasks.workspaceId, workspaceId), eq(chatBackgroundTasks.executionId, executionId)))
    .orderBy(desc(sql`${chatBackgroundTasks}.rowid`)).get();
  return row ? chatBackgroundTaskView(row) : undefined;
}

/** Admission and checkpoints share the execution transaction. The conversation remains the
 * context store; a job owns its own identity, start time and immutable terminal outcome.
 * Answers/steering continue an active job. Explicit retries and new turns create a new job.
 */
export function checkpointChatBackgroundTask(db: Store, workspaceId: string, executionId: string, started = false): ChatBackgroundTask | undefined {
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

export function chatBackgroundTaskView(row: Task): ChatBackgroundTask {
  return { id: row.id, executionId: row.executionId, userMessageId: row.userMessageId, status: row.status, phase: row.phase,
    errorCode: row.errorCode, error: row.error, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null, finishedAt: row.finishedAt?.toISOString() ?? null };
}
