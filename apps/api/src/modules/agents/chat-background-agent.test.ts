import { agentExecutionColumns, agentExecutionEvents, agentExecutions, agents, agentToolCalls, agentRuntimeSessions, agentRuntimeRuns, agentRuntimeEvents, auditLogs, chatConversationSessions, workspaces, createDb, initializeDatabase, type Database } from '@worklite/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq, and } from 'drizzle-orm';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { ChatAttachmentsService } from './chat-attachments.service';
import { parseAttachmentBlock } from './chat-attachment-paths';

import { StatusPanelsService } from '../status-panels/status-panels.service';
import { CHAT_AGENT_ID, type AgentExecutionStatus } from '@worklite/contracts';
import { AgentCollaborationService } from './agent-collaboration.service';
import { AgentExecutionsService } from './agent-executions.service';
import { AgentSchedulesService } from './agent-schedules.service';
import { scheduledAgentTasks } from '@worklite/db';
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
  db.insert(agentExecutions).values({ id: 'chat', workspaceId: 'workspace_personal', agentId: CHAT_AGENT_ID, status: 'running', phase: 'skill', capabilitySnapshot: { agent: { id: CHAT_AGENT_ID, providerId: 'provider', model: 'model', systemPrompt: 'Chat' }, skills: [] } as never, modelMessages: [{ role: 'user', content: 'Do the task' }, { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'model-call', toolName: 'run_bg_task', input: { agentId: 'lead', task: 'Investigate', mode: 'new' } }] }] }).run();
  db.insert(agentToolCalls).values({ id: 'dispatch', executionId: 'chat', workspaceId: 'workspace_personal', agentId: CHAT_AGENT_ID, toolCallId: 'model-call', toolName: 'builtin', mcpToolName: 'run_bg_task', workingDirectory: '', input: { agentId: 'lead', task: 'Investigate', mode: 'new' }, status: 'running' }).run();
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
  it('forwards the screenshot link repair and its URL clarification verbatim to one coder execution', async () => {
    const { finish, collaboration } = await setup();
    db.update(agents).set({ providerId: 'provider', model: 'model' }).where(eq(agents.id, CHAT_AGENT_ID)).run();
    const original = '派coder帮我修复，首先截图cli发给我的，我单击打不开。只看到了link的标记';
    const clarification = '帮我修复，另外关于截图不要直接给我file地址，给我通过url转发的';
    const step = (toolCallId: string, toolName: string, input: unknown) => {
      const call = { toolCallId, toolName, input };
      return { text: '', toolCalls: [call], responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', ...call }] }], contextDropped: 0 };
    };
    gateway.generateAgentStep.mockResolvedValueOnce(step('identify', 'inspect_agents', {}))
      .mockResolvedValueOnce(step('send', 'run_bg_task', { agentId: 'lead', mode: 'new', onCompletion: 'deliver', projectDirectory: process.cwd() }));
    const chat = await service.create({} as never, 'personal', CHAT_AGENT_ID, { message: original });
    const calls = () => db.select().from(agentToolCalls).where(eq(agentToolCalls.executionId, chat.id)).all();
    await vi.waitFor(() => expect(collaboration.run).toHaveBeenCalledTimes(1));
    const child = calls().find((call) => call.toolCallId === 'send')!;
    const executionId = child.dispatchReceipt!.executionId;
    expect(child.input).toMatchObject({ task: original });
    const offered = (round: number) => gateway.generateAgentStep.mock.calls[round]![0].builtinTools.map((tool: { name: string }) => tool.name);
    expect(offered(1)).toContain('run_bg_task');
    expect(offered(1)).not.toContain('exec_command');
    finish('Finished');
    await vi.waitFor(async () => {
      expect((await service.get({} as never, 'personal', 'lead', executionId)).status).toBe('completed');
      expect((await service.get({} as never, 'personal', CHAT_AGENT_ID, chat.id)).status).toBe('completed');
    });
    gateway.generateAgentStep.mockResolvedValueOnce(step('resume', 'run_bg_task', {
      agentId: 'lead', mode: 'continue', executionId, continuationReason: 'The same screenshot needs a forwarded URL.', onCompletion: 'deliver',
    }));
    await service.continue({} as never, 'personal', CHAT_AGENT_ID, chat.id, { message: clarification });
    await vi.waitFor(() => expect(calls().find((call) => call.toolCallId === 'resume')?.dispatchReceipt).toMatchObject({ executionId, continued: true }));
    const resumed = gateway.generateAgentStep.mock.calls.findIndex(([request]) =>
      request.messages.at(-1)?.role === 'user' && request.messages.at(-1)?.content === clarification);
    expect(resumed).toBeGreaterThan(1);
    expect(offered(resumed)).toContain('run_bg_task');
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[resumed]![0].messages)).toContain(executionId);
    expect(calls().map((call) => call.mcpToolName)).toEqual(['inspect_agents', 'run_bg_task', 'run_bg_task']);
    expect(calls().find((call) => call.toolCallId === 'resume')!.input).toMatchObject({ task: clarification });
    expect(db.select().from(agentExecutions).where(eq(agentExecutions.agentId, 'lead')).all()).toHaveLength(1);
    // Both unassessed free-text completions return to Chat for review.
    await vi.waitFor(() => expect(gateway.generateAgentStep.mock.calls.filter(([request]) =>
      String(request.messages.at(-1)?.content).includes('[平台后台任务状态通知')).length).toBe(2));
  });

  it('resumes a repaired native Agent with its new definitions and the original task history', async () => {
    const { internal, collaboration, finish } = await setup();
    const workspace = 'workspace_personal';
    const unused = {} as never;
    const catalog = new AgentCollaborationService(db, unused, unused, unused);
    Object.assign(collaboration, { captureDefinitions: catalog.captureDefinitions.bind(catalog) });
    await internal.executeToolCall({}, 'personal', workspace, CHAT_AGENT_ID, 'chat', 'dispatch');
    const receipt = () => db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!;
    const id = receipt().dispatchReceipt!.executionId;
    const stored = () => db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, id)).get()!;
    finish('Could not read the status');
    await vi.waitFor(() => expect(stored().status).toBe('completed'));
    const old = stored();
    db.update(agents).set({ systemPrompt: 'Updated instructions', collaboration: {
      subAgentIds: [], capabilities: [], publicModels: ['provider/model'], builtinToolNames: ['search_local_projects'],
    } }).where(eq(agents.id, 'lead')).run();
    db.insert(agentToolCalls).values({ id: 'resume-repaired', toolCallId: 'resume', executionId: 'chat', workspaceId: workspace,
      agentId: CHAT_AGENT_ID, toolName: 'builtin', mcpToolName: 'run_bg_task', workingDirectory: '', status: 'running',
      input: { agentId: 'lead', executionId: id, mode: 'continue', continuationReason: 'A capability is now available',
        refreshCapabilities: true, task: 'Read the original status', onCompletion: 'silent' } }).run();
    await internal.executeToolCall({}, 'personal', workspace, CHAT_AGENT_ID, 'chat', 'resume-repaired');
    await vi.waitFor(() => expect(collaboration.run).toHaveBeenCalledTimes(2));
    expect(stored().definitionSnapshot?.[0]?.agent.systemPrompt).toBe('Updated instructions');
    expect(stored().capabilitySnapshot?.agent.collaboration?.builtinToolNames).toEqual(['search_local_projects']);
    expect(old.capabilitySnapshot?.agent.collaboration?.builtinToolNames).not.toEqual(['search_local_projects']);
    expect(stored().modelMessages).toEqual(expect.arrayContaining(old.modelMessages));
  });

  it('starts recurring silent work as separate queryable background tasks and stops future rounds', async () => {
    const { internal } = await setup();
    const workspaceId = 'workspace_personal';
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    const execute = (id: string) => internal.executeToolCall({}, 'personal', workspaceId, CHAT_AGENT_ID, 'chat', id);
    db.update(agentToolCalls).set({ input: { agentId: 'lead', task: 'Check deployments', mode: 'new', intervalSeconds: 120, onCompletion: 'silent' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await execute('dispatch');
    const { scheduleId, executionId } = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.dispatchReceipt!;
    const schedule = () => db.select().from(scheduledAgentTasks).get()!;
    expect(schedule()).toMatchObject({ id: scheduleId, activeExecutionId: executionId, running: true, intervalSeconds: 120 });
    const timer = () => new AgentSchedulesService(db, service, { tick: async () => {} } as never);
    await service.terminateConversation({} as never, 'personal', 'chat');
    const other = await service.createConversation({} as never, 'personal');
    await timer().tick();
    expect(schedule().activeExecutionId).toBe(executionId);
    db.update(agentExecutions).set({ status: 'completed' }).where(eq(agentExecutions.id, executionId)).run();
    await timer().tick();
    expect(schedule().nextRunAt.getTime()).toBeGreaterThan(Date.now() + 119000);
    db.update(scheduledAgentTasks).set({ nextRunAt: new Date(0) }).run();
    await Promise.all([timer().tick(), timer().tick()]);
    const nextId = schedule().activeExecutionId;
    expect(nextId).toBeTruthy();
    expect(nextId).not.toBe(executionId);
    const views = new ChatConversationsService(db, { getWorkspace: async () => ({ id: workspaceId }) } as never, service, {} as never);
    expect((await views.backgroundTasks({} as never, undefined, undefined, scheduleId)).items.map((item) => item.id)).toEqual([nextId, executionId]);
    expect(db.select().from(auditLogs).where(eq(auditLogs.resource, nextId!)).all()).toContainEqual(expect.objectContaining({ action: 'chat_agent.dispatched', metadata: expect.objectContaining({ onCompletion: 'silent', scheduleId }) }));
    db.insert(agentToolCalls).values({ id: 'stop', workspaceId, executionId: other.id, agentId: CHAT_AGENT_ID, toolCallId: 'stop', toolName: 'builtin', mcpToolName: 'manage_agent_schedule', workingDirectory: '', input: { action: 'stop', scheduleId } }).run();
    await internal.executeToolCall({}, 'personal', workspaceId, CHAT_AGENT_ID, other.id, 'stop');
    expect(schedule().enabled).toBe(false);
    expect(schedule().activeExecutionId).toBe(nextId);
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
  });

  it('toggles reporting for the exact owned task through Chat without interrupting its turn', async () => {
    const { internal } = await setup();
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    vi.spyOn(service as unknown as { resumeAfterToolCalls: () => Promise<void> }, 'resumeAfterToolCalls').mockResolvedValue();
    const workspaceId = 'workspace_personal';
    const execute = (id: string) => internal.executeToolCall({}, 'personal', workspaceId, CHAT_AGENT_ID, 'chat', id);
    await execute('dispatch');
    const taskId = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.dispatchReceipt!.executionId;
    const binding = () => db.select().from(auditLogs).where(and(eq(auditLogs.resource, taskId), eq(auditLogs.action, 'chat_agent.dispatched'))).get()!;
    const task = () => db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, taskId)).get()!;
    const running = task();
    const toggle = async (id: string, enabled: boolean) => {
      db.insert(agentToolCalls).values({ id, workspaceId, executionId: 'chat', agentId: CHAT_AGENT_ID, toolCallId: id,
        toolName: 'builtin', mcpToolName: 'set_background_reporting', input: { taskId, enabled }, workingDirectory: '' }).run();
      await execute(id);
      return JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, id)).get()!.output);
    };
    expect(await toggle('off', false)).toEqual({ taskId, enabled: false, onCompletion: 'silent' });
    expect(binding().metadata.onCompletion).toBe('silent');
    expect(await toggle('on', true)).toEqual({ taskId, enabled: true, onCompletion: 'follow_up' });
    expect(task()).toEqual(running);
    const other = await service.createConversation({} as never, 'personal');
    db.update(agentExecutions).set({ conversationId: other.id }).where(eq(agentExecutions.id, taskId)).run();
    expect(await toggle('cross-chat', false)).toMatchObject({ enabled: false, onCompletion: 'silent' });
    expect(binding().metadata.onCompletion).toBe('silent');
  });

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

    const other = await service.createConversation({} as never, 'personal', 'cli');
    vi.spyOn(service as unknown as { resumeAfterToolCalls: () => Promise<void> }, 'resumeAfterToolCalls').mockResolvedValue();
    const call = async (id: string, tool: string, input: Record<string, unknown>) => {
      db.insert(agentToolCalls).values({ id, executionId: other.id, workspaceId: 'workspace_personal', agentId: CHAT_AGENT_ID,
        toolCallId: id, toolName: 'builtin', mcpToolName: tool, workingDirectory: '', input, status: 'running' }).run();
      await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, other.id, id);
      return JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, id)).get()!.output);
    };
    const monitor = { id: 'actions', title: 'Actions', refreshSeconds: 60 };
    Object.assign(service, { statusPanels: { list: () => ({ panels: [monitor] }) } });
    expect(await call('active', 'read_background_progress', { activeOnly: true })).toMatchObject({
      items: [{ taskId, status: 'waiting_for_input' }], schedules: [], statusMonitors: [monitor],
    });
    expect(await call('read', 'read_background_progress', { taskId })).toMatchObject({ items: [
      { taskId, status: 'waiting_for_input', pendingQuestion: { id: questionId, question: 'Which branch?', options: ['main', 'release'] } },
    ] });
    expect(await call('wrong', 'answer_background_question', { taskId: 'another-task', questionId, answer: 'main' })).toHaveProperty('failure');
    expect(await call('answer', 'answer_background_question', { taskId, questionId, answer: 'main' })).toMatchObject({ status: 'accepted' });
    expect(JSON.parse(await waiting)).toMatchObject({ answer: 'main' });
    expect((await task()).pendingQuestion).toBeNull();
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
  });

  it('persists original arguments and an independent receipt, and reloads only this task turn’s progress', async () => {
    const { internal } = await setup();
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    await service.onModuleInit();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!;
    expect(call.input).toEqual({ agentId: 'lead', task: 'Investigate', mode: 'new' });
    expect(call.dispatchReceipt).toEqual(JSON.parse(call.output));
    const source = { workspaceId: 'workspace_personal', executionId: call.dispatchReceipt!.executionId };
    const channel = (service as unknown as { chatMessages: import('./chat-message-channel.service').ChatMessageChannelService }).chatMessages;
    const update = { format: 'progress', payload: { items: [{ id: 'step', kind: 'task', title: 'Work', status: 'running', progress: 'Validating' }] } };
    const events: unknown[] = [];
    service.subscribe((event) => { if (event.executionId === 'chat' && event.data.kind === 'snapshot') events.push(event.data.execution.toolCalls[0]?.agentInvocation?.progress); });
    const prior = await channel.send(source, update);
    await vi.waitFor(() => expect(events).toContain('Validating'));
    await channel.send(source, { format: 'result', payload: { text: 'First conclusion' } });
    db.update(agentExecutions).set({ status: 'completed' }).where(eq(agentExecutions.id, source.executionId)).run();
    await service.continue({} as never, 'personal', 'lead', source.executionId, { message: 'Second pass' });
    const conversations = new ChatConversationsService(db, { getWorkspace: async () => ({ id: source.workspaceId }) } as never, service, {} as never);
    expect((await conversations.backgroundProgress({} as never, 'chat', source.executionId)).items).toMatchObject([{ task: 'Investigate', status: 'running', items: [], reports: [] }]);
    const current = await channel.send(source, update);
    expect(current.seq).toBeGreaterThan(prior.seq);
    expect(current.messageId).not.toBe(prior.messageId);
    await vi.waitFor(() => expect(events.at(-1)).toBe('Validating'));
  });

  it.each([false, true])('delegates platform management and delivers its result once with zero additional Chat calls, including when busy=%s', async (busy) => {
    const { internal, finish, collaboration } = await setup();
    const task = 'Verify the deployment and configure the staging Provider. Keep production unchanged.';
    db.update(agentToolCalls).set({ input: { agentId: 'lead', task, mode: 'new', onCompletion: 'deliver' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    const taskId = JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.output).executionId;
    await vi.waitFor(() => expect(collaboration.run.mock.calls[0]?.slice(1, 4)).toEqual([
      taskId, 'lead', { conversation: expect.arrayContaining([expect.objectContaining({ role: 'user', content: expect.stringContaining(task) })]) },
    ]));
    const channel = (service as unknown as { chatMessages: import('./chat-message-channel.service').ChatMessageChannelService }).chatMessages;
    const detail = 'Unabridged evidence. '.repeat(100);
    await channel.send({ workspaceId: 'workspace_personal', executionId: taskId }, { format: 'result', payload: { text: detail, outcome: 'fulfilled', summary: 'Staging Provider verified.' } });
    const chat = () => db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()!;
    if (busy) db.update(agentExecutions).set({ status: 'running' }).where(eq(agentExecutions.id, 'chat')).run();
    finish('Finished');
    if (busy) {
      await vi.waitFor(() => expect(chat().queuedMessages[0]?.directResult?.taskId).toBe(taskId));
      expect(chat().displayMessages).toEqual([]);
      db.update(agentExecutions).set({ status: 'completed' }).where(eq(agentExecutions.id, 'chat')).run();
      service.schedule({} as never, 'personal', 'chat');
    }
    await vi.waitFor(() => expect(chat().displayMessages.map((message) => message.content)).toEqual(['Staging Provider verified.']));
    await service.publishSnapshotForExecution('workspace_personal', taskId);
    expect(chat().status).toBe('completed');
    expect(chat().queuedMessages).toEqual([]);
    expect(JSON.stringify(chat().modelMessages)).not.toContain(detail.trim());
    expect(chat().displayMessages).toHaveLength(1);
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
    const conversations = new ChatConversationsService(db, { getWorkspace: async () => ({ id: 'workspace_personal' }) } as never, service, {} as never);
    expect((await conversations.backgroundProgress({} as never, 'chat', taskId)).items[0]?.reports?.[0]?.content).toBe(detail.trim());
  });

  it('delivers a committed result after restart exactly once without replaying the dispatch', async () => {
    await setup();
    db.update(agentToolCalls).set({ status: 'completed', resultAppended: true }).where(eq(agentToolCalls.id, 'dispatch')).run();
    db.update(agentExecutions).set({ status: 'completed', queuedMessages: [{
      id: 'saved-result', message: '测试通过', mode: 'follow_up', createdAt: new Date().toISOString(),
      taskNotice: { taskId: 'task' }, directResult: { taskId: 'task', agentName: 'qcoder', summary: '测试通过' },
    }] }).where(eq(agentExecutions.id, 'chat')).run();
    const chat = () => db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'chat')).get()!;
    await service.onModuleInit();
    await vi.waitFor(() => expect(chat().queuedMessages).toEqual([]));
    await service.publishSnapshotForExecution('workspace_personal', 'chat');
    expect(chat().displayMessages.map((message) => message.content)).toEqual(['测试通过']);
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

  it.each([
    { projectDirectory: '', message: 'runtime.projectDirectory is required' },
    { projectDirectory: '/worklite-missing-project-directory', message: 'runtime.projectDirectory must be an existing directory' },
  ])('preserves the startup validation reason without accepting a launch: $projectDirectory', async ({ projectDirectory, message }) => {
    const { internal } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory } }).where(eq(agents.id, 'lead')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!;
    expect(call.status).toBe('failed');
    expect(JSON.parse(call.output)).toMatchObject({ failure: { stage: 'start', code: 'PLATFORM_START_FAILED', effect: 'not_started', evidence: { exceptionType: 'BadRequestException', message: expect.stringContaining(message) } } });
    expect(db.select(agentExecutionColumns).from(agentExecutions).all()).toHaveLength(1);
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'chat_agent.dispatched')).all()).toEqual([]);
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
    expect(queued[0]!.message).toContain(status === 'completed' ? '结果:\n交付内容' : '状态: 已失败');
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

describe('run_bg_task kinds and calendar schedules', () => {
  it('records a calendar schedule without starting an execution', async () => {
    const { internal } = await setup();
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    db.update(agentToolCalls).set({ input: { agentId: 'lead', task: 'Morning report', mode: 'new', dailyAt: '09:00', timezone: 'Asia/Shanghai' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!;
    expect(call.dispatchReceipt).toBeNull();
    const output = JSON.parse(call.output!) as { scheduleId: string; nextRunAt: string; cron: string };
    expect(output).toMatchObject({ cron: '0 9 * * *', nextRunAt: expect.stringMatching(/T01:00:00\.000Z$/) });
    expect(db.select().from(scheduledAgentTasks).get()).toMatchObject({ id: output.scheduleId, scheduleCron: '0 9 * * *', scheduleTimezone: 'Asia/Shanghai', intervalSeconds: 0, running: false, enabled: true });
    expect(db.select().from(agentExecutions).where(eq(agentExecutions.id, output.scheduleId)).get()).toBeUndefined();
  });

  it('rejects invalid or mixed schedule input', async () => {
    const { internal } = await setup();
    const run = async (id: string, input: Record<string, unknown>) => {
      db.insert(agentToolCalls).values({ id, executionId: 'chat', workspaceId: 'workspace_personal', agentId: CHAT_AGENT_ID, toolCallId: id, toolName: 'builtin', mcpToolName: 'run_bg_task', workingDirectory: '', input: { agentId: 'lead', task: 'Task', mode: 'new', ...input }, status: 'running' }).run();
      await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', id);
      const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, id)).get()!;
      return (JSON.parse(call.output!) as { failure: { evidence: { message: string } } }).failure.evidence.message;
    };
    expect(await run('bad_mode', { cron: '0 9 * *' })).toContain('5 fields');
    expect(await run('mixed', { dailyAt: '09:00', intervalSeconds: 60 })).toContain('cannot be combined');
    expect(await run('bad_kind', { kind: 'command' })).toContain('kind must be one of');
    expect(await run('bad_noop_schedule', { kind: 'noop', cron: '0 9 * * *' })).toContain('cannot be scheduled');
    expect(db.select().from(scheduledAgentTasks).all()).toEqual([]);
  });

  it('updates a schedule between fixed interval and calendar timing', async () => {
    const { internal } = await setup();
    vi.spyOn(service, 'schedule').mockImplementation(() => {});
    db.insert(scheduledAgentTasks).values({ id: 'schedule_fixed', workspaceId: 'workspace_personal', conversationId: 'chat', agentId: 'lead', label: 'Report', prompt: 'Report', intervalSeconds: 600, nextRunAt: new Date('2026-01-01T00:00:00Z') }).run();
    const run = async (id: string, input: Record<string, unknown>) => {
      db.insert(agentToolCalls).values({ id, executionId: 'chat', workspaceId: 'workspace_personal', agentId: CHAT_AGENT_ID, toolCallId: id, toolName: 'builtin', mcpToolName: 'manage_agent_schedule', workingDirectory: '', input, status: 'running' }).run();
      await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', id);
      return JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, id)).get()!.output!);
    };
    expect(await run('to_cron', { action: 'update', scheduleId: 'schedule_fixed', dailyAt: '09:00', weekdays: [1, 3], timezone: 'UTC' })).toMatchObject({ scheduleId: 'schedule_fixed', intervalSeconds: 0, cron: '0 9 * * 1,3', timezone: 'UTC' });
    expect(db.select().from(scheduledAgentTasks).get()).toMatchObject({ intervalSeconds: 0, scheduleCron: '0 9 * * 1,3', scheduleTimezone: 'UTC' });
    expect(await run('to_interval', { action: 'update', scheduleId: 'schedule_fixed', intervalSeconds: 300 })).toMatchObject({ intervalSeconds: 300, cron: null, timezone: null });
    expect(db.select().from(scheduledAgentTasks).get()).toMatchObject({ intervalSeconds: 300, scheduleCron: null });
    expect(await run('bad_update', { action: 'update', scheduleId: 'schedule_fixed' })).toMatchObject({ failure: expect.anything() });
    expect(await run('missing', { action: 'update', scheduleId: 'nope', intervalSeconds: 60 })).toMatchObject({ failure: expect.anything() });
  });

  it('reschedules a waiting calendar schedule at its next wall-clock time', async () => {
    await setup();
    db.insert(agentExecutions).values({ id: 'calendar-run', workspaceId: 'workspace_personal', agentId: 'lead', status: 'completed' }).run();
    db.insert(scheduledAgentTasks).values({ id: 'calendar', workspaceId: 'workspace_personal', conversationId: 'chat', agentId: 'lead', label: 'Morning report', prompt: 'Report',
      intervalSeconds: 0, scheduleCron: '0 9 * * *', scheduleTimezone: 'UTC', running: true, activeExecutionId: 'calendar-run' }).run();
    await new AgentSchedulesService(db, service, { tick: async () => {} } as never).tick();
    const task = db.select().from(scheduledAgentTasks).where(eq(scheduledAgentTasks.id, 'calendar')).get()!;
    expect(task).toMatchObject({ running: false, activeExecutionId: null, lastStatus: 'completed' });
    expect(task.nextRunAt!.toISOString()).toMatch(/T09:00:00\.000Z$/);
    expect(task.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('schedules a native status panel through Chat, refreshes it and safely replays the request', async () => {
    const { internal, collaboration } = await setup();
    const directory = mkdtempSync(join(tmpdir(), 'chat-native-status-'));
    const panels = new StatusPanelsService({ notify: vi.fn() } as never);
    const fetch = vi.fn(async () => new Response(JSON.stringify({ workflow_runs: [{
      id: 42, status: 'completed', conclusion: 'success', name: 'Ship', head_branch: 'daily', head_sha: 'abcdef1',
    }] })));
    let time = 10_000;
    Object.assign(panels.options, { directory, fetch, now: () => time });
    Object.assign(service, { statusPanels: panels });
    const panel = { id: 'rex-hub', title: 'Rex Hub', items: [{ id: 'latest', title: 'Latest run', source: { repo: 'acme/rex-hub' } }] };
    const input = { kind: 'status', mode: 'new', intervalSeconds: 60, panel };
    try {
      db.update(agentToolCalls).set({ input }).where(eq(agentToolCalls.id, 'dispatch')).run();
      await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
      const receipt = JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.output);
      expect(receipt).toMatchObject({ kind: 'status', status: 'scheduled', panelId: 'rex-hub', intervalSeconds: 60 });
      await vi.waitFor(() => expect(panels.get('rex-hub')?.items[0]?.fields).toMatchObject({ sha: 'abcdef1', branch: 'daily', workflow: 'Ship' }));
      expect(await panels.scheduleFromChat(panel, 60)).toEqual(receipt);
      await expect(panels.scheduleFromChat(panel, 120)).rejects.toThrow(/different configuration/);
      await expect(panels.scheduleFromChat({ ...panel, id: '../bad' }, 60)).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
      time += 60_000;
      await panels.tick();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(collaboration.run).not.toHaveBeenCalled();
      expect(db.select().from(scheduledAgentTasks).all()).toEqual([]);
    } finally {
      panels.onModuleDestroy();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('runs a non-Agent kind without delegating', async () => {
    const { internal, collaboration } = await setup();
    db.update(agentToolCalls).set({ input: { kind: 'noop', task: 'Wiring check', mode: 'new' } }).where(eq(agentToolCalls.id, 'dispatch')).run();
    await internal.executeToolCall({}, 'personal', 'workspace_personal', CHAT_AGENT_ID, 'chat', 'dispatch');
    expect(JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.id, 'dispatch')).get()!.output!)).toEqual({ kind: 'noop', status: 'completed', background: false, task: 'Wiring check' });
    expect(collaboration.run).not.toHaveBeenCalled();
    expect(db.select().from(scheduledAgentTasks).all()).toEqual([]);
  });
});
