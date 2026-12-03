import { agentExecutionColumns, agentExecutions, agents, auditLogs, chatConversationSessions, createDb, initializeDatabase, type Database } from '@worklite/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { CHAT_AGENT_ID, type AgentExecutionStatus } from '@worklite/contracts';
import { findChatBackgroundTask } from './chat-background-tasks';
import { chatTaskNoticeText, queueChatTaskNotice, TASK_NOTICE_RESULT_MAX } from './chat-task-notice';

const workspaceId = 'workspace_personal';
let db: Database;

beforeEach(async () => {
  db = createDb(':memory:'); await initializeDatabase(db);
  db.insert(agents).values({ id: 'lead', workspaceId, name: 'qcoder', kind: 'custom', responsibility: 'Work', systemPrompt: 'Work', model: 'provider/model' } as never).run();
  db.insert(chatConversationSessions).values({ id: 'chat', workspaceId }).run();
  db.insert(agentExecutions).values({ id: 'chat', workspaceId, agentId: CHAT_AGENT_ID, status: 'completed' }).run();
  db.insert(agentExecutions).values({ id: 'task', workspaceId, agentId: 'lead', conversationId: 'chat', status: 'running' }).run();
  db.insert(auditLogs).values({ id: 'bind', workspaceId, action: 'chat_agent.dispatched', resource: 'task', metadata: { conversationId: 'chat', toolCallId: 'call', agentId: 'lead', agentName: 'qcoder', invocationId: 'task' } }).run();
});
afterEach(() => db.$client.close());

const setTask = (patch: Partial<typeof agentExecutions.$inferInsert>) => db.update(agentExecutions).set(patch).where(eq(agentExecutions.id, 'task')).run();
const notify = () => queueChatTaskNotice(db, workspaceId, findChatBackgroundTask(db, workspaceId, 'task')!);
const queued = () => db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()!.queuedMessages.map((entry) => entry.message);

describe('Chat task state notice', () => {
  it.each<AgentExecutionStatus>(['completed', 'failed', 'cancelled', 'waiting_for_input'])('keeps a silent %s task out of the Chat queue', (status) => {
    db.update(auditLogs).set({ metadata: { conversationId: 'chat', onCompletion: 'silent' } }).where(eq(auditLogs.id, 'bind')).run();
    setTask({ status });
    expect(notify()).toBeUndefined();
    expect(queued()).toEqual([]);
  });

  it.each(['partial', 'blocked', undefined] as const)('returns an incomplete or unassessed deliver-mode report to Chat (%s)', (outcome) => {
    db.update(auditLogs).set({ metadata: { onCompletion: 'deliver' } }).where(eq(auditLogs.id, 'bind')).run();
    const createdAt = new Date().toISOString();
    setTask({ status: 'completed', turnUserMessageId: 'u', displayMessages: [
      { id: 'u', role: 'user', content: '读取小程序审核状态', createdAt },
      { id: 'r', role: 'assistant', content: '工具可用，但没有读取到审核状态', createdAt,
        agentMessage: { format: 'result', payload: { text: '工具可用，但没有读取到审核状态', summary: '工具已就绪', outcome },
          executionId: 'task', agentName: '小程序', seq: 1, late: false } },
    ] });
    expect(notify()).toEqual({ chatStatus: 'completed' });
    expect(notify()).toBeUndefined();
    const [notice] = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()!.queuedMessages;
    expect(notice?.directResult).toBeUndefined();
    expect(notice?.message).toContain('读取小程序审核状态');
    expect(notice?.message).toContain('没有读取到审核状态');
  });

  it('does not notify for the started state or repeated running snapshots', () => {
    expect(notify()).toBeUndefined();
    expect(notify()).toBeUndefined();
    expect(queued()).toEqual([]);
  });

  it.each<[AgentExecutionStatus, string]>([['completed', '已完成'], ['failed', '已失败'], ['cancelled', '已取消']])('notifies once when the task becomes %s', (status, text) => {
    notify();
    setTask({ status, error: status === 'failed' ? 'boom' : null });
    expect(notify()).toEqual({ chatStatus: 'completed' });
    expect(notify()).toBeUndefined();
    expect(notify()).toBeUndefined();
    expect(queued()).toHaveLength(1);
    expect(queued()[0]).toContain(`状态: ${text}`);
    expect(queued()[0]).toContain('任务 ID: task');
    expect(queued()[0]).toContain('Agent: qcoder');
  });

  it('notifies again after the task is continued and settles again', () => {
    notify(); setTask({ status: 'completed' }); notify();
    notify(); setTask({ status: 'running' }); expect(notify()).toBeUndefined();
    setTask({ status: 'completed' }); notify(); notify();
    expect(queued()).toHaveLength(2);
  });

  it('sends a waiting question with its id once and notifies for a new question', () => {
    const pending = (id: string, question: string) => ({ id, chatMessageExecutionId: 'task', question, options: ['main', 'dev'], createdAt: new Date().toISOString() });
    setTask({ status: 'waiting_for_input', pendingQuestion: pending('q1', 'Which branch?') });
    notify(); notify();
    expect(queued()).toHaveLength(1);
    expect(queued()[0]).toContain('问题 ID: q1');
    expect(queued()[0]).toContain('问题: Which branch?');
    expect(queued()[0]).toContain('1. main  2. dev');
    setTask({ status: 'waiting_for_input', pendingQuestion: pending('q2', 'Merge now?') });
    notify();
    expect(queued()).toEqual([expect.stringContaining('问题 ID: q2')]);
    setTask({ status: 'running', pendingQuestion: null });
    notify();
    expect(queued()).toEqual([]);
  });

  it('carries a bounded multi-line result and points to the full report only when it was cut', () => {
    const detail = `第一行\n${'很长的工具输出 '.repeat(2000)}\n结尾`;
    setTask({ status: 'completed', displayMessages: [
      { id: 'u', role: 'user', content: '做任务', createdAt: new Date().toISOString() },
      { id: 'a', role: 'assistant', content: detail, createdAt: new Date().toISOString() },
    ] });
    notify();
    const [message] = queued();
    expect(message).toContain('结果:\n第一行\n');
    expect(message).not.toContain('\n结尾');
    expect(message!.length).toBeLessThan(TASK_NOTICE_RESULT_MAX + 400);
    expect(message).toContain('read_background_progress');
  });

  it('omits the report hint when the whole result fits', () => {
    setTask({ status: 'completed', displayMessages: [
      { id: 'u', role: 'user', content: '做任务', createdAt: new Date().toISOString() },
      { id: 'a', role: 'assistant', content: '完成：\n- 构建通过', createdAt: new Date().toISOString() },
    ] });
    notify();
    expect(queued()[0]).toContain('结果:\n完成：\n- 构建通过');
    expect(queued()[0]).not.toContain('read_background_progress');
  });

  it('stays silent when a new direction interrupts the task turn', () => {
    notify();
    db.insert(auditLogs).values({ id: 'cancel', workspaceId, action: 'agent_execution.cancelled', resource: 'task', metadata: { agentId: 'lead', interrupt: true } }).run();
    setTask({ status: 'cancelled' });
    expect(notify()).toBeUndefined();
    expect(queued()).toEqual([]);
  });

  it('skips closed conversations and unknown conversations', () => {
    notify();
    setTask({ status: 'completed' });
    db.update(chatConversationSessions).set({ state: 'terminated' }).where(eq(chatConversationSessions.id, 'chat')).run();
    expect(notify()).toBeUndefined();
    expect(queued()).toEqual([]);
  });

  it('formats a bounded message from long names and many options', () => {
    const text = chatTaskNoticeText({ taskId: 't', agentName: 'x'.repeat(500), status: 'waiting_for_input',
      question: { id: 'q', question: 'q'.repeat(1000), options: Array.from({ length: 20 }, (_, index) => `option-${index}-${'y'.repeat(200)}`) } });
    expect(text.length).toBeLessThan(1500);
    expect(text).toContain('…');
  });
});
