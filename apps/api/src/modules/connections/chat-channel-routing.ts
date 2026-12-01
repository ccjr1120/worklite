import { chatChannelManager } from './chat-channel-manager';
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { CHAT_AGENT_ID, type ChatChannelBinding } from '@worklite/contracts';
import { agentExecutions, chatSubmissions, type Database, type StoredChatTaskReference, type StoredAgentDisplayMessage } from '@worklite/db';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type Reader = Pick<Database, 'select'>;

/** Channels own their routes; a conversation and its messages have no transport identity. */
export function conversationChannelBindings(db: Reader, workspaceId: string, conversationId: string): ChatChannelBinding[] {
  return chatChannelManager.bindings(db, workspaceId, conversationId);
}

export function openConversationReportWindow(tx: Transaction, workspaceId: string, executionId: string, beforeMessages: StoredAgentDisplayMessage[], agentMessageId?: string, deliverAfter?: string, agentMessageSeq?: number): void {
  const chats = conversationChannelBindings(tx, workspaceId, executionId);
  for (const chat of chats) {
    // A committed message revision owns one durable window per channel, even after settlement.
    const reportId = agentMessageId ? `report_${createHash('sha256').update(JSON.stringify([chat.id, executionId, agentMessageId, agentMessageSeq ?? 0])).digest('hex')}` : `report_${randomUUID()}`;
    if (agentMessageId && tx.select({ id: chatSubmissions.id }).from(chatSubmissions).where(eq(chatSubmissions.id, reportId)).get()) continue;
    const windows = agentMessageId ? tx.select().from(chatSubmissions).where(and(eq(chatSubmissions.chatId, chat.id), eq(chatSubmissions.executionId, executionId), sql`json_extract(${chatSubmissions.reference}, '$.agentMessageId') = ${agentMessageId}`)).all() : [];
    // A merged window has moved to its latest revision; stale retries cannot recreate its old id.
    if (windows.some((row) => row.reference?.kind === 'conversation' && (row.reference.agentMessageSeq ?? 0) >= (agentMessageSeq ?? 0))) continue;
    const pending = windows.find((row) => !row.settled);
    if (pending?.reference?.kind === 'conversation') {
      tx.update(chatSubmissions).set({ id: reportId, reference: { ...pending.reference, agentMessageSeq, deliverAfter }, updatedAt: new Date() }).where(eq(chatSubmissions.id, pending.id)).run();
      continue;
    }
    tx.insert(chatSubmissions).values({ id: reportId, workspaceId, chatId: chat.id, executionId, message: '', target: { kind: 'conversation' },
      reference: { kind: 'conversation', executionId, afterMessageId: beforeMessages.at(-1)?.id ?? null, afterSequence: 0, ...(agentMessageId ? { agentMessageId, deliverAfter, agentMessageSeq } : {}) },
    }).onConflictDoNothing().run();
  }
}

type TaskProgressNotice = NonNullable<Extract<StoredChatTaskReference, { kind: 'conversation' }>['taskProgress']>;

/** A text-only recipient gets the latest reported step after a short burst has settled.
 * Keep the first pending deadline so frequent updates cannot postpone delivery indefinitely. */
export function queueTaskProgressWindow(tx: Transaction, workspaceId: string, executionId: string, progress: TaskProgressNotice, seq: number, now: Date) {
  for (const route of conversationChannelBindings(tx, workspaceId, executionId)) {
    if (route.channel !== 'wechat') continue;
    const scope = and(eq(chatSubmissions.chatId, route.id), eq(chatSubmissions.executionId, executionId),
      sql`json_extract(${chatSubmissions.reference}, '$.taskProgress.taskId') = ${progress.taskId}`,
      sql`json_extract(${chatSubmissions.reference}, '$.taskProgress.turnId') is ${progress.turnId}`);
    const pending = tx.select().from(chatSubmissions).where(and(scope, eq(chatSubmissions.settled, false))).get();
    const sent = tx.select().from(chatSubmissions).where(and(scope, sql`${chatSubmissions.outputMessageId} is not null`)).orderBy(desc(chatSubmissions.updatedAt)).get();
    const pendingRef = pending?.reference?.kind === 'conversation' ? pending.reference : undefined;
    if (pendingRef?.taskProgress?.text === progress.text) continue;
    if (pending) tx.update(chatSubmissions).set({ settled: true }).where(eq(chatSubmissions.id, pending.id)).run();
    if (sent?.reference?.kind === 'conversation' && sent.reference.taskProgress?.text === progress.text) continue;
    const earliest = Math.max(now.getTime() + 10_000, (sent?.updatedAt.getTime() ?? 0) + 60_000);
    const deliverAfter = pendingRef?.deliverAfter ?? new Date(earliest).toISOString();
    const id = createHash('sha256').update(JSON.stringify([route.id, executionId, progress.taskId, seq])).digest('hex');
    tx.insert(chatSubmissions).values({ id: `progress_${id}`, workspaceId, chatId: route.id, executionId, message: '', target: { kind: 'conversation' },
      reference: { kind: 'conversation', executionId, afterMessageId: null, afterSequence: 0, taskProgress: progress, deliverAfter },
    }).run();
  }
}

export function closeTaskProgressWindows(tx: Transaction, workspaceId: string, executionId: string, taskId: string) {
  tx.update(chatSubmissions).set({ settled: true }).where(and(eq(chatSubmissions.workspaceId, workspaceId),
    eq(chatSubmissions.executionId, executionId), eq(chatSubmissions.settled, false),
    sql`json_extract(${chatSubmissions.reference}, '$.taskProgress.taskId') = ${taskId}`)).run();
}

/** Authorization is canonical content; adapters decide whether to queue native media delivery. */
export function queueAuthorizationNotice(db: Database, workspaceId: string, runId: string, delivery: { id: string; qrCode: string | null; expiresAt: string | null; scanUrl: string; markdown: string }): boolean {
  const conversation = db.select({ id: agentExecutions.id }).from(agentExecutions).where(and(
    eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, runId), eq(agentExecutions.agentId, CHAT_AGENT_ID),
  )).get();
  if (!conversation) return false;
  const conversationId = conversation.id;
  const revision = createHash('sha256').update(`${delivery.qrCode}:${delivery.expiresAt}:${delivery.scanUrl}`).digest('hex').slice(0, 24);
  const noticeId = `authorization_${delivery.id}_${revision}`;
  let queued = false;
  for (const binding of conversationChannelBindings(db, workspaceId, conversationId)) {
    if (binding.channel !== 'wechat') continue;
    db.insert(chatSubmissions).values({
      id: `${noticeId}:${binding.id}`, workspaceId, chatId: binding.id, executionId: conversationId, message: '', target: { kind: 'conversation' },
      reference: { kind: 'conversation', executionId: conversationId, afterMessageId: null, afterSequence: 0, completionStatus: 'completed',
        authorizationNotice: { actionId: delivery.id, markdown: delivery.markdown, scanUrl: delivery.scanUrl, expiresAt: delivery.expiresAt } },
    }).onConflictDoNothing().run();
    queued = true;
  }
  return queued;
}
