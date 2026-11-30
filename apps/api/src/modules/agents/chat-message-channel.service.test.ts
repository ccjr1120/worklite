import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHAT_AGENT_ID, CHAT_MESSAGE_MAX_BYTES, REPORT_BACKGROUND_TASK_TOOL, chatProgressText, chatTerminalSummary } from '@worklite/contracts';
import { createDb, initializeDatabase, agentExecutions, agentExecutionColumns, agentExecutionEvents, agents, artifacts, auditLogs, chatChannels, chatConversationSessions, chatSubmissions, externalChats, type Database } from '@worklite/db';
import { eq } from 'drizzle-orm';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { platformInputIssues } from './platform-failure';
import { chatDeliveryPolicy } from './chat-delivery-policy';

let db: Database;
let service: ChatMessageChannelService;
const source = { workspaceId: 'workspace_personal', executionId: 'worker' };
const note = { format: 'note', payload: { text: '实质发现' } };
const progress = { format: 'progress', payload: { text: '模型自述不得渲染', items: [{ kind: 'agent', id: 'worker', title: '@Agent', status: 'running', stage: '实现', progress: '已完成接口' }] } };
function row(id = 'chat') { return db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, id)).get()!; }
function sent() { return db.select().from(auditLogs).where(eq(auditLogs.action, 'background_task.reported')).all(); }
beforeEach(async () => {
  db = createDb(':memory:'); await initializeDatabase(db);
  db.update(chatChannels).set({ wechatEnabled: true, wechatStatus: 'connected' }).run();
  db.insert(agents).values({ id: 'agent', workspaceId: source.workspaceId, name: 'Agent', systemPrompt: '', responsibility: '', model: '' }).run();
  db.insert(chatConversationSessions).values([{ id: 'chat', workspaceId: source.workspaceId }, { id: 'other', workspaceId: source.workspaceId }]).run();
  db.insert(agentExecutions).values([
    { id: 'chat', workspaceId: source.workspaceId, agentId: CHAT_AGENT_ID, status: 'completed' },
    { id: 'other', workspaceId: source.workspaceId, agentId: CHAT_AGENT_ID, status: 'running' },
    { id: 'worker', workspaceId: source.workspaceId, agentId: 'agent', conversationId: 'chat', status: 'running' },
  ]).run();
  db.insert(auditLogs).values({ id: 'binding', workspaceId: source.workspaceId, resource: 'worker', action: 'chat_agent.dispatched', metadata: { conversationId: 'chat' } }).run();
  service = new ChatMessageChannelService(db);
});
afterEach(() => db.$client.close());

describe('task-scoped Agent reporting', () => {
  it('isolates channel subscriber failures and preserves the task report', async () => {
    service.subscribe(() => { throw new Error('transport failed'); });
    const received: unknown[] = [];
    service.subscribe((event) => received.push(event));
    expect(await service.send(source, note)).toMatchObject({ status: 'accepted' });
    expect(received).toHaveLength(1);
    expect(row().displayMessages).toEqual([]);
    expect(row('worker').displayMessages.at(-1)!.content).toBe('实质发现');
  });
  it('accepts an answer arriving during publication without losing the execution waiter', async () => {
    service.subscribe((event) => {
      if (event.data.kind === 'agent_message' && event.data.format === 'question') service.answer(source.workspaceId, 'worker', event.data.messageId, 'Immediate answer');
    });
    const result = await service.execute(source, { format: 'question', payload: { question: 'Ready?' } }, new AbortController().signal);
    expect(JSON.parse(result)).toMatchObject({ answer: 'Immediate answer' });
    expect(row().pendingQuestion).toBeNull();
    expect(row('worker').status).toBe('running');
  });
  it('appends assistant provenance without changing turn state, model context or queued input', async () => {
    db.update(agentExecutions).set({ status: 'running' }).where(eq(agentExecutions.id, 'chat')).run();
    const before = row(); const receipt = await service.send(source, note);
    expect(receipt).toMatchObject({ status: 'accepted', seq: 1 });
    expect(row()).toMatchObject({ status: 'running', modelMessages: before.modelMessages, queuedMessages: before.queuedMessages });
    expect(row('worker').displayMessages[0]).toMatchObject({ role: 'assistant', content: '实质发现', agentMessage: { executionId: 'worker', agentName: 'Agent', format: 'note', seq: 1, late: false } });
    expect(row('other').displayMessages).toEqual([]);
    expect(db.select().from(agentExecutionEvents).all()[0]).toMatchObject({ kind: 'agent_message', executionId: 'worker' });
  });
  it.each(['conversationId', 'executionId', 'status', 'seq'])('rejects caller supplied %s at schema and service boundaries', async (key) => {
    const input = { ...note, [key]: 'other' };
    expect(platformInputIssues(input, REPORT_BACKGROUND_TASK_TOOL.inputSchema).length).toBeGreaterThan(0);
    expect(await service.send(source, input)).toMatchObject({ status: 'rejected', reason: 'invalid_schema' });
    expect(row('other').displayMessages).toEqual([]);
  });
  it('deduplicates keyed and hash retries, including simultaneous calls, and allocates monotonic seq', async () => {
    const results = await Promise.all([service.send(source, note), service.send(source, note), service.send(source, { ...note, dedupeKey: 'stable' }), service.send(source, { ...note, dedupeKey: 'stable' })]);
    expect(results.map((item) => item.seq)).toEqual([1, 1, 2, 2]);
    expect(row('worker').displayMessages).toHaveLength(2); expect(sent()).toHaveLength(2);
    const restarted = new ChatMessageChannelService(db);
    expect(await restarted.send(source, note)).toEqual(results[0]);
  });
  it('records a task report even when a previous Chat delivery used the same key', async () => {
    const dedupeKey = 'existing';
    const previous = createHash('sha256').update(`${source.workspaceId}:${source.executionId}:${dedupeKey}`).digest('hex');
    db.insert(auditLogs).values({ id: `chat_message:${previous}`, workspaceId: source.workspaceId, resource: source.executionId,
      action: 'chat_message.sent', metadata: { receipt: { status: 'accepted', seq: 1, messageId: 'old-chat-message' } } }).run();
    const receipt = await service.send(source, { ...note, dedupeKey });
    expect(receipt).toMatchObject({ status: 'accepted', seq: 1 });
    expect(receipt.messageId).not.toBe('old-chat-message');
    expect(row('worker').displayMessages).toMatchObject([{ id: receipt.messageId, content: note.payload.text }]);
    expect(row().displayMessages).toEqual([]);
  });

  it('hashes equivalent structured content independently of object property order', async () => {
    const first = await service.send(source, progress);
    const second = await service.send(source, { payload: { items: [{ progress: '已完成接口', stage: '实现', status: 'running', title: '@Agent', id: 'worker', kind: 'agent' }], text: '模型自述不得渲染' }, format: 'progress' });
    expect(second).toEqual(first); expect(sent()).toHaveLength(1);
  });

  it('rejects and audits out-of-order trusted source sequence without writing transcript', async () => {
    await service.send({ ...source, seq: 4 }, note);
    expect(await service.send({ ...source, seq: 3 }, { ...note, payload: { text: 'late sequence' } })).toMatchObject({ status: 'rejected', reason: 'out_of_order', seq: 3 });
    expect(row('worker').displayMessages).toHaveLength(1);
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'background_task.report_rejected')).get()!.metadata).toMatchObject({ reason: 'out_of_order', seq: 3 });
  });
  it('accepts late note/progress with provenance, but rejects terminal result/question', async () => {
    db.update(agentExecutions).set({ status: 'failed', errorCode: 'internal' }).where(eq(agentExecutions.id, 'worker')).run();
    expect(await service.send(source, note)).toMatchObject({ status: 'accepted' });
    expect(await service.send(source, progress)).toMatchObject({ status: 'accepted' });
    expect(row('worker').displayMessages.every((message) => message.agentMessage?.late)).toBe(true);
    expect(await service.send(source, { format: 'result', payload: { text: '假成功' } })).toMatchObject({ reason: 'execution_terminal' });
    expect(await service.send(source, { format: 'question', payload: { question: '继续？' } })).toMatchObject({ reason: 'execution_terminal' });
    expect(row('worker').status).toBe('failed'); expect(row().status).toBe('completed');
  });
  it('enforces UTF-8 byte limits rather than character counts', async () => {
    expect(await service.send(source, { ...note, payload: { text: '中'.repeat(Math.floor(CHAT_MESSAGE_MAX_BYTES / 3) + 1) } })).toMatchObject({ reason: 'message_too_large' });
    expect(await service.send(source, { ...note, payload: { text: '中'.repeat(Math.floor(CHAT_MESSAGE_MAX_BYTES / 3)) } })).toMatchObject({ status: 'accepted' });
  });
  it('coalesces task progress and leaves only the latest change pending for WeChat', async () => {
    db.insert(externalChats).values({ id: 'wx', workspaceId: source.workspaceId, channel: 'wechat', externalId: 'u', userId: 'u', contextToken: 'valid', executionId: 'chat' }).run();
    db.update(chatConversationSessions).set({ instanceId: 'wechat' }).where(eq(chatConversationSessions.id, 'chat')).run();
    const first = await service.send(source, progress);
    const second = await service.send(source, { ...progress, payload: { ...progress.payload, items: [{ ...progress.payload.items[0], progress: '新的进展' }] } });
    expect(second).toMatchObject({ status: 'accepted', seq: 2, messageId: first.messageId, merged: true });
    expect(row('worker').displayMessages).toHaveLength(1);
    const windows = db.select().from(chatSubmissions).all();
    expect(windows.filter((row) => !row.settled)).toMatchObject([{ reference: { taskProgress: { taskId: 'worker', text: expect.stringContaining('新的进展') } } }]);
    expect(row().displayMessages).toEqual([]);
    expect(row('worker').displayMessages[0].content).toContain('新的进展');
    expect(row('worker').displayMessages[0].content).not.toContain('模型自述');
  });
  it('does not consume an existing pending question with a note', async () => {
    const question = { id: 'existing', question: '回答？', options: [], createdAt: new Date().toISOString() };
    db.update(agentExecutions).set({ status: 'waiting_for_input', pendingQuestion: question }).where(eq(agentExecutions.id, 'chat')).run();
    await service.send(source, note);
    expect(row()).toMatchObject({ status: 'waiting_for_input', pendingQuestion: question });
    expect(await service.send(source, { format: 'question', payload: { question: '独立问题？' } })).toMatchObject({ status: 'accepted' });
    expect(row()).toMatchObject({ status: 'waiting_for_input', pendingQuestion: question });
    expect(row('worker').pendingQuestion?.question).toBe('独立问题？');
  });
  it('commits the question event and its owning execution state atomically, then resumes the same live operation', async () => {
    const events: unknown[] = []; service.subscribe((event) => events.push(event));
    const controller = new AbortController();
    const pending = service.execute(source, { format: 'question', payload: { question: '选择方案？', options: ['A', 'B'] } }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(row()).toMatchObject({ status: 'completed', pendingQuestion: null });
    expect(row('worker').status).toBe('waiting_for_input');
    expect(events).toHaveLength(1);
    const id = row('worker').pendingQuestion!.id;
    expect(() => service.answer(source.workspaceId, 'other', id, 'A')).toThrow();
    service.answer(source.workspaceId, 'worker', id, 'A');
    expect(JSON.parse(await pending)).toMatchObject({ status: 'accepted', answer: 'A' });
    expect(row()).toMatchObject({ status: 'completed', pendingQuestion: null });
    expect(row('worker')).toMatchObject({ status: 'running', pendingQuestion: null });
    expect(row().modelMessages).toEqual([]);
  });
  it('rolls back question state and transcript if its event cannot commit', async () => {
    db.$client.exec("CREATE TRIGGER reject_agent_message BEFORE INSERT ON agent_execution_events BEGIN SELECT RAISE(ABORT, 'write failed'); END");
    await expect(service.send(source, { format: 'question', payload: { question: 'Q' } })).rejects.toThrow('write failed');
    expect(row()).toMatchObject({ status: 'completed', pendingQuestion: null, displayMessages: [] });
    expect(row('worker').status).toBe('running'); expect(sent()).toHaveLength(0);
  });
  it('rejects invalid questions and prevents reports targeting Chat', async () => {
    expect(await service.send(source, { format: 'question', payload: { text: '幽灵问题' } })).toMatchObject({ reason: 'invalid_schema' });
    db.delete(auditLogs).where(eq(auditLogs.id, 'binding')).run();
    db.update(agentExecutions).set({ conversationId: null }).where(eq(agentExecutions.id, 'worker')).run();
    expect(await service.send(source, note)).toMatchObject({ status: 'accepted' });
    db.insert(externalChats).values({ id: 'wx', workspaceId: source.workspaceId, channel: 'wechat', externalId: 'u', userId: 'u', executionId: 'chat' }).run();
    expect(await service.send({ ...source, executionId: 'chat' }, note)).toMatchObject({ status: 'rejected', reason: 'invalid_execution_scope' });
    expect(row().displayMessages).toEqual([]);
  });
  it('persists canonical output even when the external adapter is disabled or expired', async () => {
    db.insert(externalChats).values({ id: 'wx', workspaceId: source.workspaceId, channel: 'wechat', externalId: 'u', userId: 'u', contextToken: 'known-context', executionId: 'chat' }).run();
    db.update(chatConversationSessions).set({ instanceId: 'wechat' }).where(eq(chatConversationSessions.id, 'chat')).run();
    db.update(chatChannels).set({ wechatEnabled: false }).run();
    expect(await service.send(source, note)).toMatchObject({ status: 'accepted' });
    db.update(chatChannels).set({ wechatEnabled: true, wechatStatus: 'error' }).run();
    expect(await service.send(source, { ...note, dedupeKey: 'after-expiry' })).toMatchObject({ status: 'accepted' });
    expect(row('worker').displayMessages).toHaveLength(2);
    expect(db.select().from(chatSubmissions).all()).toEqual([]);
  });

  it('delivers only registered workspace artifacts and records a result without claiming completion', async () => {
    db.insert(artifacts).values({ id: 'art_report', workspaceId: source.workspaceId, name: 'report.md', format: 'markdown', content: 'report' }).run();
    expect(await service.send(source, { format: 'artifact', payload: { artifactId: 'art_missing' } })).toMatchObject({ reason: 'artifact_unavailable' });
    expect(await service.send(source, { format: 'result', payload: { text: '报告', attachments: ['art_report'] } })).toMatchObject({ status: 'accepted' });
    expect(row('worker').displayMessages[0].content).toContain('[report.md](/api/artifacts/art_report/content?download=true)');
    expect(row('worker').status).toBe('running'); expect(sent()[0].metadata.format).toBe('result');
  });
});

describe('channel rendering and policy', () => {
  it('preserves all structured progress items independently of transport limits', () => {
    const report = { items: Array.from({ length: 100 }, (_, i) => ({ kind: 'agent' as const, id: String(i), title: `@Agent-${i}`, status: 'running', stage: '实现', progress: '完整字段'.repeat(50) })) };
    const text = chatProgressText(report, '2026-11-13T10:00:00Z');
    expect(Buffer.byteLength(text)).toBeGreaterThan(3500); expect(text).toContain('@Agent-99'); expect(text).not.toContain('…另有'); expect(text).toContain('完整字段'.repeat(50));
    expect(chatTerminalSummary('completed')).toBe('完成（无结果输出）'); expect(chatTerminalSummary('failed', 'provider')).toBe('失败：provider'); expect(chatTerminalSummary('cancelled')).toBe('已取消');
  });
  it('captures package policy per invocation and preserves mechanical constraints', () => {
    const skills = [{ name: 'chat-delivery', instructions: '仅在方向转折时汇报' }];
    const activePolicy = chatDeliveryPolicy(skills);
    skills[0].instructions = '每个里程碑汇报';
    expect(activePolicy).toContain('仅在方向转折时汇报'); expect(activePolicy).not.toContain('每个里程碑汇报');
    expect(chatDeliveryPolicy(skills)).toContain('每个里程碑汇报'); expect(activePolicy).toContain('cannot be overridden');
  });
});

describe('question retry lifecycle', () => {
  it('shares a pending question waiter and replays the recorded answer after restart', async () => {
    const input = { format: 'question', payload: { question: 'Continue?' }, dedupeKey: 'q' };
    const controller = new AbortController();
    const first = service.execute(source, input, controller.signal);
    const retry = service.execute(source, input, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const questionId = row('worker').pendingQuestion!.id;
    service.answer(source.workspaceId, 'worker', questionId, 'yes');
    expect(await first).toBe(await retry);
    expect(await new ChatMessageChannelService(db).execute(source, input, controller.signal)).toBe(await first);
    expect(row('worker').displayMessages.filter((message) => message.agentMessage?.format === 'question')).toHaveLength(1);
  });
});


describe('invocation-scoped result delivery', () => {
  it('counts an accepted result, but neither a note nor an old deduplicated receipt', async () => {
    const controller = new AbortController();
    const result = { format: 'result', payload: { text: 'Completed report' }, dedupeKey: 'old-result' };
    await service.send(source, result);
    const turn = service.forTurn(source, controller.signal);
    expect(turn.hasDeliveredResult()).toBe(false);
    await turn.execute(note);
    expect(turn.hasDeliveredResult()).toBe(false);
    await turn.execute(result);
    expect(turn.hasDeliveredResult()).toBe(false);
    // Another port (e.g. a child invocation) cannot satisfy this invocation.
    await service.forTurn(source, controller.signal).execute({ ...result, dedupeKey: 'child-result' });
    expect(turn.hasDeliveredResult()).toBe(false);
    await turn.execute({ ...result, dedupeKey: 'current-result' });
    expect(turn.hasDeliveredResult()).toBe(true);
    expect(service.forTurn(source, controller.signal).hasDeliveredResult()).toBe(false);
  });

  it('requires a fresh answer in a new invocation even when the question reuses its dedupe key', async () => {
    const input = { format: 'question', payload: { question: '继续？' }, dedupeKey: 'confirm' };
    let answer = '确认';
    service.subscribe(({ data }) => {
      if (data.kind === 'agent_message' && data.format === 'question') service.answer(source.workspaceId, 'worker', data.messageId, answer);
    });
    const signal = new AbortController().signal;
    const first = service.forTurn(source, signal);
    const confirmed = JSON.parse(await first.execute(input));
    expect(confirmed.answer).toBe('确认');
    expect(JSON.parse(await first.execute(input))).toEqual(confirmed);
    answer = '暂缓';
    const second = JSON.parse(await service.forTurn(source, signal).execute(input));
    expect(second.answer).toBe('暂缓');
    expect(second.messageId).not.toBe(confirmed.messageId);
  });

  it('does not count a rejected result as delivery', async () => {
    const turn = service.forTurn({ ...source, executionId: 'missing' }, new AbortController().signal);
    expect(JSON.parse(await turn.execute({ format: 'result', payload: { text: 'Report' } }))).toMatchObject({ status: 'rejected' });
    expect(turn.hasDeliveredResult()).toBe(false);
  });
});
