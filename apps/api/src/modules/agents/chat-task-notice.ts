import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { CHAT_AGENT_ID, type AgentExecutionStatus, type ChatBackgroundTask } from '@worklite/contracts';
import { agentExecutionColumns, agentExecutions, agents, auditLogs, type Database } from '@worklite/db';
import { conversationState } from './chat-conversation-lifecycle';

/**
 * A background task reports its state to the owning Chat as one short queued message. Channels never
 * render the task; Chat decides what the user sees and reads details on demand (read_background_progress).
 *
 * Only these states trigger Chat. Start is skipped (Chat just dispatched the task and knows about it) and
 * progress updates are skipped (they are stored for read_background_progress and would flood Chat).
 */
const NOTIFIED_STATUSES: readonly AgentExecutionStatus[] = ['completed', 'failed', 'cancelled', 'waiting_for_input'];
const STATUS_TEXT: Partial<Record<AgentExecutionStatus, string>> = { completed: '已完成', failed: '已失败', cancelled: '已取消', waiting_for_input: '等待用户输入' };
export const TASK_NOTICE_SUMMARY_MAX = 200;
const OPTION_MAX = 60;
const OPTIONS_MAX = 5;

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

const oneLine = (value: string) => value.replace(/[\p{Cc}\s]+/gu, ' ').trim();
function clip(value: string | undefined | null, max: number): string {
  const text = oneLine(value ?? '');
  const characters = Array.from(text);
  return characters.length > max ? `${characters.slice(0, max - 1).join('')}…` : text;
}

/** Latest reported result, else the final reply of the current turn; never the full process or tool output. */
function resultSummary(messages: ReturnType<typeof taskRow>['displayMessages'], taskId: string): string {
  const reported = messages.filter((message) => message.agentMessage?.executionId === taskId && message.agentMessage.format === 'result').at(-1);
  if (reported) return clip(reported.content, TASK_NOTICE_SUMMARY_MAX);
  const lastInput = messages.map((message) => message.role).lastIndexOf('user');
  const reply = messages.slice(lastInput + 1).filter((message) => message.role === 'assistant' && !message.agentMessage && message.content.trim()).at(-1);
  return clip(reply?.content, TASK_NOTICE_SUMMARY_MAX);
}

function taskRow(tx: Pick<Database, 'select'>, workspaceId: string, taskId: string) {
  return tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, taskId))).get()!;
}

/** Compact status payload for Chat. It carries identifiers and a bounded summary only. */
export function chatTaskNoticeText(input: { taskId: string; agentName: string; status: AgentExecutionStatus; summary?: string; question?: { id: string; question: string; options: string[] } }): string {
  const lines = ['[平台后台任务状态通知，不是用户消息]', `任务 ID: ${input.taskId}`, `Agent: ${clip(input.agentName, 60)}`, `状态: ${STATUS_TEXT[input.status] ?? input.status}`];
  if (input.question) {
    lines.push(`问题 ID: ${input.question.id}`, `问题: ${clip(input.question.question, TASK_NOTICE_SUMMARY_MAX)}`);
    const options = input.question.options.slice(0, OPTIONS_MAX).map((option, index) => `${index + 1}. ${clip(option, OPTION_MAX)}`);
    if (options.length) lines.push(`选项: ${options.join('  ')}${input.question.options.length > OPTIONS_MAX ? ' …' : ''}`);
  } else if (input.summary) lines.push(`摘要: ${input.summary}`);
  lines.push('请用一两句话告知用户。需要详情时用 read_background_progress 并传入任务 ID；只有用户给出答案后才能用 answer_background_question 回答。');
  return lines.join('\n');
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
    const state = `${execution.status}:${question?.id ?? ''}`;
    const last = tx.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, execution.id), eq(auditLogs.action, 'chat_task_notice.state')))
      .orderBy(desc(sql`${auditLogs}.rowid`)).get();
    if (last?.metadata.state === state) return undefined;
    tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'chat_task_notice.state', resource: execution.id, metadata: { state } }).run();
    if (!NOTIFIED_STATUSES.includes(execution.status)) return undefined;
    const agentName = tx.select({ name: agents.name }).from(agents).where(eq(agents.id, execution.agentId)).get()?.name ?? execution.agentId;
    const summary = execution.status === 'completed' ? resultSummary(execution.displayMessages, execution.id) : execution.status === 'failed' ? clip(execution.error, TASK_NOTICE_SUMMARY_MAX) : '';
    const message = chatTaskNoticeText({ taskId: execution.id, agentName, status: execution.status, summary,
      ...(question ? { question: { id: question.id, question: question.question, options: question.options } } : {}) });
    const id = `queued_task_notice_${createHash('sha256').update(`${execution.id}:${state}:${last?.id ?? ''}`).digest('hex').slice(0, 24)}`;
    tx.update(agentExecutions).set({ queuedMessages: [...chat.queuedMessages, { id, message, mode: 'follow_up', createdAt: new Date().toISOString() }], updatedAt: new Date() })
      .where(eq(agentExecutions.id, chat.id)).run();
    return { chatStatus: chat.status };
  }, { behavior: 'immediate' });
}
