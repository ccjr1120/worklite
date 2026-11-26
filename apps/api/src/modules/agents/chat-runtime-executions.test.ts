// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { eq } from 'drizzle-orm';
import type { AgentExecutionEvent } from '@worklite/contracts';
import { ModelGatewayError } from '@worklite/model-gateway';
import { agents, auditLogs, chatConfigurations, chatMemories, agentExecutionEvents, agentExecutions, agentExecutionColumns, agentToolCalls, createDb, executionUpdates, initializeDatabase, type Database } from '@worklite/db';
import { AgentExecutionsService } from './agent-executions.service';
import { AgentsService } from './agents.service';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { platformInputIssues } from './platform-failure';
import { ChatConversationsService } from './chat-conversations.service';
import { WorkspaceService } from '../teams/teams.service';

const gateway = vi.hoisted(() => ({ generateAgentStep: vi.fn(), streamText: vi.fn() }));
vi.mock('@worklite/model-gateway', async (original) => ({
  ...(await original<typeof import('@worklite/model-gateway')>()), createModelGateway: () => gateway,
}));
const request = {} as Request;
const chat = 'agt_system_helper_chat';
let db: Database;
let executions: AgentExecutionsService;
afterEach(async () => {
  if (executions) await vi.waitFor(() => expect((executions as unknown as { scheduledExecutions: Map<string, unknown> }).scheduledExecutions.size).toBe(0));
  db?.$client.close();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
const reply = (text: string) => ({ text, toolCalls: [], responseMessages: [{ role: 'assistant', content: [{ type: 'text', text }] }], contextDropped: 0 });
async function setup() {
  db = createDb(':memory:');
  await initializeDatabase(db);
  db.update(agents).set({ providerId: 'provider', model: 'model' }).where(eq(agents.id, chat)).run();
  const workspace = new WorkspaceService(db);
  const resources = { reconcileWorkspaceSkills: async () => {}, providerRuntime: async () => ({ provider: { id: 'provider', adapter: 'openai' }, model: 'model', protocol: 'openai/responses' }) };
  const runtime = { executeTurn: vi.fn(), waitForStop: vi.fn() };
  const unused = {} as never;
  executions = new AgentExecutionsService(db, workspace, resources as never, unused, { discover: async () => [] } as never, unused, unused, unused,
    { list: () => [], activeForExecution: () => [], subscriptionsFor: () => [] } as never, { describe: () => undefined, load: () => undefined } as never, unused,
    { notify: () => {} } as never, runtime as never);
  return { runtime, workspace, resources };
}
async function settled(id: string) {
  await vi.waitFor(() => expect((executions as unknown as { scheduledExecutions: Map<string, unknown> }).scheduledExecutions.has(id)).toBe(false));
  return executions.get(request, 'personal', chat, id);
}

describe('Chat', () => {
  it('keeps completed context when a new message arrives while cancellation is settling', async () => {
    await setup();
    let finishCancelled!: () => void;
    const pending = new Promise<void>((resolve) => { finishCancelled = resolve; });
    gateway.generateAgentStep.mockResolvedValueOnce(reply('Kept reply'))
      .mockImplementationOnce(async (step) => {
        await step.onTextDelta('Discarded partial reply');
        await pending;
        return reply('Discarded final reply');
      })
      .mockResolvedValueOnce(reply('New reply'))
      .mockResolvedValueOnce(reply('Reply to explicit edit'));
    const first = await executions.create(request, 'personal', chat, { message: 'Kept prompt' });
    await settled(first.id);
    await executions.continue(request, 'personal', chat, first.id, { message: 'Discarded prompt' });
    await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledTimes(2));
    try {
      const stop = executions.cancel(request, 'personal', chat, first.id);
      const next = executions.continue(request, 'personal', chat, first.id, { message: 'New prompt' });
      await vi.waitFor(() => expect(gateway.generateAgentStep.mock.calls[1]![0].abortSignal.aborted).toBe(true));
      expect(gateway.generateAgentStep).toHaveBeenCalledTimes(2);
      finishCancelled();
      const cancelled = await stop;
      expect(cancelled.status).toBe('cancelled');
      await next;
      expect((await settled(first.id)).messages.map(({ content }) => content)).toEqual([
        'Kept prompt', 'Kept reply', 'Discarded prompt', 'New prompt', 'New reply',
      ]);
      expect(gateway.generateAgentStep.mock.lastCall?.[0].messages).toEqual([
        { role: 'user', content: 'Kept prompt' },
        ...reply('Kept reply').responseMessages,
        { role: 'user', content: 'New prompt' },
      ]);
      await executions.rewind(request, 'personal', chat, first.id, { messageId: cancelled.messages.at(-1)!.id, message: 'Explicit edit' });
      expect((await settled(first.id)).messages.at(-1)?.content).toBe('Reply to explicit edit');
      expect(gateway.generateAgentStep.mock.lastCall?.[0].messages).toEqual([
        { role: 'user', content: 'Kept prompt' },
        ...reply('Kept reply').responseMessages,
        { role: 'user', content: 'Explicit edit' },
      ]);
    } finally { finishCancelled(); }
  });

  it.each(['current', 'legacy'])('discards the %s turn, steering and tool exchange from the next model request', async (format) => {
    await setup();
    let finishToolStep!: () => void;
    const pending = new Promise<void>((resolve) => { finishToolStep = resolve; });
    const toolCall = { toolCallId: 'cancelled-discovery', toolName: 'discover_tools', input: { toolNames: ['read_history_archive'] } };
    gateway.generateAgentStep
      .mockImplementationOnce(async () => {
        await pending;
        return { ...reply(''), toolCalls: [toolCall], responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', ...toolCall }] }] };
      })
      .mockImplementationOnce(async (step) => {
        await new Promise<void>((resolve) => step.abortSignal.addEventListener('abort', () => resolve(), { once: true }));
        return reply('Late reply');
      })
      .mockResolvedValueOnce(reply('New reply'));
    const first = await executions.create(request, 'personal', chat, { message: 'Repeated request' });
    try {
      await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledTimes(1));
      await executions.queueMessage(request, 'personal', chat, first.id, { message: 'Repeated request', mode: 'steering' });
      finishToolStep();
      await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledTimes(2));
      expect(gateway.generateAgentStep.mock.lastCall?.[0].messages.at(-1)).toEqual({ role: 'user', content: 'Repeated request' });
      if (format === 'legacy') {
        const row = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, first.id)).get()!;
        const modelMessages = row.modelMessages.map((message) => message.role === 'user' ? { role: 'user' as const, content: message.content } : message);
        db.update(agentExecutions).set(executionUpdates(first.id, { modelMessages })).where(eq(agentExecutions.id, first.id)).run();
      }
      await executions.cancel(request, 'personal', chat, first.id);
      await executions.continue(request, 'personal', chat, first.id, { message: 'New prompt' });
      expect((await settled(first.id)).messages.map(({ content }) => content)).toEqual([
        'Repeated request', 'Repeated request', 'New prompt', 'New reply',
      ]);
      expect(gateway.generateAgentStep.mock.lastCall?.[0].messages).toEqual([{ role: 'user', content: 'New prompt' }]);
      expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, toolCall.toolCallId)).get()).toMatchObject({ status: 'completed', resultAppended: true });
    } finally { finishToolStep(); }
  });

  it.each(['interrupted', 'length', 'content-filter'] as const)('saves a %s model reply as failed and keeps its partial text across turns', async (reason) => {
    const { workspace, resources } = await setup();
    const conversations = new ChatConversationsService(db, workspace, executions, resources as never);
    const text = 'First chunk, last chunk.';
    gateway.generateAgentStep.mockImplementationOnce(async (step) => {
      await step.onTextDelta('First chunk, ');
      await step.onTextDelta('last chunk.');
      if (reason === 'interrupted') throw new ModelGatewayError('PROVIDER_REQUEST_FAILED', 'The response stream ended early.');
      return { ...reply(text), finishReason: reason };
    }).mockResolvedValueOnce(reply('A complete reply.'));
    const first = await executions.create(request, 'personal', chat, { message: 'Hello' });
    const failed = await settled(first.id);
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'provider_request', error: expect.stringMatching(/early|token limit|content filter/) });
    expect(failed.messages.at(-1)).toMatchObject({ role: 'assistant', content: text });
    const history = await executions.events(request, 'personal', chat, first.id);
    expect(history.filter(({ data }) => data.kind === 'message_delta' && data.finalText !== undefined)).toHaveLength(0);
    const reconnected = await conversations.get(request, first.id);
    expect(reconnected.execution?.messages.filter((message) => message.content === text)).toHaveLength(1);

    await executions.continue(request, 'personal', chat, first.id, { message: 'Try again' });
    expect(await settled(first.id)).toMatchObject({ status: 'completed' });
    expect((await conversations.get(request, first.id)).execution?.messages.map((message) => message.content))
      .toEqual(['Hello', text, 'Try again', 'A complete reply.']);
    expect(JSON.stringify(gateway.generateAgentStep.mock.lastCall?.[0].messages)).not.toContain(text);
  });

  it('sends the last Chat text with its end marker before publishing the completed snapshot', async () => {
    await setup();
    let finishReply!: () => void;
    const pendingReply = new Promise<void>((resolve) => { finishReply = resolve; });
    const events: AgentExecutionEvent[] = [];
    const unsubscribe = executions.subscribe((event) => events.push(event));
    gateway.generateAgentStep.mockImplementationOnce(async (step) => {
      await step.onTextDelta('  ');
      await step.onTextDelta('第一段');
      await step.onTextDelta('，第二段。');
      await step.onTextDelta('\n');
      await pendingReply;
      return reply('  第一段，第二段。\n');
    });
    try {
      const first = await executions.create(request, 'personal', chat, { message: '你好' });
      await vi.waitFor(() => {
        expect(events.flatMap(({ data }) => data.kind === 'message_delta' ? [data.delta] : [])).toEqual(['  第一段']);
      });
      finishReply();
      await settled(first.id);
      const finalIndex = events.findIndex(({ data }) => data.kind === 'message_delta' && data.finalText !== undefined);
      const persisted = (await executions.get(request, 'personal', chat, first.id)).messages.at(-1);
      expect(persisted?.replyDurationMs).toBeGreaterThanOrEqual(0);
      expect(events[finalIndex]?.data).toMatchObject({ replyDurationMs: persisted?.replyDurationMs });
      expect(events[finalIndex]?.data).toMatchObject({ delta: '，第二段。\n', finalText: '  第一段，第二段。\n' });
      expect(events.findIndex(({ data }) => data.kind === 'snapshot' && data.execution.status === 'completed')).toBeGreaterThan(finalIndex);
      expect(events.flatMap(({ data }) => data.kind === 'message_delta' ? [data.delta] : []).join('')).toBe('  第一段，第二段。\n');
      const snapshot = events.filter(({ data }) => data.kind === 'snapshot').at(-1);
      const [pageStart] = await executions.events(request, 'personal', chat, first.id, 0, 1);
      expect(pageStart?.sequence).toBe(snapshot?.sequence);
    } finally {
      finishReply();
      unsubscribe();
    }
  });

  it('settles and publishes failure after a streamed event write fails', async () => {
    await setup();
    db.$client.exec(`CREATE TRIGGER reject_delta BEFORE INSERT ON agent_execution_events
      WHEN NEW.kind = 'message_delta' AND json_extract(NEW.data, '$.delta') = 'Partial '
      BEGIN SELECT RAISE(FAIL, 'delta write failed'); END`);
    gateway.generateAgentStep.mockImplementationOnce(async (step) => {
      await step.onTextDelta('Partial ');
      await step.onTextDelta('text');
      return reply('Partial text');
    });
    const execution = await executions.create(request, 'personal', chat, { message: 'Hello' });
    expect(await settled(execution.id)).toMatchObject({ status: 'failed', errorCode: 'internal' });
    const records = await executions.events(request, 'personal', chat, execution.id);
    expect(records.at(-1)?.data).toMatchObject({
      kind: 'snapshot', execution: { status: 'failed', messages: expect.arrayContaining([expect.objectContaining({ content: 'Partial text' })]) },
    });
  });

  it('captures the main prompt without injecting transport identity', async () => {
    await setup();
    db.update(agents).set({ systemPrompt: 'Single configured prompt.' }).where(eq(agents.id, chat)).run();
    db.update(chatConfigurations).set({ extensionPrompt: 'Legacy extension must not load.' }).run();
    db.insert(chatMemories).values({ id: 'memory', workspaceId: 'workspace_personal', category: 'preference', content: 'Memory must not be injected.' }).run();
    gateway.generateAgentStep.mockResolvedValue(reply('Done'));
    const first = await executions.create(request, 'personal', chat, { message: 'Hello' });
    await settled(first.id);
    const snapshot = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, first.id)).get()!.capabilitySnapshot!;
    expect(snapshot.agent.systemPrompt).toBe('Single configured prompt.');
    expect(snapshot.agent).not.toHaveProperty('runtime');
    expect(gateway.generateAgentStep.mock.calls.at(-1)![0].systemPrompt).toContain('Single configured prompt.');
    expect(gateway.generateAgentStep.mock.calls.at(-1)![0].systemPrompt).toContain('search_memories');
    expect(gateway.generateAgentStep.mock.calls.at(-1)![0].systemPrompt).not.toContain('Memory must not be injected.');
  });

  it.each(['native', 'claude', 'codex'] as const)('rejects the removed %s runtime setting without a partial write', async (kind) => {
    const { workspace, resources } = await setup();
    const service = new AgentsService(db, workspace, resources as never);
    await expect(service.update(request, 'personal', chat, { runtime: { kind, projectDirectory: '' }, systemPrompt: 'Must not save' })).rejects.toThrow('Unsupported Chat configuration field.');
    expect(db.select().from(chatConfigurations).all()).toHaveLength(1);
    expect(db.select().from(agents).where(eq(agents.id, chat)).get()?.systemPrompt).not.toBe('Must not save');
  });

  it.each(['claude', 'codex'] as const)('ignores old %s Chat runtime metadata and omits it on continuation', async (kind) => {
    const { runtime } = await setup();
    gateway.generateAgentStep.mockResolvedValue(reply('Native reply'));
    const first = await executions.create(request, 'personal', chat, { message: 'Hello' });
    await settled(first.id);
    const execution = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, first.id)).get()!;
    db.update(agentExecutions).set({ status: 'running', capabilitySnapshot: { ...execution.capabilitySnapshot!, agent: { ...execution.capabilitySnapshot!.agent, runtime: { kind, projectDirectory: '' } } } }).where(eq(agentExecutions.id, first.id)).run();
    await (executions as unknown as { advance(req: Request, slug: string, id: string): Promise<unknown> }).advance(request, 'personal', first.id);
    expect(runtime.executeTurn).not.toHaveBeenCalled();
    await executions.continue(request, 'personal', chat, first.id, { message: 'Continue' });
    expect(await settled(first.id)).toMatchObject({ status: 'completed' });
    expect(db.select().from(agentExecutions).where(eq(agentExecutions.id, first.id)).get()?.capabilitySnapshot?.agent).not.toHaveProperty('runtime');
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(3);
  });

  it.each(['claude', 'codex'] as const)('cancels Chat with legacy %s metadata without waiting for an engine', async (kind) => {
    const { runtime } = await setup();
    gateway.generateAgentStep.mockResolvedValue(reply('Reply'));
    const first = await executions.create(request, 'personal', chat, { message: 'Hello' });
    await settled(first.id);
    const execution = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, first.id)).get()!;
    db.update(agentExecutions).set({ status: 'running', capabilitySnapshot: { ...execution.capabilitySnapshot!, agent: { ...execution.capabilitySnapshot!.agent, runtime: { kind, projectDirectory: '' } } } }).where(eq(agentExecutions.id, first.id)).run();
    expect(await executions.cancel(request, 'personal', chat, first.id)).toMatchObject({ status: 'cancelled' });
    expect(runtime.waitForStop).not.toHaveBeenCalled();
  });

  it('continues after an ordinary clarification without invoking a removed question tool', async () => {
    const { runtime } = await setup();
    gateway.generateAgentStep.mockResolvedValueOnce(reply('Which project?')).mockResolvedValueOnce(reply('Answer received'));
    const first = await executions.create(request, 'personal', chat, { message: 'Start' });
    expect((await settled(first.id)).status).toBe('completed');
    await executions.continue(request, 'personal', chat, first.id, { message: 'WorkLite' });
    const result = await settled(first.id);
    expect(result.messages.at(-1)?.content).toBe('Answer received');
    expect(db.select().from(agentToolCalls).all()).toEqual([]);
    expect(runtime.executeTurn).not.toHaveBeenCalled();
  });

  it('rejects manual compression without modifying history', async () => {
    const { workspace, resources, runtime } = await setup();
    gateway.generateAgentStep.mockResolvedValue(reply('Original reply'));
    const first = await executions.create(request, 'personal', chat, { message: 'Hello' });
    await settled(first.id);
    gateway.streamText.mockReturnValue({ result: Promise.resolve({ text: 'Retained summary' }) });
    const conversations = new ChatConversationsService(db, workspace, executions, resources as never);
    const before = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, first.id)).get()!.modelMessages;
    await expect(conversations.summarize(request, first.id)).rejects.toThrow('对话压缩已停用');
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, first.id)).get()!.modelMessages).toEqual(before);
    expect(gateway.streamText).not.toHaveBeenCalled();
    expect(runtime.executeTurn).not.toHaveBeenCalled();
  });
});


describe('Chat native final replies', () => {
  const toolReply = (input: unknown) => ({ ...reply(''), toolCalls: [{ toolCallId: 'delivery', toolName: 'send_chat_message', input }],
    responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'delivery', toolName: 'send_chat_message', input }] }] });

  it('exposes structured updates, rejects a result call and finishes with native text', async () => {
    await setup();
    const blocked = { format: 'result', payload: { text: '工具正文' } };
    const final = '原生最终回复';
    gateway.generateAgentStep.mockResolvedValueOnce(toolReply(blocked))
      .mockImplementationOnce(async (step) => { await step.onTextDelta(final); return reply(final); });
    const first = await executions.create(request, 'personal', chat, { message: '你好' });
    const result = await settled(first.id);
    const initial = gateway.generateAgentStep.mock.calls[0]![0];
    expect(initial.systemPrompt).toContain('Write your final reply directly as assistant text.');
    expect(initial.systemPrompt).not.toContain('Call send_chat_message (format: result)');
    const definition = initial.builtinTools.find((tool: { name: string }) => tool.name === 'send_chat_message');
    expect(platformInputIssues(blocked, definition.inputSchema)).not.toEqual([]);
    for (const input of [
      { format: 'note', payload: { text: 'Interim note' } },
      { format: 'progress', payload: { items: [{ kind: 'task', id: 'task', title: 'Preparing', status: 'running' }] } },
      { format: 'question', payload: { question: 'Continue?' } },
      { format: 'artifact', payload: { artifactId: 'art_example' } },
    ]) expect(platformInputIssues(input, definition.inputSchema)).toEqual([]);
    expect(result.status).toBe('completed');
    expect(result.messages.filter((message) => message.role === 'assistant')).toEqual([
      expect.objectContaining({ content: final }),
    ]);
    expect(result.messages.at(-1)?.agentMessage).toBeUndefined();
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'delivery')).get()).toMatchObject({ status: 'failed', resultAppended: true });
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'chat_message.sent')).all()).toEqual([]);
    const events = await executions.events(request, 'personal', chat, first.id);
    expect(events.flatMap(({ data }) => data.kind === 'message_delta' ? [data] : [])).toEqual([
      expect.objectContaining({ delta: final, finalText: final }),
    ]);
  });

  it('preserves a Coder report committed while Chat is saving its native reply', async () => {
    await setup();
    const workspaceId = 'workspace_personal';
    db.insert(agents).values({ id: 'coder', workspaceId, name: 'Coder', systemPrompt: 'Coder', responsibility: 'Investigate', model: '' }).run();
    const channel = new ChatMessageChannelService(db);
    const internal = executions as unknown as { loadExecution(workspaceId: string, agentId: string, executionId: string): Promise<unknown> };
    const loadExecution = internal.loadExecution.bind(executions);
    let modelFinished = false;
    const read = vi.spyOn(internal, 'loadExecution').mockImplementation(async (workspaceId, agentId, executionId) => {
      const snapshot = await loadExecution(workspaceId, agentId, executionId);
      if (modelFinished) {
        modelFinished = false;
        db.insert(agentExecutions).values({ id: 'coder-execution', workspaceId, agentId: 'coder', conversationId: executionId, status: 'running' }).run();
        db.insert(auditLogs).values({ id: 'coder-binding', workspaceId, resource: 'coder-execution', action: 'chat_agent.dispatched', metadata: { conversationId: executionId } }).run();
        expect(await channel.send({ workspaceId, executionId: 'coder-execution' }, { format: 'result', payload: { text: 'Coder 报告' } })).toMatchObject({ status: 'accepted' });
      }
      return snapshot;
    });
    gateway.generateAgentStep.mockImplementationOnce(async (step) => {
      await step.onTextDelta('Chat 正文');
      modelFinished = true;
      return reply('Chat 正文');
    });
    try {
      const first = await executions.create(request, 'personal', chat, { message: '继续对话' });
      expect((await settled(first.id)).messages.map((message) => message.content)).toEqual(['继续对话', 'Coder 报告', 'Chat 正文']);
      expect((await executions.events(request, 'personal', chat, first.id)).flatMap(({ data }) =>
        data.kind === 'agent_message' ? [data.content] : data.kind === 'message_delta' && data.finalText ? [data.finalText] : [])).toEqual(['Coder 报告', 'Chat 正文']);
    } finally { read.mockRestore(); }
  });

  it.each(['note', 'progress'] as const)('does not persist or stream a final-text echo of %s', async (format) => {
    await setup();
    const payload = format === 'note' ? { text: '已准备完成' } : { items: [{ kind: 'task', id: 'task', title: '准备', status: 'completed' }] };
    let deliveredText = '';
    gateway.generateAgentStep.mockResolvedValueOnce(toolReply({ format, payload })).mockImplementationOnce(async (step) => {
      const stored = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, step.correlation.conversationId)).get()!;
      deliveredText = stored.displayMessages.at(-1)!.content;
      await step.onTextDelta?.(deliveredText.slice(0, 2));
      await step.onTextDelta?.(deliveredText.slice(2));
      return reply(deliveredText);
    });
    const first = await executions.create(request, 'personal', chat, { message: '你好' });
    await vi.waitFor(async () => expect((await executions.get(request, 'personal', chat, first.id)).status).toBe('completed'));
    const result = await settled(first.id);
    expect(result.messages.filter((message) => message.role === 'assistant')).toEqual([
      expect.objectContaining({ content: deliveredText, agentMessage: expect.objectContaining({ format }) }),
    ]);
    expect(db.select().from(agentExecutionEvents).where(eq(agentExecutionEvents.executionId, first.id)).all().filter((event) => event.kind === 'message_delta')).toEqual([]);
  });

  it.each(['note', 'progress'] as const)('releases buffered %s prefixes when the final reply differs or ends early', async (format) => {
    await setup();
    const payload = format === 'note' ? { text: '已准备完成' } : { items: [{ kind: 'task', id: 'task', title: '准备', status: 'completed' }] };
    let deliveredText = '';
    let final = '';
    gateway.generateAgentStep.mockResolvedValueOnce(toolReply({ format, payload })).mockImplementationOnce(async (step) => {
      const stored = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, step.correlation.conversationId)).get()!;
      deliveredText = stored.displayMessages.at(-1)!.content;
      final = `${deliveredText}，另有结果`;
      await step.onTextDelta?.(deliveredText);
      await step.onTextDelta?.('，另有结果');
      return reply(final);
    });
    const first = await executions.create(request, 'personal', chat, { message: '你好' });
    await vi.waitFor(async () => expect((await executions.get(request, 'personal', chat, first.id)).status).toBe('completed'));
    expect((await settled(first.id)).messages.at(-1)?.content).toBe(final);
    const deltas = db.select().from(agentExecutionEvents).where(eq(agentExecutionEvents.executionId, first.id)).all()
      .flatMap((event) => event.kind === 'message_delta' ? [(event.data as { delta: string }).delta] : []);
    expect(deltas.join('')).toBe(final);
    // A complete fallback can be shorter than the prior update; release that held prefix at settlement.
    let shortText = '';
    gateway.generateAgentStep.mockResolvedValueOnce(toolReply({ format, payload })).mockImplementationOnce(async (step) => {
      const stored = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, step.correlation.conversationId)).get()!;
      shortText = stored.displayMessages.at(-1)!.content.slice(0, 2);
      await step.onTextDelta?.(shortText); return reply(shortText);
    });
    const second = await executions.create(request, 'personal', chat, { message: '再问一次' });
    await vi.waitFor(async () => expect((await executions.get(request, 'personal', chat, second.id)).status).toBe('completed'));
    expect((await settled(second.id)).messages.at(-1)?.content).toBe(shortText);
    const shortDeltas = db.select().from(agentExecutionEvents).where(eq(agentExecutionEvents.executionId, second.id)).all()
      .flatMap((event) => event.kind === 'message_delta' ? [(event.data as { delta: string }).delta] : []);
    expect(shortDeltas.join('')).toBe(shortText);
  });

  it.each(['note', 'progress'] as const)('keeps final text when the only delivery is %s', async (format) => {
    await setup();
    const payload = format === 'note' ? { text: '正在准备' } : { items: [{ kind: 'task', id: 'task', title: '准备', status: 'running' }] };
    gateway.generateAgentStep.mockResolvedValueOnce(toolReply({ format, payload })).mockResolvedValueOnce(reply('最终答复'));
    const first = await executions.create(request, 'personal', chat, { message: '你好' });
    await vi.waitFor(async () => expect((await executions.get(request, 'personal', chat, first.id)).status).toBe('completed'));
    const result = await settled(first.id);
    expect(result.messages.at(-1)).toMatchObject({ role: 'assistant', content: '最终答复' });
    expect(result.messages.some((message) => message.agentMessage?.format === format)).toBe(true);
  });
});
