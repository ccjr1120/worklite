import { NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { CHAT_AGENT_ID, type AgentExecutionStatus, type ChatBackgroundTask, type ChatTaskOutcome } from '@worklite/contracts';
import { appendExecutionMessages, executionUpdates, type StoredAgentDisplayMessage, agentExecutionColumns, agentExecutions, agents, auditLogs, chatSubmissions, displayMessagesColumn, type Database } from '@worklite/db';
import { closeTaskProgressWindows, openConversationReportWindow } from '../connections/chat-channel-routing';
import { conversationState } from './chat-conversation-lifecycle';

/**
 * A standalone result can be delivered directly. Tasks that require further Chat work queue a notice
 * carrying the result itself; the model reads the full report with read_background_progress only
 * when the notice had to shorten it.
 *
 * Only these states trigger Chat. Start is skipped (Chat just dispatched the task and knows about it) and
 * progress updates are skipped (they are stored for read_background_progress and would flood Chat).
 */
const NOTIFIED_STATUSES: readonly AgentExecutionStatus[] = ['completed', 'failed', 'cancelled', 'waiting_for_input'];
const STATUS_TEXT: Partial<Record<AgentExecutionStatus, string>> = { completed: '已完成', failed: '已失败', cancelled: '已取消', waiting_for_input: '等待用户输入' };
const TASK_NOTICE_SUMMARY_MAX = 200;
/** A completed task's conclusion, long enough that Chat rarely needs a follow-up read. */
export const TASK_NOTICE_RESULT_MAX = 1500;
const OPTION_MAX = 60;
const OPTIONS_MAX = 5;

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

const oneLine = (value: string) => value.replace(/[\p{Cc}\s]+/gu, ' ').trim();
function clip(value: string | undefined | null, max: number): string {
  const text = oneLine(value ?? '');
  const characters = Array.from(text);
  return characters.length > max ? `${characters.slice(0, max - 1).join('')}…` : text;
}

/** Keeps line structure; only the result length is bounded. */
function clipResult(value: string): { text: string; clipped: boolean } {
  const text = value.replace(/\r\n?/g, '\n').replace(/[^\S\n]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const characters = Array.from(text);
  return characters.length > TASK_NOTICE_RESULT_MAX
    ? { text: `${characters.slice(0, TASK_NOTICE_RESULT_MAX - 1).join('')}…`, clipped: true }
    : { text, clipped: false };
}

/** Read only the settled turn: a continued task may have an older saved result. */
function completion(execution: ReturnType<typeof taskRow>) {
  const { displayMessages: messages, id: taskId, turnUserMessageId } = execution;
  const turn = messages.slice(messages.findIndex((message) => message.id === turnUserMessageId) + 1).reverse();
  const reported = turn.find((message) => message.agentMessage?.executionId === taskId && message.agentMessage.format === 'result');
  if (reported?.agentMessage?.format === 'result') {
    const { summary, attachments, outcome } = reported.agentMessage.payload;
    const result = clipResult(outcome === 'fulfilled' ? summary?.trim() || reported.content : reported.content);
    return { outcome, text: summary?.trim() && !attachments?.length ? summary.trim() : reported.content, summary: result.text, clipped: result.clipped };
  }
  const text = turn.find((message) => message.role === 'assistant' && !message.agentMessage && message.content.trim())?.content ?? '';
  const result = clipResult(text);
  return { outcome: undefined, text, summary: result.text, clipped: result.clipped };
}

function taskRow(tx: Pick<Database, 'select'>, workspaceId: string, taskId: string) {
  return tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, taskId))).get()!;
}

/** Status payload for Chat: identifiers, the bounded result or reason, and what to do next. */
export function chatTaskNoticeText(input: { taskId: string; agentName: string; status: AgentExecutionStatus; summary?: string; summaryClipped?: boolean; taskRequest?: string; outcome?: ChatTaskOutcome; question?: { id: string; question: string; options: string[] } }): string {
  const lines = ['[平台后台任务状态通知，不是用户消息]', `任务 ID: ${input.taskId}`, `Agent: ${clip(input.agentName, 60)}`, `状态: ${STATUS_TEXT[input.status] ?? input.status}`];
  if (input.taskRequest) lines.push(`本次委派要求: ${clip(input.taskRequest, 600)}`);
  if (input.outcome === 'partial') lines.push('交付情况: 只完成了部分要求。');
  if (input.outcome === 'blocked') lines.push('交付情况: 有阻塞，原要求尚未完成。');
  if (input.question) {
    lines.push(`问题 ID: ${input.question.id}`, `问题: ${clip(input.question.question, TASK_NOTICE_SUMMARY_MAX)}`);
    const options = input.question.options.slice(0, OPTIONS_MAX).map((option, index) => `${index + 1}. ${clip(option, OPTION_MAX)}`);
    if (options.length) lines.push(`选项: ${options.join('  ')}${input.question.options.length > OPTIONS_MAX ? ' …' : ''}`);
  } else if (input.summary) lines.push(input.status === 'completed' ? `结果:\n${input.summary}` : `摘要: ${input.summary}`);
  if (input.status === 'completed') {
    lines.push('对照用户原始要求，继续完成仍需 Chat 执行或汇总的步骤，再交付结果。');
    if (input.summaryClipped) lines.push('结果已截断；只有缺少的部分影响交付时，才用 read_background_progress 读取完整报告。');
  } else if (input.question) lines.push('向用户转述待回答的问题。只有用户给出答案后才能用 answer_background_question 回答。');
  else if (input.status === 'failed') lines.push('用 read_background_progress 检查已执行的步骤和影响。若有可行的恢复办法，继续原任务并验证结果；缺少权限或再次遇到同一阻塞时说明原因。');
  else lines.push('根据实际状态向用户说明结果和阻塞原因。');
  return lines.join('\n');
}

type DirectResult = NonNullable<(typeof agentExecutions.$inferSelect)['queuedMessages'][number]['directResult']>;

export function deliverChatTaskResult(tx: Transaction, workspaceId: string, executionId: string, previous: StoredAgentDisplayMessage[], id: string, text: string, result: DirectResult): void {
  const { taskId, agentName, summary } = result;
  const now = new Date();
  const reply: StoredAgentDisplayMessage = { id, role: 'assistant', content: text, createdAt: now.toISOString(),
    agentMessage: { format: 'result', payload: { text }, agentName, executionId, backgroundTaskId: taskId, seq: 1, late: false, merged: false } };
  tx.update(agentExecutions).set(executionUpdates(executionId, {
    displayMessages: appendExecutionMessages(executionId, 'display', [reply]),
    modelMessages: appendExecutionMessages(executionId, 'model', [{ role: 'assistant', content: [{ type: 'text', text: `Background task ${taskId} (${agentName}) delivered: ${summary}` }] }]),
    updatedAt: now,
  })).where(eq(agentExecutions.id, executionId)).run();
  openConversationReportWindow(tx, workspaceId, executionId, previous, id, undefined, 1);
}

export function setBackgroundReporting(db: Database, workspaceId: string, taskId: string, enabled: boolean) {
  return db.transaction((tx) => {
    const binding = tx.select({ id: auditLogs.id, metadata: auditLogs.metadata, conversationId: agentExecutions.conversationId }).from(agentExecutions)
      .innerJoin(auditLogs, and(eq(auditLogs.resource, agentExecutions.id), eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.action, 'chat_agent.dispatched')))
      .where(and(eq(agentExecutions.id, taskId), eq(agentExecutions.workspaceId, workspaceId),
        ne(agentExecutions.agentId, CHAT_AGENT_ID))).get();
    if (!binding) throw new NotFoundException('Background task not found in this workspace.');
    const { conversationId } = binding;

    const { resumeOnCompletion, ...metadata } = binding.metadata;
    const deliveryMode = metadata.onCompletion === 'silent' ? resumeOnCompletion : metadata.onCompletion;
    const resumed = deliveryMode === 'deliver' ? 'deliver' : 'follow_up';
    const onCompletion = enabled ? resumed : 'silent';
    tx.update(auditLogs).set({ metadata: { ...metadata, onCompletion, ...(enabled ? {} : { resumeOnCompletion: resumed }) } })
      .where(eq(auditLogs.id, binding.id)).run();
    if (!enabled && conversationId) {
      const chat = tx.select({ queued: agentExecutions.queuedMessages }).from(agentExecutions).where(eq(agentExecutions.id, conversationId)).get()!;
      const queuedMessages = chat.queued.filter((entry) => entry.taskNotice?.taskId !== taskId && entry.directResult?.taskId !== taskId);
      if (queuedMessages.length !== chat.queued.length) tx.update(agentExecutions).set({ queuedMessages }).where(eq(agentExecutions.id, conversationId)).run();
      closeTaskProgressWindows(tx, workspaceId, conversationId, taskId);
      // A direct result may already be in Chat history while its channel delivery is still pending.
      tx.update(chatSubmissions).set({ settled: true }).where(and(eq(chatSubmissions.workspaceId, workspaceId),
        eq(chatSubmissions.executionId, conversationId), eq(chatSubmissions.settled, false),
        sql`json_extract(${chatSubmissions.reference}, '$.agentMessageId') in (
          select json_extract(message.value, '$.id') from ${agentExecutions}, json_each(${displayMessagesColumn}) as message
          where ${agentExecutions.id} = ${conversationId} and json_extract(message.value, '$.agentMessage.backgroundTaskId') = ${taskId}
        )`)).run();
    }
    return { taskId, enabled, onCompletion };
  }, { behavior: 'immediate' });
}

/**
 * Record the task's observed state and, when it enters a notified state, queue one message to its Chat.
 * Repeated snapshots of the same state are ignored: the last recorded state per task decides, so a task that
 * is continued and settles again notifies again, while a duplicate publication does not.
 * Returns the Chat status when a message was queued, so the caller can start a turn for an idle Chat.
 */
export function queueChatTaskNotice(db: Database, workspaceId: string, task: ChatBackgroundTask): { chatStatus: AgentExecutionStatus } | undefined {
  return db.transaction((tx: Transaction) => {
    const chat = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, task.conversationId), eq(agentExecutions.agentId, CHAT_AGENT_ID))).get();
    if (!chat || conversationState(tx, workspaceId, chat.id) !== 'active') return undefined;
    const execution = taskRow(tx, workspaceId, task.executionId);
    const question = execution.status === 'waiting_for_input' ? execution.pendingQuestion : null;
    const state = JSON.stringify([execution.turnUserMessageId, execution.status, question?.id]);
    const last = tx.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, execution.id), eq(auditLogs.action, 'chat_task_notice.state')))
      .orderBy(desc(sql`${auditLogs}.rowid`)).get();
    if (last?.metadata.state === state) return undefined;
    tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'chat_task_notice.state', resource: execution.id, metadata: { state } }).run();
    // An answered or superseded question must not start a later Chat turn.
    const queued = chat.queuedMessages.filter((entry) => !(entry.taskNotice?.taskId === execution.id && entry.taskNotice.questionId));
    const binding = tx.select({ metadata: auditLogs.metadata }).from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.action, 'chat_agent.dispatched'), eq(auditLogs.resource, execution.id))).get();
    // A new direction interrupts the running turn and the task continues; that cancellation is not an outcome.
    const interrupted = execution.status === 'cancelled' && tx.select({ metadata: auditLogs.metadata }).from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, execution.id), eq(auditLogs.action, 'agent_execution.cancelled')))
      .orderBy(desc(sql`${auditLogs}.rowid`)).get()?.metadata.interrupt === true;
    if (binding?.metadata.onCompletion === 'silent' || interrupted || !NOTIFIED_STATUSES.includes(execution.status)) {
      if (queued.length !== chat.queuedMessages.length) tx.update(agentExecutions).set({ queuedMessages: queued }).where(eq(agentExecutions.id, chat.id)).run();
      return undefined;
    }
    const agentName = tx.select({ name: agents.name }).from(agents).where(eq(agents.id, execution.agentId)).get()?.name ?? execution.agentId;
    const result = execution.status === 'completed' ? completion(execution) : undefined;
    const directResult = binding?.metadata.onCompletion === 'deliver' && result?.outcome === 'fulfilled' ? { taskId: execution.id, agentName, summary: result.summary } : undefined;
    const summary = result?.summary ?? (execution.status === 'failed' ? clip(execution.error, TASK_NOTICE_SUMMARY_MAX) : '');
    const message = directResult && result ? result.text : chatTaskNoticeText({ taskId: execution.id, agentName, status: execution.status, summary, summaryClipped: result?.clipped, outcome: result?.outcome,
      taskRequest: execution.displayMessages.find((entry) => entry.role === 'user' && entry.id === execution.turnUserMessageId)?.content,
      ...(question ? { question: { id: question.id, question: question.question, options: question.options } } : {}) });
    const id = `queued_task_notice_${createHash('sha256').update(`${execution.id}:${state}:${last?.id ?? ''}`).digest('hex').slice(0, 24)}`;
    if (directResult && chat.status === 'completed' && !queued.length) {
      if (queued.length !== chat.queuedMessages.length) tx.update(agentExecutions).set({ queuedMessages: queued }).where(eq(agentExecutions.id, chat.id)).run();
      deliverChatTaskResult(tx, workspaceId, chat.id, chat.displayMessages, id, message, directResult);
      return undefined;
    }
    tx.update(agentExecutions).set({ queuedMessages: [...queued, { id, message, directResult, taskNotice: { taskId: execution.id, ...(question ? { questionId: question.id } : {}) }, mode: 'follow_up', createdAt: new Date().toISOString() }], updatedAt: new Date() })
      .where(eq(agentExecutions.id, chat.id)).run();
    return { chatStatus: chat.status };
  }, { behavior: 'immediate' });
}
