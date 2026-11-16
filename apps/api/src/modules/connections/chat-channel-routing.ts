import { conversationState } from '../agents/chat-conversation-lifecycle';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { ChatChannelBinding } from '@worklite/contracts';
import { auditLogs, chatSubmissions, externalChats, type Database, type StoredAgentDisplayMessage } from '@worklite/db';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type Reader = Pick<Database, 'select'>;

/** Channels own their routes; a conversation and its messages have no transport identity. */
export function conversationChannelBindings(db: Reader, workspaceId: string, conversationId: string): ChatChannelBinding[] {
  if (conversationState(db, workspaceId, conversationId) !== 'active') return [];
  return db.select({ id: externalChats.id, workspaceId: externalChats.workspaceId, channel: externalChats.channel,
    conversationId: externalChats.executionId, externalId: externalChats.externalId }).from(externalChats)
    .where(and(eq(externalChats.workspaceId, workspaceId), eq(externalChats.executionId, conversationId))).all()
    .map((row) => ({ ...row, conversationId }));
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

/** Render platform activity only for adapters whose presentation uses text notices. */
export function queueAgentDispatch(tx: Transaction, workspaceId: string, conversationId: string, callId: string, agentName: string, task: unknown): void {
  if (typeof task !== 'string') return;
  const name = shortDispatchText(agentName, 40);
  const summary = shortDispatchText(task, 120);
  if (!name || !summary) return;
  queueNotice(tx, workspaceId, conversationId, `dispatch_${callId}`, `已派 @${name}：${summary}，正在执行`);
}

function queueNotice(db: Pick<Database, 'select' | 'insert'>, workspaceId: string, conversationId: string, noticeId: string, text: string): void {
  for (const binding of conversationChannelBindings(db, workspaceId, conversationId)) {
    if (binding.channel !== 'wechat') continue;
    db.insert(chatSubmissions).values({
      id: `${noticeId}:${binding.id}`, workspaceId, chatId: binding.id, executionId: conversationId, message: '', target: { kind: 'conversation' },
      reference: { kind: 'conversation', executionId: conversationId, afterMessageId: null, afterSequence: 0, completionStatus: 'completed', dispatchNotice: text },
    }).onConflictDoNothing().run();
  }
}

function shortDispatchText(value: string, limit: number): string {
  const plain = value.replace(/!?\[([^\]\n]*)\]\([^\n)]*\)/g, '$1')
    .replace(/[*`#~|]/g, '').replace(/[<>]/g, (char) => char === '<' ? '＜' : '＞')
    .replace(/[\p{Cc}\p{Z}\s]+/gu, ' ').trim();
  const characters = Array.from(plain);
  return characters.length > limit ? `${characters.slice(0, limit).join('')}…` : plain;
}

/** Authorization is canonical content; adapters decide whether to queue native media delivery. */
export function queueAuthorizationNotice(db: Database, workspaceId: string, runId: string, delivery: { id: string; qrCode: string | null; expiresAt: string | null; scanUrl: string; markdown: string }): boolean {
  const origin = db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.action, 'chat_agent.dispatched'), eq(auditLogs.resource, runId))).get();
  const conversationId = typeof origin?.metadata.conversationId === 'string' ? origin.metadata.conversationId : runId;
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
