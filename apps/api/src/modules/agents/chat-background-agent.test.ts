import { agentExecutionColumns, agentExecutionEvents, agentExecutions, agents, agentToolCalls, agentRuntimeSessions, agentRuntimeRuns, agentRuntimeEvents, auditLogs, chatSubmissions, chatConversationSessions, externalChats, workspaces, createDb, initializeDatabase, type Database } from '@worklite/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq, and } from 'drizzle-orm';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { ChatAttachmentsService } from './chat-attachments.service';
import { parseAttachmentBlock } from './chat-attachment-paths';

import { CHAT_AGENT_ID, type AgentExecutionStatus } from '@worklite/contracts';
import type { AgentCollaborationService } from './agent-collaboration.service';
import { AgentExecutionsService } from './agent-executions.service';
import { ChatConversationsService } from './chat-conversations.service';

const gateway = vi.hoisted(() => ({ generateAgentStep: vi.fn() }));
vi.mock('@worklite/model-gateway', async (original) => ({ ...await original<typeof import('@worklite/model-gateway')>(), createModelGateway: () => gateway }));
let db: Database;
let service: AgentExecutionsService;
afterEach(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); db?.$client.close(); vi.restoreAllMocks(); gateway.generateAgentStep.mockReset(); });

async function setup() {
  db = createDb(':memory:'); await initializeDatabase(db);
  db.insert(agents).values({ id: 'lead', workspaceId: 'workspace_personal', name: 'qcoder', kind: 'custom', responsibility: 'Investigate', systemPrompt: 'Investigate', model: 'provider/model', collaboration: { subAgentIds: [], capabilities: [], publicModels: ['provider/model'] } }).run();
  db.insert(chatConversationSessions).values({ id: 'chat', workspaceId: 'workspace_personal' }).run();
  db.insert(agentExecutions).values({ id: 'chat', workspaceId: 'workspace_personal', agentId: CHAT_AGENT_ID, status: 'running', phase: 'skill', capabilitySnapshot: { agent: { id: CHAT_AGENT_ID, providerId: 'provider', model: 'model', systemPrompt: 'Chat' }, skills: [] } as never, modelMessages: [{ role: 'user', content: 'Do the task' }, { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'model-call', toolName: 'run_agent', input: { agentId: 'lead', task: 'Investigate', mode: 'new' } }] }] }).run();
  db.insert(agentToolCalls).values({ id: 'dispatch', executionId: 'chat', workspaceId: 'workspace_personal', agentId: CHAT_AGENT_ID, toolCallId: 'model-call', toolName: 'builtin', mcpToolName: 'run_agent', workingDirectory: '', input: { agentId: 'lead', task: 'Investigate', mode: 'new' }, status: 'running' }).run();
  let finish!: (value: string) => void;
  let fail!: (error: Error) => void;
  const work = new Promise<string>((resolve, reject) => { finish = resolve; fail = reject; });
  const collaboration = { message: vi.fn(() => ({ status: 'queued', messageId: 'dispatch' })), list: () => [{ id: 'lead', name: 'qcoder' }], run: vi.fn<AgentCollaborationService['run']>(() => work) };
  const resources = { reconcileWorkspaceSkills: async () => {}, providerRuntime: async () => ({ provider: { id: 'provider', adapter: 'openai', apiKey: 'key' }, model: 'model', protocol: 'openai/responses' }) };
  const unused = {} as never;
  service = new AgentExecutionsService(db, { getWorkspace: async () => ({ id: 'workspace_personal' }) } as never, resources as never, unused, { discover: async () => [] } as never, unused, unused, unused, { describe: () => undefined, load: () => undefined } as never, { notify: () => {} } as never, unused, collaboration as never);
  gateway.generateAgentStep.mockResolvedValue({ text: 'Accepted.', responseMessages: [{ role: 'assistant', content: [{ type: 'text', text: 'Accepted.' }] }], toolCalls: [], finishReason: 'stop', contextDropped: 0 });
  const internal = service as unknown as {
    executeToolCall(request: unknown, slug: string, workspace: string, agent: string, execution: string, call: string): Promise<void>;
  };
  return { internal, collaboration, finish, fail };
}

describe('background Agent dispatch from Chat', () => {
  function bindChannel(channel: 'wechat', workspaceId = 'workspace_personal') {
    db.insert(externalChats).values({ id: 'bound-chat', workspaceId, channel, externalId: 'user', userId: 'user', executionId: 'chat' }).run();
    db.update(chatConversationSessions).set({ instanceId: channel }).where(and(eq(chatConversationSessions.id, 'chat'), eq(chatConversationSessions.workspaceId, workspaceId))).run();
  }

  it('forwards child-control instructions to the original Agent without continuing or cancelling its execution', async () => {
    const { internal, collaboration } = await setup();
    db.insert(agentExecutions).values({ id: 'owning-execution', workspaceId: 'workspace_personal', agentId: 'lead', status: 'running' }).run();
    db.update(agentToolCalls).set({ input: { agentId: 'lead', task: 'Pause your implementation child', mode: 'message', executionId: 'owning-execution' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    const continuation = vi.spyOn(service, 'continue');
    const cancellation = vi.spyOn(service, 'controlSubAgent');
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(collaboration.message).toHaveBeenCalledExactlyOnceWith('workspace_personal', 'owning-execution', 'lead', 'Pause your implementation child', 'dispatch');
    expect(continuation).not.toHaveBeenCalled();
    expect(cancellation).not.toHaveBeenCalled();
    expect(collaboration.run).not.toHaveBeenCalled();
    expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(2);
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'owning-execution')).get()?.status).toBe('running');
    expect(JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.output)).toMatchObject({ status: 'queued', executionId: 'owning-execution' });
  });

  it.each(['control_agent_instance', 'cancel_agent_execution'])('rejects direct child controls from old %s tool records', async (name) => {
    const { internal, collaboration } = await setup();
    db.update(agentToolCalls).set({ mcpToolName: name, input: { agentId: 'lead', executionId: 'owning-execution', runId: 'child', action: 'pause' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    const control = vi.spyOn(service, 'controlSubAgent');
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()?.status).toBe('failed');
    expect(control).not.toHaveBeenCalled();
    expect(collaboration.message).not.toHaveBeenCalled();
    expect(collaboration.run).not.toHaveBeenCalled();
  });

  it('reads and answers a task-owned question through explicit Chat tools', async () => {
    const { internal } = await setup();
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    const taskId = JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.output).executionId;
    const channel = (service as unknown as { chatMessages: import('./chat-message-channel.service').ChatMessageChannelService }).chatMessages;
    const waiting = channel.execute({ workspaceId: 'workspace_personal', executionId: taskId }, {
      format: 'question', payload: { question: 'Which branch?', options: ['main', 'release'] },
    }, new AbortController().signal);
    const task = () => service.get({} as never, 'personal', 'lead', taskId);
    await vi.waitFor(async () => expect((await task()).pendingQuestion).toMatchObject({ question: 'Which branch?' }));
    const questionId = (await task()).pendingQuestion!.id;
    expect(await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat')).toMatchObject({
      status: 'completed', conversationStatus: 'waiting_for_input', pendingQuestion: null, messages: [],
    });

    vi.spyOn(service as unknown as { resumeAfterToolCalls: () => Promise<void> }, 'resumeAfterToolCalls').mockResolvedValue();
    const call = async (id: string, tool: string, input: Record<string, unknown>) => {
      db.insert(agentToolCalls).values({ id, executionId: 'chat', workspaceId: 'workspace_personal', agentId: CHAT_AGENT_ID,
        toolCallId: id, toolName: 'builtin', mcpToolName: tool, workingDirectory: '', input, status: 'running' }).run();
      await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', id);
      return JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, id)).get()!.output);
    };
    expect(await call('read', 'read_background_progress', { taskId })).toMatchObject({ items: [
      { taskId, status: 'waiting_for_input', pendingQuestion: { id: questionId, question: 'Which branch?', options: ['main', 'release'] } },
    ] });
    expect(await call('wrong', 'answer_background_question', { taskId: 'another-task', questionId, answer: 'main' })).toHaveProperty('failure');
    expect(await call('answer', 'answer_background_question', { taskId, questionId, answer: 'main' })).toMatchObject({ status: 'accepted' });
    expect(JSON.parse(await waiting)).toMatchObject({ answer: 'main' });
    expect((await task()).pendingQuestion).toBeNull();
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
  });

  it('sends Chat one state message for a question, none for progress, and starts an idle Chat turn once', async () => {
    const { internal } = await setup();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    const schedule = vi.spyOn(service, 'schedule').mockImplementation(() => {});
    const taskId = JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.output).executionId;
    const channel = (service as unknown as { chatMessages: import('./chat-message-channel.service').ChatMessageChannelService }).chatMessages;
    const queued = () => db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()!.queuedMessages.map((entry) => entry.message);
    const source = { workspaceId: 'workspace_personal', executionId: taskId };
    await channel.send(source, { format: 'progress', payload: { items: [{ id: 'step', kind: 'task', title: 'Step', status: 'running', progress: 'working' }] } });
    await service.publishSnapshotForExecution('workspace_personal', taskId);
    expect(queued()).toEqual([]);
    expect(schedule).not.toHaveBeenCalled();
    const waiting = channel.execute(source, { format: 'question', payload: { question: 'Which branch?', options: ['main', 'release'] } }, new AbortController().signal);
    await vi.waitFor(async () => expect((await service.get({} as never, 'personal', 'lead', taskId)).pendingQuestion).toMatchObject({ question: 'Which branch?' }));
    await service.publishSnapshotForExecution('workspace_personal', taskId);
    await service.publishSnapshotForExecution('workspace_personal', taskId);
    expect(queued()).toHaveLength(1);
    expect(queued()[0]).toContain('状态: 等待用户输入');
    expect(queued()[0]).toContain('问题: Which branch?');
    expect(queued()[0]).not.toContain('working');
    expect(schedule).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'personal', 'chat');
    void waiting.catch(() => undefined);
  });

  it('atomically queues one short WeChat launch notice without adding a Web reply', async () => {
    const { internal } = await setup();
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    bindChannel('wechat');
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select().from(chatConversationSessions).where(eq(chatConversationSessions.id, 'chat')).get()?.instanceId).toBe('wechat');
    const output = () => JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.output);
    const executionId = output().executionId;
    expect(output()).toMatchObject({ backgroundTaskId: executionId });
    const [notice] = db.select().from(chatSubmissions).all();
    expect(notice).toMatchObject({ id: 'dispatch_dispatch:bound-chat', chatId: 'bound-chat', settled: false, reference: { kind: 'conversation', completionStatus: 'completed', dispatchNotice: '已派 @qcoder：Investigate，正在执行' } });
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()!).toMatchObject({ status: 'completed', displayMessages: [] });
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();

    // Simulate interruption after the acceptance transaction, before saving the tool result.
    // Only durable state is used to recover the existing launch and delivery window.
    db.update(chatSubmissions).set({ settled: true }).where(eq(chatSubmissions.id, notice!.id)).run();
    db.update(agentToolCalls).set({ status: 'running', output: '' }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(2);
    expect(db.select().from(chatSubmissions).all()).toEqual([{ ...notice, settled: true }]);
    expect(output()).toMatchObject({ executionId, backgroundTaskId: executionId });
  });

  it.each(['web', 'foreign-workspace'] as const)('does not enqueue a WeChat notice for %s', async (channel) => {
    const { internal } = await setup();
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    if (channel === 'foreign-workspace') {
      db.insert(workspaces).values({ id: 'foreign', slug: 'foreign', name: 'Foreign' }).run();
      bindChannel('wechat', 'foreign');
    }
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select().from(chatSubmissions).all()).toEqual([]);
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.status).toBe('completed');
  });

  it('bounds and flattens the task summary without media or Markdown decoration', async () => {
    const { internal } = await setup();
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    bindChannel('wechat');
    db.update(agentToolCalls).set({ input: { agentId: 'lead', mode: 'new', task: '**修复**\n![报告](/api/artifacts/art_report/content?download=true) <问题> ' + '😀'.repeat(150) } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    const reference = db.select().from(chatSubmissions).get()!.reference;
    expect(reference?.kind).toBe('conversation');
    if (reference?.kind !== 'conversation') throw new Error('Missing launch notice');
    expect(reference.dispatchNotice).toMatch(/^已派 @qcoder：修复 报告 ＜问题＞ 😀+…，正在执行$/u);
    expect(Array.from(reference.dispatchNotice!)).toHaveLength(Array.from('已派 @qcoder：，正在执行').length + 121);
  });

  it('does not invent a notice when the task has no usable summary', async () => {
    const { internal } = await setup();
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    bindChannel('wechat');
    db.update(agentToolCalls).set({ input: { agentId: 'lead', mode: 'new', task: '***' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select().from(chatSubmissions).all()).toEqual([]);
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.status).toBe('completed');
  });

  it('rolls back both the launch and notice when the acceptance transaction fails', async () => {
    const { internal } = await setup();
    const schedule = vi.spyOn(service, 'schedule').mockImplementation(() => {});
    bindChannel('wechat');
    db.$client.exec("CREATE TRIGGER reject_notice BEFORE INSERT ON chat_submissions BEGIN SELECT RAISE(ABORT, 'notice storage failed'); END");
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(1);
    expect(db.select().from(chatSubmissions).all()).toEqual([]);
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'chat_agent.dispatched')).all()).toEqual([]);
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.status).toBe('failed');
    expect(schedule).not.toHaveBeenCalled();
  });

  it.each([
    { projectDirectory: '', message: 'runtime.projectDirectory is required' },
    { projectDirectory: '/worklite-missing-project-directory', message: 'runtime.projectDirectory must be an existing directory' },
  ])('preserves the startup validation reason without accepting a launch: $projectDirectory', async ({ projectDirectory, message }) => {
    const { internal } = await setup();
    bindChannel('wechat');
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory } }).where(eq(agents.id, 'lead')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!;
    expect(call.status).toBe('failed');
    expect(JSON.parse(call.output)).toMatchObject({ failure: { stage: 'start', code: 'PLATFORM_START_FAILED', effect: 'not_started', evidence: { exceptionType: 'BadRequestException', message: expect.stringContaining(message) } } });
    expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(1);
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'chat_agent.dispatched')).all()).toEqual([]);
    expect(db.select().from(chatSubmissions).all()).toEqual([]);
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'platform.tool_failure')).get()!.metadata).toMatchObject({ failure: { evidence: { message: expect.stringContaining(message) } } });
  });

  it('uses the task directory when a Codex Agent has an empty saved default', async () => {
    const { internal } = await setup();
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: '' } }).where(eq(agents.id, 'lead')).run();
    db.update(agentToolCalls).set({ input: { agentId: 'lead', mode: 'new', task: 'Work', projectDirectory: process.cwd() } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!;
    expect(call.status).toBe('completed');
    const receipt = JSON.parse(call.output);
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, receipt.executionId)).get()!.projectDirectory).toBe(process.cwd());
  });

  it('rejects direct execution of a private child before creating any execution', async () => {
    await setup();
    db.insert(agents).values({ id: 'private', workspaceId: 'workspace_personal', name: 'Private', responsibility: '', systemPrompt: '', model: '', runtime: { kind: 'codex', projectDirectory: process.cwd() } }).run();
    db.update(agents).set({ collaboration: { subAgentIds: ['private'], capabilities: [] } }).where(eq(agents.id, 'lead')).run();
    await expect(service.create({} as never, 'personal', 'private', { message: 'Work' })).rejects.toThrow('Only top-level');
    expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(1);
  });

  it('does not let a saved external runtime snapshot bypass private-child dispatch restrictions', async () => {
    await setup();
    const snapshot = { agent: { id: 'lead', runtime: { kind: 'codex', projectDirectory: process.cwd() }, providerId: null, model: '', systemPrompt: 'Work' }, skills: [], mcpServers: [] };
    db.insert(agentExecutions).values({ id: 'old-top-level', workspaceId: 'workspace_personal', agentId: 'lead', status: 'completed', capabilitySnapshot: snapshot as never }).run();
    db.insert(agents).values({ id: 'new-owner', workspaceId: 'workspace_personal', name: 'Owner', responsibility: '', model: '', systemPrompt: '', collaboration: { subAgentIds: ['lead'], capabilities: [] } }).run();
    await expect(service.continue({} as never, 'personal', 'lead', 'old-top-level', { message: 'Resume privately' })).rejects.toThrow('Only top-level');
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'old-top-level')).get()!.status).toBe('completed');
  });

  async function savedInstance(status: AgentExecutionStatus = 'failed') {
    const context = await setup();
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    db.insert(agentExecutions).values({ id: 'saved', workspaceId: 'workspace_personal', agentId: 'lead', conversationId: 'chat', status, modelMessages: [{ role: 'user', content: 'Original article' }, { role: 'assistant', content: [{ type: 'text', text: 'Research complete' }] }], displayMessages: [{ id: 'original', role: 'user', content: 'Original article', createdAt: new Date().toISOString() }] }).run();
    db.insert(agentToolCalls).values({ id: 'research', executionId: 'saved', workspaceId: 'workspace_personal', agentId: 'lead', toolCallId: 'research', toolName: 'builtin', mcpToolName: 'run_sub_agent', workingDirectory: '', status: 'completed', resultAppended: true, output: '{"resultRef":"saved-research"}' }).run();
    db.insert(auditLogs).values({ id: 'saved-binding', workspaceId: 'workspace_personal', action: 'chat_agent.dispatched', resource: 'saved', metadata: { conversationId: 'chat', invocationId: 'air_saved', reportedStatus: status, reportedKey: status } }).run();
    db.update(agentToolCalls).set({ input: { agentId: 'lead', task: 'Continue writing', mode: 'continue', continuationReason: 'Revise the same article', resumeCancelled: true, executionId: 'saved' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    return context;
  }

  it('notifies once for each accepted continuation of the same Agent instance', async () => {
    const { internal } = await savedInstance();
    bindChannel('wechat');
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select().from(chatSubmissions).get()!.reference).toMatchObject({ dispatchNotice: '已派 @qcoder：Continue writing，正在执行' });
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!;
    db.update(agentExecutions).set({ status: 'completed' }).where(eq(agentExecutions.id, 'saved')).run();
    db.insert(agentToolCalls).values({ ...call, id: 'dispatch-next', toolCallId: 'model-next', status: 'running', resultAppended: false }).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch-next');
    expect(db.select().from(chatSubmissions).all().map((row) => row.id)).toEqual(['dispatch_dispatch:bound-chat', 'dispatch_dispatch-next:bound-chat']);
    expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(2);
  });

  it.each(['running', 'waiting_for_input', 'completed', 'failed', 'cancelled'] as const)('uses the live %s Agent state consistently across conversation reads and events', async (status) => {
    await savedInstance(status);
    db.update(agentExecutions).set({ status: 'completed' }).where(eq(agentExecutions.id, 'chat')).run();
    const conversations = new ChatConversationsService(db, { getWorkspace: async () => ({ id: 'workspace_personal' }) } as never, service, {} as never);
    const expected = status === 'running' || status === 'waiting_for_input' ? 'running' : 'completed';
    expect(await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat')).toMatchObject({ status: 'completed', conversationStatus: expected });
    expect((await conversations.list({} as never, {})).items.find((item) => item.id === 'chat')?.status).toBe(expected);
    expect((await conversations.get({} as never, 'chat')).conversation.status).toBe(expected);
    expect((await conversations.records({} as never, 'chat')).conversation.status).toBe(expected);
    await service.publishSnapshotForExecution('workspace_personal', 'saved');
    const events = await service.events({} as never, 'personal', CHAT_AGENT_ID, 'chat');
    expect(events.filter((event) => event.data.kind === 'snapshot').at(-1)?.data).toMatchObject({ execution: { status: 'completed', conversationStatus: expected } });
    expect(events.filter((event) => event.data.kind === 'status').at(-1)?.data).toMatchObject({ status: 'completed', conversationStatus: expected });
    const task = { kind: 'agent', id: 'saved', executionId: 'saved', conversationId: 'chat', agentId: 'lead', status,
      startedAt: expect.any(String), finishedAt: expected === 'running' ? null : expect.any(String) };
    expect((await conversations.backgroundTasks({} as never, 'chat')).items).toEqual([expect.objectContaining(task)]);
    expect(events.filter((event) => event.data.kind === 'background_task')).toEqual([
      expect.objectContaining({ executionId: 'chat', data: { kind: 'background_task', task: expect.objectContaining(task) } }),
    ]);
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
  });

  it('keeps the conversation active until the last Agent settles and becomes active again on continuation', async () => {
    await savedInstance('running');
    db.update(agentExecutions).set({ status: 'completed' }).where(eq(agentExecutions.id, 'chat')).run();
    db.insert(agentExecutions).values({ id: 'second', workspaceId: 'workspace_personal', agentId: 'lead', conversationId: 'chat', status: 'running' }).run();
    db.insert(auditLogs).values({ id: 'second-binding', workspaceId: 'workspace_personal', action: 'chat_agent.dispatched', resource: 'second', metadata: { conversationId: 'chat', reportedStatus: 'completed' } }).run();
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      db.update(agentExecutions).set({ status }).where(eq(agentExecutions.id, 'saved')).run();
      expect((await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat')).conversationStatus).toBe('running');
    }
    db.update(agentExecutions).set({ status: 'failed', errorCode: 'restarted' }).where(eq(agentExecutions.id, 'second')).run();
    // Historical running/paused invocation metadata cannot keep a recovered execution alive.
    for (const status of ['running', 'paused']) db.insert(auditLogs).values({ id: `stale-${status}`, workspaceId: 'workspace_personal', action: 'agent.invocation', resource: 'second', metadata: { parentRunId: 'root', status } }).run();
    expect((await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat')).conversationStatus).toBe('completed');
    db.update(agentExecutions).set({ status: 'running', errorCode: null }).where(eq(agentExecutions.id, 'second')).run();
    expect((await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat')).conversationStatus).toBe('running');
  });

  it.each(['failed', 'cancelled', 'waiting_for_input'] as const)('preserves %s turn controls while a background Agent runs', async (status) => {
    await savedInstance('running');
    db.update(agentExecutions).set({ status }).where(eq(agentExecutions.id, 'chat')).run();
    expect(await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat')).toMatchObject({ status, conversationStatus: status === 'waiting_for_input' ? status : 'running' });
    db.update(agentExecutions).set({ status: 'completed' }).where(eq(agentExecutions.id, 'saved')).run();
    expect(await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat')).toMatchObject({ status, conversationStatus: status });
  });

  it('ignores missing, unrelated and foreign-workspace Agent executions', async () => {
    await savedInstance('running');
    db.update(agentExecutions).set({ status: 'completed' }).where(eq(agentExecutions.id, 'chat')).run();
    db.insert(workspaces).values({ id: 'workspace_foreign', slug: 'foreign', name: 'Foreign' }).run();
    db.update(agentExecutions).set({ workspaceId: 'workspace_foreign' }).where(eq(agentExecutions.id, 'saved')).run();
    db.insert(agentExecutions).values({ id: 'unrelated', workspaceId: 'workspace_personal', agentId: 'lead', status: 'running' }).run();
    db.insert(auditLogs).values({ id: 'missing-binding', workspaceId: 'workspace_personal', action: 'chat_agent.dispatched', resource: 'missing', metadata: { conversationId: 'chat' } }).run();
    expect((await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat')).conversationStatus).toBe('completed');
    const conversations = new ChatConversationsService(db, { getWorkspace: async () => ({ id: 'workspace_personal' }) } as never, service, {} as never);
    expect((await conversations.backgroundTasks({} as never, 'chat')).items).toEqual([]);
  });

  it.each(['failed', 'completed', 'cancelled', 'running'] as const)('wakes the same %s instance and retains its history and saved tools', async (status) => {
    const { internal } = await savedInstance(status);
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(2);
    const saved = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'saved')).get()!;
    expect(saved.status).toBe('running');
    expect(saved.modelMessages[0]).toEqual({ role: 'user', content: 'Original article' });
    expect(saved.modelMessages).toHaveLength(3);
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'research')).get()!.output).toContain('saved-research');
    expect(saved.modelMessages.at(-1)).toEqual({ role: 'user', content: 'Continue writing' });
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!;
    expect(JSON.parse(call.output)).toMatchObject({ executionId: 'saved', runId: 'air_saved', continued: true });
    expect(db.select().from(auditLogs).where(eq(auditLogs.id, 'saved-binding')).get()!.metadata).not.toHaveProperty('reportedKey');
  });

  it('does not infer continuation from an old instance mention for a new task', async () => {
    const { internal } = await savedInstance();
    db.update(agentExecutions).set({ displayMessages: [{ id: 'mention', role: 'user', content: '[@qcoder](/agents/lead?runId=air_saved&executionId=saved) A different task', createdAt: new Date().toISOString() }] }).where(eq(agentExecutions.id, 'chat')).run();
    db.update(agentToolCalls).set({ input: { agentId: 'lead', task: 'A different task', mode: 'new' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    const receipt = JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.output);
    expect(receipt.executionId).not.toBe('saved');
    expect(receipt.continued).toBeUndefined();
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'saved')).get()!.status).toBe('failed');
  });

  it.each([
    { agentId: 'lead', task: 'Status?' },
    { agentId: 'lead', task: 'Continue', mode: 'continue', executionId: 'saved' },
    { agentId: 'lead', task: 'Different task', mode: 'new', executionId: 'saved' },
    { agentId: 'lead', task: 'Continue', mode: 'continue', continuationReason: 'Same task' },
  ])('rejects ambiguous or conflicting dispatch without waking an instance: %j', async (input) => {
    const { internal } = await savedInstance();
    db.update(agentToolCalls).set({ input }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(2);
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'saved')).get()!.status).toBe('failed');
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.status).toBe('failed');
  });

  it('requires explicit resumption for a cancelled task', async () => {
    const { internal } = await savedInstance('cancelled');
    db.update(agentToolCalls).set({ input: { agentId: 'lead', task: 'Continue', mode: 'continue', continuationReason: 'Same task', executionId: 'saved' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'saved')).get()!.status).toBe('cancelled');
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.status).toBe('failed');
  });

  it('honors an instance-bound @mention even when the model omits executionId', async () => {
    const { internal } = await savedInstance();
    db.update(agentExecutions).set({ displayMessages: [{ id: 'mention', role: 'user', content: '[@qcoder](/agents/lead?runId=air_saved&executionId=saved) Continue writing', createdAt: new Date().toISOString() }] }).where(eq(agentExecutions.id, 'chat')).run();
    db.update(agentToolCalls).set({ input: { agentId: 'lead', task: 'Continue writing', mode: 'continue', continuationReason: 'Revise the same article', resumeCancelled: true } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(2);
    expect(JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.output)).toMatchObject({ continued: true, executionId: 'saved' });
  });

  it.each(['wrong-agent', 'wrong-workspace', 'missing'] as const)('rejects a %s instance without starting a replacement', async (scenario) => {
    const { internal } = await savedInstance('failed');
    if (scenario === 'wrong-agent') db.update(agentToolCalls).set({ input: { agentId: 'lead', task: 'Continue', mode: 'continue', continuationReason: 'Same task', executionId: 'chat' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    if (scenario === 'wrong-workspace') { db.insert(workspaces).values({ id: 'workspace_foreign', slug: 'foreign', name: 'Foreign' }).run(); db.update(agentExecutions).set({ workspaceId: 'workspace_foreign' }).where(eq(agentExecutions.id, 'saved')).run(); }
    if (scenario === 'missing') db.update(agentToolCalls).set({ input: { agentId: 'lead', task: 'Continue', mode: 'continue', continuationReason: 'Same task', executionId: 'absent' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(2);
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.status).toBe('failed');
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(1);
  });

  it.each(['completed', 'failed'] as const)('keeps a saved result task-scoped and publishes its subsequent %s state correctly', async (status) => {
    const { internal, finish, fail } = await setup();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    const worker = db.select(agentExecutionColumns).from(agentExecutions).all().find((row) => row.agentId === 'lead')!;
    const channel = (service as unknown as { chatMessages: import('./chat-message-channel.service').ChatMessageChannelService }).chatMessages;
    expect(await channel.send({ workspaceId: 'workspace_personal', executionId: worker.id }, { format: 'result', payload: { text: '交付内容' } })).toMatchObject({ status: 'accepted' });
    if (status === 'completed') finish(''); else fail(new Error('failure after delivery'));
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, worker.id)).get()!.status).toBe(status));
    const messages = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()!.displayMessages;
    expect(messages).toEqual([]);
    // Chat receives one compact state message, not the task's execution.
    const queued = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()!.queuedMessages;
    expect(queued).toHaveLength(1);
    expect(queued[0]!.message).toContain(`任务 ID: ${worker.id}`);
    expect(queued[0]!.message).toContain(status === 'completed' ? '摘要: 交付内容' : '状态: 已失败');
    const conversations = new ChatConversationsService(db, { getWorkspace: async () => ({ id: 'workspace_personal' }) } as never, service, {} as never);
    expect(await conversations.backgroundProgress({} as never, 'chat', worker.id)).toMatchObject({
      items: [{ taskId: worker.id, status, reports: [{ format: 'result', content: '交付内容' }] }],
    });
    expect(db.select().from(agentExecutionEvents).where(and(eq(agentExecutionEvents.kind, 'agent_message'), eq(agentExecutionEvents.executionId, 'chat'))).all()).toEqual([]);
  });

  it('publishes a failed Agent task with its provider error and skips the conversation note', async () => {
    const { internal, fail } = await setup();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    const schedule = vi.spyOn(service, 'schedule').mockImplementation(() => {});
    const background = db.select(agentExecutionColumns).from(agentExecutions).all().find((row) => row.agentId === 'lead')!;
    const error = 'unexpected status 403 Forbidden: insufficient quota';
    fail(new Error(error));
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, background.id)).get()?.status).toBe('failed'));
    // The failure reaches the idle Chat as one queued state message and starts its turn.
    expect(schedule).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'personal', 'chat');
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()!.queuedMessages.map((entry) => entry.message)).toEqual([expect.stringContaining('状态: 已失败')]);
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()?.status).toBe('completed');
    const failure = { kind: 'agent', id: background.id, status: 'failed', errorCode: 'provider_request', error };
    const conversations = new ChatConversationsService(db, { getWorkspace: async () => ({ id: 'workspace_personal' }) } as never, service, {} as never);
    expect((await conversations.backgroundTasks({} as never, 'chat')).items).toMatchObject([failure]);
    const events = await service.events({} as never, 'personal', CHAT_AGENT_ID, 'chat');
    expect(events.filter((event) => event.data.kind === 'background_task').at(-1)?.data).toMatchObject({ task: failure });
    const view = await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat');
    expect(view.toolCalls[0].agentInvocation).toMatchObject({ status: 'failed', error });
    expect(view.messages.some((message) => message.agentMessage?.format === 'note')).toBe(false);
  });

  describe('user images in the delegated task', () => {
    const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    let dataDirectory = '';
    afterEach(() => rmSync(dataDirectory, { recursive: true, force: true }));

    async function dispatchWithImage(userContent: string, extraInput: Record<string, unknown> = {}) {
      const harness = await setup();
      dataDirectory = mkdtempSync(join(tmpdir(), 'worklite-dispatch-'));
      const attachments = new ChatAttachmentsService(db, { get: (key: string) => key === 'SQLITE_PATH' ? join(dataDirectory, 'worklite.db') : undefined } as unknown as ConfigService);
      (service as unknown as { attachments: ChatAttachmentsService }).attachments = attachments;
      const view = await attachments.create('workspace_personal', { mimeType: 'image/png', body: PNG, fileName: 'mock.png' });
      db.update(agentExecutions).set({ displayMessages: [{ id: 'user-1', role: 'user', content: userContent.replace('ATT', view.markdown), createdAt: new Date().toISOString() }] }).where(eq(agentExecutions.id, 'chat')).run();
      db.update(agentToolCalls).set({ input: { agentId: 'lead', task: '按设计稿实现', mode: 'new', ...extraInput } }).where(eq(agentToolCalls.id, 'dispatch')).run();
      vi.spyOn(service, 'schedule').mockImplementation(() => {});
      await harness.internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
      const task = db.select(agentExecutionColumns).from(agentExecutions).all().find((row) => row.agentId === 'lead')!;
      return { ...harness, delegated: String(task.displayMessages.find((message) => message.role === 'user')?.content ?? '') };
    }

    it('saves the message\'s images to local files and lists their paths in the delegated task', async () => {
      const { delegated } = await dispatchWithImage('照这张图做 ATT');
      const [image] = parseAttachmentBlock(delegated);
      expect(delegated).toMatch(/^按设计稿实现\n\n\[附件图片\]\n1\. \/.+\.png \(image\/png\)$/);
      expect(image?.mimeType).toBe('image/png');
      expect(image!.path.startsWith(join(dataDirectory, 'chat-attachment-files', 'chat') + '/')).toBe(true);
      expect(readFileSync(image!.path)).toEqual(PNG);
      expect(delegated).not.toContain('base64');
    });

    it('does not add a block when the user message has no image', async () => {
      const { delegated } = await dispatchWithImage('只是文字');
      expect(delegated).toBe('按设计稿实现');
    });
  });

  it('releases Chat before the Agent finishes and keeps its final reply in the execution', async () => {
    const { internal, collaboration, finish } = await setup();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(collaboration.run).toHaveBeenCalledTimes(1);
    const background = db.select(agentExecutionColumns).from(agentExecutions).all().find((row) => row.agentId === 'lead')!;
    expect(background.status).toBe('running');
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()?.status).toBe('completed');
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()?.displayMessages).toEqual([]);
    const chatView = await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat');
    expect(chatView.toolCalls.find((item) => item.id === 'dispatch')?.agentInvocation).toMatchObject({ agentName: 'qcoder', task: 'Investigate', status: 'running' });
    db.insert(agentToolCalls).values({ id: 'active-tool', executionId: background.id, workspaceId: 'workspace_personal', agentId: 'lead', toolCallId: 'active-tool', toolName: 'mcp', mcpToolName: 'read_file', workingDirectory: '', status: 'running' }).run();
    const current = async () => (await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat')).toolCalls.find((item) => item.id === 'dispatch')?.agentInvocation;
    expect((await current())?.currentActivity).toEqual({ phase: 'tool', toolName: 'read_file' });
    db.update(agentToolCalls).set({ status: 'completed' }).where(eq(agentToolCalls.id, 'active-tool')).run();
    db.insert(agentRuntimeSessions).values({ id: background.id, workspaceId: 'workspace_personal', runtime: 'codex', resourceDirectory: '', launch: {} as never }).run();
    db.insert(agentRuntimeRuns).values({ id: 'runtime-turn', sessionId: background.id, status: 'running' }).run();
    db.insert(agentRuntimeEvents).values({ id: 'runtime-tool', runId: 'runtime-turn', sequence: 1, data: { kind: 'activity', phase: 'codex.item_started', itemId: 'file', itemType: 'fileChange', summary: '修改 src/main.ts' } }).run();
    expect((await current())?.currentActivity).toEqual({ phase: 'tool', toolName: '修改 src/main.ts' });
    db.insert(agentRuntimeEvents).values({ id: 'runtime-tool-end', runId: 'runtime-turn', sequence: 2, data: { kind: 'activity', phase: 'codex.item_completed', itemId: 'file', itemType: 'fileChange' } }).run();
    expect((await current())?.currentActivity).toEqual({ phase: 'model' });
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!;
    expect(call).toMatchObject({ status: 'completed', resultAppended: true });
    expect(JSON.parse(call.output)).toMatchObject({ background: true, status: 'running', executionId: background.id });
    expect(collaboration.run.mock.calls[0]?.[8]).toBe(JSON.parse(call.output).runId);
    db.update(agentExecutions).set({ status: 'running' }).where(eq(agentExecutions.id, 'chat')).run();
    await service.cancel({} as never, 'personal', CHAT_AGENT_ID, 'chat');
    expect(collaboration.run.mock.calls[0]?.[4].aborted).toBe(false);
    db.update(agentExecutions).set({ status: 'running' }).where(eq(agentExecutions.id, 'chat')).run();
    finish('Investigation complete');
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, background.id)).get()?.status).toBe('completed'));
    const chat = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()!;
    expect(chat.displayMessages).toEqual([]);
    expect(chat.modelMessages.some((message) => typeof message.content === 'string' && message.content.includes('Investigation complete'))).toBe(false);
    const conversations = new ChatConversationsService(db, { getWorkspace: async () => ({ id: 'workspace_personal' }) } as never, service, {} as never);
    expect((await conversations.backgroundProgress({} as never, 'chat', background.id)).items).toMatchObject([
      { status: 'completed', finalReply: 'Investigation complete' },
    ]);
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
  });
});


it('transfers a live Agent and shows its failure in the destination tasks without adding a note', async () => {
  const { internal } = await setup();
  vi.spyOn(service, 'schedule').mockImplementation(() => {});
  await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
  const binding = db.select().from(auditLogs).where(eq(auditLogs.action, 'chat_agent.dispatched')).get()!;
  db.insert(chatConversationSessions).values({ id: 'target', workspaceId: 'workspace_personal', instanceId: 'cli' }).run();
  db.insert(agentExecutions).values({ id: 'target', workspaceId: 'workspace_personal', agentId: CHAT_AGENT_ID, conversationId: 'target', status: 'completed' }).run();
  await service.transferCoder({} as never, 'personal', binding.resource, { kind: 'execution', conversationId: 'target', expectedConversationId: 'chat' });
  const source = await service.get({} as never, 'personal', CHAT_AGENT_ID, 'chat');
  expect(source.toolCalls.find((call) => call.id === 'dispatch')?.agentInvocation).toBeUndefined();
  expect(source.conversationStatus).toBe('completed');
  expect((await service.get({} as never, 'personal', CHAT_AGENT_ID, 'target')).conversationStatus).toBe('running');
  // An interruption between acceptance and tool-result persistence must recover the same launch.
  db.update(agentToolCalls).set({ status: 'running', output: '' }).where(eq(agentToolCalls.id, 'dispatch')).run();
  await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
  expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(3);
  expect(JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.output)).toMatchObject({ executionId: binding.resource });
  const error = 'HTTP 500: provider unavailable';
  db.update(agentExecutions).set({ status: 'failed', errorCode: 'provider_request', error }).where(eq(agentExecutions.id, binding.resource)).run();
  expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()!.displayMessages).toEqual([]);
  expect(await service.get({} as never, 'personal', CHAT_AGENT_ID, 'target')).toMatchObject({
    messages: [],
    transferredAgentFailures: [expect.objectContaining({ agentId: 'lead', status: 'failed', error })],
  });
});
