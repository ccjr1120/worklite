import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentExecutionColumns, executionUpdates, CHAT_DELEGATION_RULE, CHAT_RULES, agentCapabilityResults, agentExecutionEvents, commandExecutions, agentExecutions, agentToolCalls, chatSubmissions, chatBackgroundTasks, chatTaskProgress, externalChats, skills as skillRows, skillFiles, platformSkillPackages, platformSkillPackageFiles, createDb, initializeDatabase, type Database } from '@worklite/db';
import { AgentExecutionsService } from './agent-executions.service';
import { ChatInvestigationService } from './chat-investigation.service';
import type { ChatProjectTasksService } from './chat-project-tasks.service';
import { localSkillId } from '../skills/local-skill-source';
import type { HostNotificationsService } from '../notifications/host-notifications.service';

const gateway = vi.hoisted(() => ({ generateAgentStep: vi.fn(), streamText: vi.fn(), runWorkflowAgent: vi.fn() }));
vi.mock('@worklite/model-gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@worklite/model-gateway')>()),
  createModelGateway: () => ({ generateAgentStep: gateway.generateAgentStep, streamText: gateway.streamText, runWorkflowAgent: gateway.runWorkflowAgent }),
}));

const WORKSPACE_ID = 'workspace_personal';
const CHAT_AGENT_ID = 'agt_system_helper_chat';
const CORE_CHAT_TOOLS = ['send_chat_message', 'agent_skill', 'discover_tools', 'read_background_progress', 'investigate_chat'];
const dbs: Database[] = [];
const tempDirectories: string[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.$client.close();
  for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
  gateway.generateAgentStep.mockReset();
  gateway.streamText.mockReset();
  gateway.runWorkflowAgent.mockReset();
});

async function setup(priorToolCalls: number, path = ':memory:') {
  const db = createDb(path);
  dbs.push(db);
  await initializeDatabase(db);
  const calls = Array.from({ length: priorToolCalls }, (_, index) => `call_${index}`);
  db.insert(agentExecutions).values({
    id: 'aex_budget', workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID, status: 'running', phase: 'model',
    capabilitySnapshot: { agent: { id: CHAT_AGENT_ID, providerId: 'provider', model: 'model', systemPrompt: 'You are Chat.' }, skills: [] } as never,
    modelMessages: [
      { role: 'user', content: 'Look into how Claude Code and Codex handle conditional tasks.' },
      ...calls.flatMap((toolCallId) => [
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName: 'run_host_command', input: {} }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName: 'run_host_command', output: { type: 'text', value: 'ok' } }] },
      ]),
    ] as never,
  }).run();
  for (const toolCallId of calls) {
    db.insert(agentToolCalls).values({
      id: `acall_${toolCallId}`, executionId: 'aex_budget', workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID, toolCallId,
      toolName: 'builtin', mcpToolName: 'run_host_command', workingDirectory: '/tmp', status: 'completed', resultAppended: true,
    }).run();
  }
  const workspaces = { getWorkspace: async () => ({ id: WORKSPACE_ID, slug: 'personal' }) };
  const resources = { providerRuntime: async () => ({ provider: { id: 'provider', adapter: 'openai', apiKey: 'key' }, model: 'model', protocol: 'openai/responses' }) };
  const projectTasks = { subscriptionsFor: () => [], list: () => [], activeForExecution: () => [] } as unknown as ChatProjectTasksService;
  const attachments = { describe: () => undefined, load: () => undefined };
  const hostNotifications = { notify: () => {} } as unknown as HostNotificationsService;
  const mcpRuntime = { discover: async () => [] };
  const unused = {} as never;
  const logs = vi.fn();
  const investigation = new ChatInvestigationService(db, { requestLogs: logs } as never, { list: () => [] } as never);
  const restartService = () => new AgentExecutionsService(db, workspaces as never, resources as never, unused, mcpRuntime as never, unused, unused, unused, projectTasks, attachments as never, unused, hostNotifications, unused, undefined, undefined, investigation);
  return { db, service: restartService(), restartService, logs };
}

async function advance(service: AgentExecutionsService) {
  return (service as unknown as { advance(request: unknown, slug: string, id: string): Promise<{ status: string; error: string | null }> })
    .advance({}, 'personal', 'aex_budget');
}

describe('Chat tool execution', () => {
  it('returns a rejected image call to the model while database maintenance attempts a concurrent write', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'worklite-tool-settlement-'));
    tempDirectories.push(directory);
    const path = join(directory, 'worklite.db');
    const { db, service } = await setup(0, path);
    const peer = createDb(path);
    dbs.push(peer);
    peer.$client.pragma('busy_timeout = 0');
    peer.$client.exec('CREATE TABLE maintenance_probe (value INTEGER)');
    db.update(agentExecutions).set(executionUpdates('aex_budget', {
      modelMessages: [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'rejected_image', toolName: 'upload_local_images', input: { files: [] } }] }],
    })).run();
    db.insert(agentToolCalls).values({
      id: 'acall_rejected_image', executionId: 'aex_budget', workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID,
      toolCallId: 'rejected_image', toolName: 'skill_script', mcpToolName: 'upload_local_images', workingDirectory: '/tmp',
      status: 'failed', output: 'Image description must not contain path separators.', resultAppended: false,
    }).run();
    // Commit maintenance after the settlement transaction has read its tool calls. A deferred
    // transaction cannot promote that old WAL snapshot to a writer, even with busy_timeout.
    let maintenanceAttempted = false;
    const prepare = db.$client.prepare.bind(db.$client);
    vi.spyOn(db.$client, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.includes('from "agent_tool_calls"')) {
        const all = statement.all.bind(statement);
        statement.all = (...parameters: unknown[]) => {
          const rows = all(...parameters);
          if (db.$client.inTransaction && !maintenanceAttempted) {
            maintenanceAttempted = true;
            try { peer.$client.exec('INSERT INTO maintenance_probe VALUES (1)'); }
            catch (error) { if ((error as { code?: string }).code !== 'SQLITE_BUSY') throw error; }
          }
          return rows;
        };
      }
      return statement;
    });
    const nextStep = vi.spyOn(service as never as { advance: () => Promise<unknown> }, 'advance').mockResolvedValue({ status: 'completed' });
    await (service as unknown as { resumeAfterToolCalls: (...args: unknown[]) => Promise<unknown> })
      .resumeAfterToolCalls({}, 'personal', WORKSPACE_ID, CHAT_AGENT_ID, 'aex_budget');
    expect(maintenanceAttempted).toBe(true);
    expect(db.select().from(agentToolCalls).get()?.resultAppended).toBe(true);
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()?.modelMessages.at(-1)).toMatchObject({
      role: 'tool', content: [{ toolCallId: 'rejected_image', output: { type: 'error-text', value: expect.stringContaining('Image description') } }],
    });
    expect(nextStep).toHaveBeenCalledOnce();
    // Maintenance succeeds once settlement releases the writer.
    peer.$client.exec('INSERT INTO maintenance_probe VALUES (2)');
  });

  it.each(['wechat', 'web'] as const)('keeps the %s delivery channel out of the Agent prompt', async (channel) => {
    const { db, service } = await setup(0);
    if (channel !== 'web') db.insert(externalChats).values({ id: `${channel}:user`, workspaceId: WORKSPACE_ID, channel, externalId: 'user', userId: 'user', executionId: 'aex_budget' }).run();
    gateway.generateAgentStep.mockResolvedValueOnce({ text: 'Done.', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 });
    await advance(service);
    expect(gateway.generateAgentStep.mock.calls[0]![0].systemPrompt).not.toContain('Current conversation delivery channel:');
  });

  it('supplies Skill metadata, shared entry points and the bound delivery port before any action', async () => {
    const { service } = await setup(0);
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 });

    await advance(service);

    const request = gateway.generateAgentStep.mock.calls[0]![0] as { systemPrompt: string; builtinTools: Array<{ name: string; description: string }> };
    expect(request.systemPrompt).not.toContain(CHAT_DELEGATION_RULE);
    expect(request.systemPrompt).toContain('You are Chat.');
    expect(request.systemPrompt).toContain('search_memories');
    expect(request.systemPrompt).toContain('Agent operation Skills (name and description only)');
    expect(request.systemPrompt).not.toContain('inputSchema');
    expect(request.builtinTools.map((tool) => tool.name)).toEqual(CORE_CHAT_TOOLS);
    expect(CHAT_RULES.agents.content).toContain(CHAT_DELEGATION_RULE);
    expect(CHAT_RULES.agents.content).toContain('cancellation does not delete the instance');
    expect(CHAT_RULES.agents.content).toContain('the same execution reads the current Agent model and Provider settings');
  });

  it('reads task progress directly without a second model or loading saved execution output', async () => {
    const { db, service } = await setup(0);
    db.insert(chatBackgroundTasks).values({ id: 'cbt_prior', workspaceId: WORKSPACE_ID, executionId: 'aex_budget',
      userMessageId: 'prior', status: 'completed', error: 'raw-execution-canary' }).run();
    db.insert(chatTaskProgress).values({ taskId: 'cbt_prior', workspaceId: WORKSPACE_ID, executionId: 'aex_budget',
      items: [{ id: 'checks', kind: 'task', title: 'Checks', status: 'completed', progress: 'Tests passed' }] }).run();
    const call = { toolCallId: 'progress', toolName: 'read_background_progress', input: { taskId: 'cbt_prior' } };
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', ...call }] }],
      toolCalls: [call], finishReason: 'tool-calls', contextDropped: 0 }).mockResolvedValueOnce({ text: 'Tests passed.', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 });

    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()?.status).toBe('completed'));
    const parent = JSON.stringify(gateway.generateAgentStep.mock.calls[1]![0].messages);
    expect(parent).toContain('Tests passed');
    expect(parent).not.toContain('raw-execution-canary');
    expect(gateway.runWorkflowAgent).not.toHaveBeenCalled();
  });

  it('keeps investigator tool calls, raw evidence and sandbox state out of the Chat model history', async () => {
    const { db, service, logs } = await setup(0);
    const input = { question: 'Why did the latest Gateway call fail?' };
    const call = { toolCallId: 'investigation', toolName: 'investigate_chat', input };
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', ...call }] }],
      toolCalls: [call], finishReason: 'tool-calls', contextDropped: 0 }).mockResolvedValueOnce({ text: 'Gateway returned HTTP 503.', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 });
    logs.mockResolvedValue({ items: [{ id: 'raw-log-id', provider: 'provider', status: 503, request: { private: 'raw-prompt-canary' } }], retentionHours: 12 });
    gateway.runWorkflowAgent.mockImplementationOnce(async (request) => {
      expect(request.correlation).toEqual({ surface: 'chat_investigation', conversationId: 'aex_budget' });
      expect(request.initialUserContent).toContain(input.question);
      expect(request.initialUserContent).not.toContain('conditional tasks');
      expect(request.initialMessages).toBeUndefined();
      expect(request.builtinTools.map((tool: { name: string }) => tool.name)).toEqual(['find_agents', 'workspace_inventory', 'read_execution_evidence', 'search_gateway_logs']);
      expect(request.skillScripts).toEqual([]);
      expect(request.mcpTools).toEqual([]);
      const evidence = await request.executeTool({ toolName: 'search_gateway_logs', input: { from: '2026-11-25T00:00:00Z', to: '2026-11-26T00:00:00Z' } });
      expect(evidence.value).toContain('raw-log-id');
      expect(evidence.value).not.toContain('raw-prompt-canary');
      expect(await request.executeTool({ toolName: 'run_agent', input: {} })).toMatchObject({ type: 'error-text' });
      return { text: 'Gateway returned HTTP 503.' };
    });

    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()?.status).toBe('completed'));
    expect(logs).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'aex_budget' }), expect.objectContaining({ startGateway: false }));
    expect(gateway.runWorkflowAgent).toHaveBeenCalledOnce();
    const parent = JSON.stringify(gateway.generateAgentStep.mock.calls[1]![0].messages);
    expect(parent).toContain('Gateway returned HTTP 503.');
    expect(parent).not.toMatch(/search_gateway_logs|raw-log-id|raw-prompt-canary/);
    expect(db.select().from(agentToolCalls).all().map((tool) => tool.mcpToolName)).toEqual(['investigate_chat']);
  });

  it.each([11, 12, 30])('keeps accepting tools after %i prior calls', async (count) => {
    const { db, service } = await setup(count);
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [{ role: 'assistant', content: [1, 2].map((index) => ({ type: 'tool-call', toolCallId: `next_${index}`, toolName: 'discover_tools', input: {} })) }], toolCalls: [
      { toolCallId: 'next_1', toolName: 'discover_tools', input: {} },
      { toolCallId: 'next_2', toolName: 'discover_tools', input: {} },
    ], finishReason: 'tool-calls', contextDropped: 0 }).mockResolvedValueOnce({ text: 'Done.', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 });
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()?.status).toBe('completed'));
    expect(db.select().from(agentToolCalls).all().filter((call) => call.toolCallId.startsWith('next_')).map((call) => call.status)).toEqual(['completed', 'completed']);
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()?.status).toBe('completed');
    for (const [request] of gateway.generateAgentStep.mock.calls) {
      expect(request).toMatchObject({ toolsDisabled: false, parallelToolCalls: true });
      expect(request.maxToolRounds).toBeUndefined();
      expect(request.systemPrompt).not.toContain('12 tool calls');
      expect(JSON.stringify(request.messages)).not.toContain('tool budget for this turn is exhausted');
    }
  });

  it.each(['completed', 'failed', 'cancelled'] as const)('runs tools concurrently and joins the batch once (%s)', async (outcome) => {
    const { db, service } = await setup(12);
    const internal = service as unknown as {
      executeToolCall(request: unknown, slug: string, workspace: string, agent: string, execution: string, callId: string): Promise<void>;
      resumeAfterToolCalls(request: unknown, slug: string, workspace: string, agent: string, execution: string): Promise<unknown>;
    };
    const pending = new Map<string, () => void>();
    const completions: Promise<void>[] = [];
    vi.spyOn(internal, 'executeToolCall').mockImplementation(async (...args) => {
      const callId = args[5];
      const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, callId)).get()!;
      const gate = new Promise<void>((resolve) => pending.set(call.toolCallId, resolve));
      const completion = gate.then(async () => {
        db.update(agentToolCalls).set({ status: call.toolCallId === 'parallel_2' && outcome === 'failed' ? 'failed' : 'completed', output: call.toolCallId }).where(eq(agentToolCalls.id, callId)).run();
        await internal.resumeAfterToolCalls(...args.slice(0, 5) as [unknown, string, string, string, string]);
      });
      completions.push(completion);
      await completion;
    });
    const toolCalls = [1, 2, 3].map((index) => ({ toolCallId: `parallel_${index}`, toolName: 'discover_tools', input: {} }));
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [{ role: 'assistant', content: toolCalls.map((call) => ({ type: 'tool-call', ...call })) }], toolCalls, finishReason: 'tool-calls', contextDropped: 0 })
      .mockResolvedValueOnce({ text: 'Done.', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 });
    await advance(service);
    expect([...pending.keys()]).toEqual(['parallel_1', 'parallel_2', 'parallel_3']);
    try {
      pending.get('parallel_3')!();
      await completions[2];
      expect(gateway.generateAgentStep).toHaveBeenCalledTimes(1);
      if (outcome === 'cancelled') db.update(agentExecutions).set({ status: 'cancelled' }).where(eq(agentExecutions.id, 'aex_budget')).run();
    } finally {
      for (const release of pending.values()) release();
      await Promise.all(completions);
      await vi.waitFor(() => expect((service as unknown as { activeNativeBatches: Map<string, unknown> }).activeNativeBatches.size).toBe(0));
      if (outcome !== 'cancelled') await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    }
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(outcome === 'cancelled' ? 1 : 2);
    if (outcome !== 'cancelled') {
      const messages = db.select(agentExecutionColumns).from(agentExecutions).get()!.modelMessages;
      const results = messages.flatMap((message) => message.role === 'tool' ? message.content : []).filter((part) => part.toolCallId.startsWith('parallel_'));
      expect(results.map((part) => part.toolCallId)).toEqual(['parallel_1', 'parallel_2', 'parallel_3']);
      expect(db.select().from(agentToolCalls).all().every((call) => call.resultAppended)).toBe(true);
    }
  });
});


describe('native Chat message queues', () => {
  const request = {} as never;
  const done = { text: 'Done.', responseMessages: [{ role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }], toolCalls: [], finishReason: 'stop', contextDropped: 0 };
  const enqueue = (service: AgentExecutionsService, message: string, mode: 'steering' | 'follow_up', messageId = message) => service.queueMessage(request, 'personal', CHAT_AGENT_ID, 'aex_budget', { message, mode, messageId });

  it('injects steering at the next model boundary and drains follow-ups FIFO after natural completion', async () => {
    const { db, service } = await setup(0);
    let finish!: () => void;
    gateway.generateAgentStep.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(done); })).mockResolvedValue(done);
    const running = advance(service);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await enqueue(service, 'follow 1', 'follow_up');
    await enqueue(service, 'steer now', 'steering');
    await enqueue(service, 'follow 2', 'follow_up');
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(1);
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.queuedMessages).toHaveLength(3);
    finish();
    await running;
    expect(gateway.generateAgentStep.mock.calls.slice(1).map(([input]) => input.messages.at(-1).content)).toEqual(['steer now', 'follow 1', 'follow 2']);
    const saved = db.select(agentExecutionColumns).from(agentExecutions).get()!;
    expect(saved.queuedMessages).toEqual([]);
    expect(saved.status).toBe('completed');
    expect(saved.displayMessages.filter((entry) => entry.role === 'user').map((entry) => entry.content)).toEqual(['steer now', 'follow 1', 'follow 2']);
  });

  it('consumes consecutive CLI follow-ups FIFO without combining or replaying them', async () => {
    const { db, service } = await setup(0);
    let finish!: () => void;
    gateway.generateAgentStep.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(done); })).mockResolvedValue(done);
    const running = advance(service);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    for (const text of ['CLI one', 'CLI two', 'CLI three']) await enqueue(service, text, 'follow_up');
    finish(); await running;
    expect(gateway.generateAgentStep.mock.calls.slice(1).map(([input]) => input.messages.at(-1).content)).toEqual(['CLI one', 'CLI two', 'CLI three']);
    const saved = db.select(agentExecutionColumns).from(agentExecutions).get()!;
    expect(saved.queuedMessages).toEqual([]);
    expect(saved.displayMessages.filter((entry) => entry.role === 'user').map((entry) => entry.id)).toEqual(['queued_CLI one', 'queued_CLI two', 'queued_CLI three']);
  });

  it('waits for tool results before steering, and keeps follow-up pending during further tool work', async () => {
    const { db, service } = await setup(0);
    const internal = service as unknown as { executeToolCall(...args: unknown[]): Promise<void>; resumeAfterToolCalls(...args: unknown[]): Promise<unknown> };
    let finishTool!: () => Promise<unknown>;
    vi.spyOn(internal, 'executeToolCall').mockImplementation(async (...args) => {
      finishTool = async () => {
        db.update(agentToolCalls).set({ status: 'completed', output: 'tool evidence' }).where(eq(agentToolCalls.id, String(args[5]))).run();
        return internal.resumeAfterToolCalls(...args.slice(0, 5));
      };
    });
    const toolCalls = [{ toolCallId: 'inspect', toolName: 'discover_tools', input: {} }];
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [{ role: 'assistant', content: toolCalls.map((call) => ({ type: 'tool-call', ...call })) }], toolCalls, finishReason: 'tool-calls', contextDropped: 0 }).mockResolvedValue(done);
    await advance(service);
    await enqueue(service, 'later', 'follow_up');
    await enqueue(service, 'change direction', 'steering');
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(1);
    await finishTool();
    expect(gateway.generateAgentStep.mock.calls[1][0].messages.at(-1).content).toBe('change direction');
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[1][0].messages)).toContain('tool evidence');
    expect(gateway.generateAgentStep.mock.calls[2][0].messages.at(-1).content).toBe('later');
  });

  it.each(['follow_up', 'steering'] as const)('keeps CLI input with stored mode %s queued until the current turn has replied', async (mode) => {
    const { db, service } = await setup(0);
    const { chatConversationSessions } = await import('@worklite/db');
    db.insert(chatConversationSessions).values({ id: 'aex_budget', workspaceId: WORKSPACE_ID, instanceId: 'cli' }).run();
    const cli = { headers: { 'x-chat-channel': 'cli' } } as never;
    const read = () => db.select(agentExecutionColumns).from(agentExecutions).get()!;
    let finishReply!: () => void;
    gateway.generateAgentStep.mockImplementationOnce(() => new Promise((resolve) => { finishReply = () => resolve(done); }))
      .mockResolvedValue(done);
    await service.queueMessage(cli, 'personal', CHAT_AGENT_ID, 'aex_budget', { message: 'next turn', mode, messageId: 'cli_next' });
    const running = advance(service); // This also runs after a tool result is appended.
    try {
      await vi.waitFor(() => expect(finishReply).toBeTypeOf('function'));
      expect(gateway.generateAgentStep.mock.calls[0]?.[0].messages.at(-1).content).toBe('Look into how Claude Code and Codex handle conditional tasks.');
      expect(read().queuedMessages).toEqual([expect.objectContaining({ id: 'queued_cli_next', mode })]);
      expect(read().displayMessages.some(({ id }) => id === 'queued_cli_next')).toBe(false);
    } finally {
      finishReply?.();
      await running;
    }
    expect(gateway.generateAgentStep.mock.calls[1]?.[0].messages.at(-1).content).toBe('next turn');
    expect(read().queuedMessages).toEqual([]);
    expect(read().displayMessages.map(({ content }) => content)).toEqual(['Done.', 'next turn', 'Done.']);
  });

  it('deduplicates accepted and consumed messages, supports removal and rejects invalid modes', async () => {
    const { db, service } = await setup(0);
    await enqueue(service, 'same', 'steering', 'stable');
    await enqueue(service, 'same', 'steering', 'stable');
    await expect(enqueue(service, 'different', 'steering', 'stable')).rejects.toThrow('different message');
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.queuedMessages).toHaveLength(1);
    await service.removeQueuedMessage(request, 'personal', CHAT_AGENT_ID, 'aex_budget', 'queued_stable');
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.queuedMessages).toEqual([]);
    await expect(enqueue(service, 'bad', 'invalid' as never)).rejects.toThrow('Choose steering');
    await enqueue(service, 'same', 'steering', 'stable');
    gateway.generateAgentStep.mockResolvedValue(done);
    await advance(service);
    await enqueue(service, 'same', 'steering', 'stable');
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.queuedMessages).toEqual([]);
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(1);
  });

  it('keeps CLI queue input within its original Chat channel', async () => {
    const { db, service } = await setup(0);
    const cli = { headers: { 'x-chat-channel': 'cli' } } as never;
    await expect(service.queueMessage(cli, 'personal', CHAT_AGENT_ID, 'aex_budget', { message: 'wrong channel', mode: 'steering' })).rejects.toThrow('another Chat instance');
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.queuedMessages).toEqual([]);
    // A CLI-bound execution accepts the same native queue protocol as the Web channel.
    const { chatConversationSessions } = await import('@worklite/db');
    db.insert(chatConversationSessions).values({ id: 'aex_budget', workspaceId: WORKSPACE_ID, instanceId: 'cli' }).run();
    await service.queueMessage(cli, 'personal', CHAT_AGENT_ID, 'aex_budget', { message: 'CLI input', mode: 'steering', messageId: 'cli_stable' });
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'aex_budget')).get()!.queuedMessages).toEqual([expect.objectContaining({ id: 'queued_cli_stable', message: 'CLI input' })]);
  });

  it('retains pending messages after failure without automatically replaying them', async () => {
    const { db, service } = await setup(0);
    await enqueue(service, 'later', 'follow_up');
    gateway.generateAgentStep.mockRejectedValue(new Error('Provider unavailable'));
    await advance(service);
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(1);
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()).toMatchObject({ status: 'failed', queuedMessages: [expect.objectContaining({ message: 'later' })] });
    await service.cancel(request, 'personal', CHAT_AGENT_ID, 'aex_budget');
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.queuedMessages).toEqual([]);
  });

  it('starts a queued message accepted just after the previous turn completes', async () => {
    const { db, service } = await setup(0);
    db.update(agentExecutions).set({ status: 'completed' }).where(eq(agentExecutions.id, 'aex_budget')).run();
    gateway.generateAgentStep.mockResolvedValue(done);
    await enqueue(service, 'next turn', 'follow_up');
    await vi.waitFor(() => {
      expect(gateway.generateAgentStep).toHaveBeenCalledTimes(1);
      expect(db.select(agentExecutionColumns).from(agentExecutions).get()).toMatchObject({ status: 'completed', queuedMessages: [] });
    });
  });

  it('preserves queued messages across database initialization without replaying work', async () => {
    const { db, service } = await setup(0);
    await enqueue(service, 'persist me', 'follow_up');
    await initializeDatabase(db);
    const view = await service.get(request, 'personal', CHAT_AGENT_ID, 'aex_budget');
    expect(view.queuedMessages).toEqual([expect.objectContaining({ message: 'persist me', mode: 'follow_up' })]);
    expect(gateway.generateAgentStep).not.toHaveBeenCalled();
    await expect(service.queueMessage(request, 'personal', CHAT_AGENT_ID, 'missing', { message: 'x', mode: 'steering' })).rejects.toThrow('not found');
  });

  it('cancels an active model request and discards pending input without starting follow-ups', async () => {
    const { db, service } = await setup(0);
    let finish!: () => void;
    gateway.generateAgentStep.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(done); }));
    const running = advance(service);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await enqueue(service, 'later', 'follow_up');
    await service.cancel(request, 'personal', CHAT_AGENT_ID, 'aex_budget');
    finish();
    await running;
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()).toMatchObject({ status: 'cancelled', queuedMessages: [] });
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(1);
  });
});

describe('native Chat context and truncated calls', () => {
  const done = { text: 'Done.', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 };
  const history = (size: number) => [{ role: 'user', content: 'Original requirement' }, { role: 'assistant', content: [{ type: 'text', text: 'Evidence '.repeat(size) }] }, { role: 'user', content: 'Latest exact requirement' }];

  it('passes large history unchanged without invoking automatic compression', async () => {
    const { db, service } = await setup(0);
    const original = history(24000);
    db.update(agentExecutions).set(executionUpdates('aex_budget', { modelMessages: original as never })).run();
    gateway.generateAgentStep.mockResolvedValue(done);
    await advance(service);
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()).toMatchObject({ status: 'completed', modelMessages: original });
    expect(gateway.streamText).not.toHaveBeenCalled();
    expect(gateway.generateAgentStep.mock.calls[0][0]).toMatchObject({ messages: original });
    expect(gateway.generateAgentStep.mock.calls[0][0].onContextCheckpoint).toBeUndefined();
    expect(db.select().from(agentCapabilityResults).all()).toEqual([]);
  });

  it('retains history and reports context overflow without a compression retry', async () => {
    const { db, service } = await setup(0);
    const original = history(10000);
    db.update(agentExecutions).set(executionUpdates('aex_budget', { modelMessages: original as never })).run();
    gateway.generateAgentStep.mockRejectedValueOnce(new Error('context_length_exceeded'));
    await advance(service);
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()).toMatchObject({ status: 'failed', modelMessages: original });
    expect(gateway.generateAgentStep).toHaveBeenCalledOnce();
    expect(gateway.streamText).not.toHaveBeenCalled();
    expect(db.select().from(agentCapabilityResults).all()).toEqual([]);
  });

  it('rejects truncated tool parameters without executing side effects', async () => {
    const { db, service } = await setup(0);
    const execute = vi.spyOn(service as unknown as { executeToolCall(): Promise<void> }, 'executeToolCall');
    const call = { toolCallId: 'truncated', toolName: 'discover_tools', input: {} };
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', toolCalls: [call], responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', ...call }] }], finishReason: 'length', contextDropped: 0 }).mockResolvedValue(done);
    await advance(service);
    expect(execute).not.toHaveBeenCalled();
    expect(db.select().from(agentToolCalls).get()).toMatchObject({ status: 'failed', resultAppended: true });
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[1][0].messages)).toContain('truncated');
  });
});

describe('native Chat progressive tool exposure', () => {
  const done = { text: 'Done.', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 };
  const step = (id: string, toolName: string, input: unknown) => ({ text: '', responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName, input }] }], toolCalls: [{ toolCallId: id, toolName, input }], finishReason: 'tool-calls', contextDropped: 0 });
  function capturePlatform(db: Database) {
    const skill = { id: 'sk_worklite_platform', name: 'worklite-platform', instructions: 'Legacy platform rules must not be eagerly injected.' };
    const files = platformSkillPackageFiles();
    const snapshot = db.select(agentExecutionColumns).from(agentExecutions).get()!.capabilitySnapshot!;
    db.update(agentExecutions).set({ capabilitySnapshot: { ...snapshot, skills: [{ id: skill.id, name: skill.name, instructions: skill.instructions, files }] } }).run();
    return { skill, files };
  }
  function captureModules(db: Database) {
    const snapshot = db.select(agentExecutionColumns).from(agentExecutions).get()!.capabilitySnapshot!;
    const skills = platformSkillPackages().map((pkg) => ({ ...pkg, id: localSkillId(WORKSPACE_ID, pkg.name, 'platform'), instructions: pkg.files.find((file) => file.path === 'SKILL.md')!.content }));
    db.update(agentExecutions).set({ capabilitySnapshot: { ...snapshot, skills } }).run();
    return skills;
  }

  it('automatically captures every protected module and excludes a user-root namesake', async () => {
    const { db, service } = await setup(0);
    for (const pkg of platformSkillPackages()) {
      const id = localSkillId(WORKSPACE_ID, pkg.name, 'platform');
      db.insert(skillRows).values({ id, workspaceId: WORKSPACE_ID, name: pkg.name, root: 'platform', directory: pkg.name, validation: 'valid', instructions: pkg.files.find((file) => file.path === 'SKILL.md')!.content }).run();
      db.insert(skillFiles).values(pkg.files.map((file) => ({ skillId: id, ...file }))).run();
    }
    db.insert(skillRows).values({ id: 'user-namesake', workspaceId: WORKSPACE_ID, name: 'worklite-agents', root: 'agents', directory: 'worklite-agents', validation: 'valid' }).run();
    const internal = service as unknown as { captureCapabilities(transaction: Database, workspaceId: string, agentId: string): { skills: Array<{ id: string; files: unknown[] }> } };
    const snapshot = internal.captureCapabilities(db, WORKSPACE_ID, CHAT_AGENT_ID);
    expect(snapshot.skills.map((skill) => skill.id).sort()).toEqual(platformSkillPackages().map((pkg) => localSkillId(WORKSPACE_ID, pkg.name, 'platform')).sort());
    expect(snapshot.skills.every((skill) => skill.files.length > 0)).toBe(true);
  });

  it('reads rules from different captured modules and executes delete_agent from its owning Skill', async () => {
    const { db, service } = await setup(0);
    const skills = captureModules(db);
    const agentSkill = skills.find((skill) => skill.name === 'worklite-agents')!;
    const chatSkill = skills.find((skill) => skill.name === 'worklite-chat')!;
    agentSkill.files.find((file) => file.path === 'references/chat-rules/agents.md')!.content = 'Captured modular Agent rules.';
    chatSkill.files.find((file) => file.path === 'references/chat-rules/tooling.md')!.content = 'Captured modular tooling rules.';
    const snapshot = db.select(agentExecutionColumns).from(agentExecutions).get()!.capabilitySnapshot!;
    db.update(agentExecutions).set({ capabilitySnapshot: { ...snapshot, skills } }).run();
    const internal = service as unknown as { executeToolCall(...args: unknown[]): Promise<void>; hostCommands: { run: ReturnType<typeof vi.fn> } };
    internal.hostCommands = { run: vi.fn(async () => ({ status: 'completed', command: 'pwd', cwd: '/test', argv: ['-lc', 'pwd'], exitCode: 0, output: '/test', durationMs: 1 })) };
    const execute = internal.executeToolCall.bind(internal);
    vi.spyOn(internal, 'executeToolCall').mockImplementation(async (...args) => {
      const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, String(args[5]))).get()!;
      if (call.mcpToolName !== 'delete_agent') return execute(...args);
      db.update(agentToolCalls).set({ status: 'completed', output: 'Deleted requested Agent.' }).where(eq(agentToolCalls.id, call.id)).run();
    });
    gateway.generateAgentStep
      .mockResolvedValueOnce(step('read_module', 'agent_skill', { name: 'delete_agent' }))
      .mockResolvedValueOnce(step('discover_modules', 'discover_tools', { groups: ['terminal', 'providers', 'memory'] }))
      .mockResolvedValueOnce(step('terminal_module', 'run_host_command', { command: 'pwd' }))
      .mockResolvedValueOnce(step('delete_module', 'agent_skill', { name: 'delete_agent', input: { agentId: 'requested-agent' } }))
      .mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    const calls = db.select().from(agentToolCalls).all();
    expect(calls.every((call) => call.status === 'completed')).toBe(true);
    expect(internal.hostCommands.run).toHaveBeenCalledOnce();
    const read = JSON.parse(calls.find((call) => call.toolCallId === 'read_module')!.output);
    expect(read.instructions).toContain('Captured modular Agent rules.');
    expect(read.instructions).toContain('Captured modular tooling rules.');
    expect(JSON.parse(calls.find((call) => call.toolCallId === 'discover_modules')!.output).toolNames).toEqual(expect.arrayContaining(['run_host_command', 'create_provider', 'save_memory']));
    const saved = calls.find((call) => call.toolCallId === 'delete_module')!;
    expect(saved).toMatchObject({ skillId: agentSkill.id, skillName: 'worklite-agents', scriptPath: 'scripts/delete-agent.mjs', arguments: [JSON.stringify({ agentId: 'requested-agent' })] });
    expect(saved.packageFiles.some((file) => file.path === 'scripts/create-provider.mjs')).toBe(false);
    expect(names(gateway.generateAgentStep.mock.calls[2][0])).toEqual(expect.arrayContaining(['run_host_command', 'create_provider', 'save_memory']));
    for (const [request] of gateway.generateAgentStep.mock.calls) {
      expect(request.systemPrompt).not.toContain('Captured modular Agent rules.');
      expect(names(request)).not.toContain('delete_agent');
    }
  });

  const names = (request: { builtinTools: Array<{ name: string }>; skillScripts: Array<{ tool?: { name: string } }> }) => [...request.builtinTools.map((tool) => tool.name), ...request.skillScripts.flatMap((script) => script.tool ? [script.tool.name] : [])];

  it('executes the bound delivery tool directly and keeps the model context free of delivered content', async () => {
    const { db, service } = await setup(0);
    gateway.generateAgentStep.mockResolvedValueOnce(step('deliver', 'send_chat_message', { format: 'note', payload: { text: '主动投递内容' }, dedupeKey: 'one' })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'deliver')).get()!;
    expect(call).toMatchObject({ status: 'completed', commandExecutionId: null, resultAppended: true });
    expect(JSON.parse(call.output)).toMatchObject({ status: 'accepted', seq: 1 });
    const execution = db.select(agentExecutionColumns).from(agentExecutions).get()!;
    expect(execution.displayMessages).toContainEqual(expect.objectContaining({ role: 'assistant', content: '主动投递内容', agentMessage: expect.objectContaining({ format: 'note' }) }));
    expect(execution.modelMessages.filter((message) => message.role === 'user')).toHaveLength(1);
  });

  it('answers a channel question in the same native batch without injecting a user model message', async () => {
    const { db, service } = await setup(0);
    gateway.generateAgentStep.mockResolvedValueOnce(step('question', 'send_chat_message', { format: 'question', payload: { question: '选择？', options: ['A', 'B'] } })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('waiting_for_input'));
    const pending = db.select(agentExecutionColumns).from(agentExecutions).get()!.pendingQuestion!;
    await service.answer({} as never, 'personal', CHAT_AGENT_ID, 'aex_budget', { questionId: pending.id, answer: 'A' });
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(2);
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'question')).get()!;
    expect(JSON.parse(call.output)).toMatchObject({ status: 'accepted', answer: 'A' });
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.modelMessages.filter((message) => message.role === 'user')).toHaveLength(1);
  });

  it('cancels a pending channel question and releases its native tool batch', async () => {
    const { db, service } = await setup(0);
    gateway.generateAgentStep.mockResolvedValueOnce(step('question', 'send_chat_message', { format: 'question', payload: { question: '继续？' } }));
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('waiting_for_input'));
    await service.cancel({} as never, 'personal', CHAT_AGENT_ID, 'aex_budget');
    await vi.waitFor(() => expect((service as unknown as { activeNativeBatches: Map<string, unknown> }).activeNativeBatches.size).toBe(0));
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!).toMatchObject({ status: 'cancelled', pendingQuestion: null });
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(1);
  });

  it('loads tools and rules on demand from the captured catalog', async () => {
    const { db, service } = await setup(0);
    const { files } = capturePlatform(db);
    gateway.generateAgentStep.mockResolvedValueOnce(step('discover_files', 'discover_tools', { groups: ['files'] })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    expect(names(gateway.generateAgentStep.mock.calls[0][0])).toEqual(CORE_CHAT_TOOLS);
    expect(gateway.generateAgentStep.mock.calls[0][0].systemPrompt).not.toContain('Legacy platform rules');
    expect(gateway.generateAgentStep.mock.calls[1][0].systemPrompt).not.toContain(CHAT_RULES.files.content);
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[1][0].messages)).toContain('Local image');
    expect(names(gateway.generateAgentStep.mock.calls[0][0])).not.toContain('upload_local_images');
    expect(names(gateway.generateAgentStep.mock.calls[1][0])).toContain('upload_local_images');
    expect(names(gateway.generateAgentStep.mock.calls[1][0])).toContain('upload_local_files');
    expect(names(gateway.generateAgentStep.mock.calls[1][0])).not.toContain('wait_project_task');
    const manifest = JSON.parse(files.find((file) => file.path === 'scripts/tools.json')!.content);
    const request = gateway.generateAgentStep.mock.calls[0][0];
    const exposed = [...request.builtinTools, ...request.skillScripts.map((script: { tool: unknown }) => script.tool)];
    expect(JSON.stringify(exposed).length).toBeLessThan(JSON.stringify(Object.values(manifest)).length * 0.5);
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'discover_files')).get()!;
    expect(call).toMatchObject({ status: 'completed', resultAppended: true, commandExecutionId: null });
    expect(JSON.parse(call.output).rules).toContainEqual({ topic: 'files', content: CHAT_RULES.files.content });
    expect(JSON.parse(call.output).toolNames).toEqual(expect.arrayContaining(['upload_local_images', 'upload_local_files']));
  });

  it('loads selected Skill bodies only on demand from the captured turn while preserving the main prompt', async () => {
    const { db, service } = await setup(0);
    capturePlatform(db);
    const snapshot = db.select(agentExecutionColumns).from(agentExecutions).get()!.capabilitySnapshot!;
    snapshot.agent.systemPrompt = 'Single main Chat prompt.';
    snapshot.skills.push({ id: 'selected_user_skill', name: 'selected-user-skill', instructions: '---\nname: selected-user-skill\ndescription: Use for selected user tasks.\n---\nKeep my selected Skill.', files: [] });
    snapshot.skills[0].files.find((file) => file.path === 'references/chat-rules/delivery.md')!.content += '\nCaptured reference marker.';
    db.update(agentExecutions).set({ capabilitySnapshot: snapshot }).run();
    gateway.generateAgentStep.mockResolvedValueOnce(step('read_wechat', 'discover_tools', { ruleTopics: ['delivery'], skillIds: ['selected_user_skill'] })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    for (const [request] of gateway.generateAgentStep.mock.calls) {
      expect(request.systemPrompt).toContain('Single main Chat prompt.');
      expect(request.systemPrompt).not.toContain('Agent package catalog root');
      expect(request.systemPrompt).not.toContain('Historical Shell evidence');
      expect(request.systemPrompt).not.toContain('Conversation-owned project tasks');
      expect(request.systemPrompt).not.toContain('Bound conversation tasks');
      expect(request.systemPrompt).not.toContain('Keep my selected Skill.');
      expect(request.systemPrompt).toContain('selected-user-skill');
      expect(request.systemPrompt).toContain('Use for selected user tasks.');
      expect(request.systemPrompt).not.toContain(CHAT_RULES.delivery.content);
      expect(names(request)).not.toContain('upload_local_images');
    }
    const output = JSON.parse(db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'read_wechat')).get()!.output);
    expect(output.toolNames).toEqual([]);
    expect(output.skills).toEqual([expect.objectContaining({ id: 'selected_user_skill', instructions: expect.stringContaining('Keep my selected Skill.') })]);
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[0][0].messages)).not.toContain('Keep my selected Skill.');
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[1][0].messages)).toContain('Keep my selected Skill.');
    expect(output.rules.map((rule: { topic: string }) => rule.topic)).toEqual(['delivery', 'tooling']);
    expect(output.rules[0].content).toContain('Captured reference marker.');
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[1][0].messages)).toContain('Captured reference marker.');
  });

  it('recovers loaded tools after compaction and a service restart, then resets at a new user turn', async () => {
    const { db, service, restartService } = await setup(0);
    capturePlatform(db);
    db.update(agentExecutions).set(executionUpdates('aex_budget', { displayMessages: [{ id: 'user1', role: 'user', content: 'Send files', createdAt: new Date().toISOString() }] })).run();
    gateway.generateAgentStep.mockResolvedValueOnce(step('discover_files', 'discover_tools', { groups: ['files'] })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    // A completed operation must not make the tool resident in subsequent user turns.
    db.insert(agentToolCalls).values({ id: 'used_image', executionId: 'aex_budget', workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID,
      toolCallId: 'used_image', toolName: 'skill_script', mcpToolName: 'upload_local_images', workingDirectory: '/tmp', status: 'completed', resultAppended: true }).run();
    db.update(agentExecutions).set(executionUpdates('aex_budget', { status: 'running', modelMessages: [{ role: 'user', content: 'Compacted checkpoint' }] })).run();
    gateway.generateAgentStep.mockResolvedValue(done);
    await advance(restartService());
    expect(names(gateway.generateAgentStep.mock.calls.at(-1)![0])).toContain('upload_local_images');
    db.update(agentExecutions).set(executionUpdates('aex_budget', { status: 'running', displayMessages: [{ id: 'user2', role: 'user', content: 'Next request', createdAt: new Date().toISOString() }], modelMessages: [{ role: 'user', content: 'Next request' }] })).run();
    await advance(restartService());
    expect(names(gateway.generateAgentStep.mock.calls.at(-1)![0])).not.toContain('upload_local_images');
  });

  it.each(['web_fetch', 'update_plan', 'ask_user'])('removes %s from the catalog, discovery and execution', async (removed) => {
    const { db, service } = await setup(0);
    const { skill } = capturePlatform(db);
    const attempted = removed === 'ask_user'
      ? { toolCallId: 'removed_call', toolName: removed, input: { question: 'Do you agree?' } }
      : removed === 'update_plan'
      ? { toolCallId: 'removed_call', toolName: removed, input: { steps: [{ step: 'Work', status: 'in_progress' }, { step: 'Report', status: 'pending' }] } }
      : { toolCallId: 'removed_call', toolName: 'skill_script', modelToolName: removed, skillId: skill.id, scriptPath: 'scripts/web-fetch.mjs', input: { url: 'https://example.com' }, arguments: ['{"url":"https://example.com"}'] };
    gateway.generateAgentStep.mockResolvedValueOnce(step('catalog', 'discover_tools', {}))
      .mockResolvedValueOnce(step('reload_removed', 'discover_tools', { toolNames: [removed] }))
      .mockResolvedValueOnce({ ...step('removed_call', removed, attempted.input), toolCalls: [attempted] })
      .mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    for (const [request] of gateway.generateAgentStep.mock.calls) expect(names(request)).not.toContain(removed);
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.plan).toEqual([]);
    const catalog = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'catalog')).get()!;
    expect(catalog.output).not.toContain(removed);
    for (const id of ['reload_removed', 'removed_call']) expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, id)).get()).toMatchObject({ status: 'failed', commandExecutionId: null, resultAppended: true });
  });

  it('executes a discovered tool with its captured contract and keeps discovery failures recoverable', async () => {
    const { db, service } = await setup(0);
    const { skill } = capturePlatform(db);
    const internal = service as unknown as {
      executeToolCall(request: unknown, slug: string, workspace: string, agent: string, execution: string, callId: string): Promise<void>;
    };
    const execute = internal.executeToolCall.bind(internal);
    const effects: string[] = [];
    vi.spyOn(internal, 'executeToolCall').mockImplementation(async (...args) => {
      const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, args[5])).get()!;
      if (call.mcpToolName !== 'upload_local_images') return execute(...args);
      effects.push(call.mcpToolName);
      db.update(agentToolCalls).set({ status: 'completed', output: 'Registered requested image.' }).where(eq(agentToolCalls.id, call.id)).run();
    });
    const image = { files: [{ path: '/tmp/screenshot.png', description: 'Screenshot' }] };
    gateway.generateAgentStep
      .mockResolvedValueOnce(step('invalid_discovery', 'discover_tools', { toolNames: ['unknown_tool'] }))
      .mockResolvedValueOnce(step('valid_discovery', 'discover_tools', { toolNames: ['upload_local_images'] }))
      .mockResolvedValueOnce({ ...step('send_image', 'upload_local_images', image), toolCalls: [{ toolCallId: 'send_image', toolName: 'skill_script', modelToolName: 'upload_local_images', skillId: skill.id, scriptPath: 'scripts/upload-local-images.mjs', input: image, arguments: [JSON.stringify(image)] }] })
      .mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    expect(effects).toEqual(['upload_local_images']);
    expect(names(gateway.generateAgentStep.mock.calls[1][0])).not.toContain('upload_local_images');
    const failed = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'invalid_discovery')).get()!;
    expect(failed).toMatchObject({ status: 'failed', resultAppended: true });
    expect(failed.output).toContain('unknown_tool');
    expect(names(gateway.generateAgentStep.mock.calls[3][0])).toContain('upload_local_images');
  });

  it.each([
    ['inspect_agents', {}],
    ['query_agents', { path: '/agents/agent/history/run' }],
    ['run_agent', { agentId: 'agent', task: 'User task', mode: 'new' }],
    ['inspect_agent_run', { runId: 'run' }],
    ['cancel_agent_execution', { agentId: 'agent', executionId: 'execution' }],
    ['create_agent', { name: 'agent', responsibility: 'User tasks', systemPrompt: 'Complete user tasks.' }],
    ['update_agent', { agentId: 'agent', name: 'renamed' }],
    ['delete_agent', { agentId: 'agent' }],
  ])('executes Skill %s immediately without discovery', async (name, input) => {
    const { db, service } = await setup(0);
    const { files } = capturePlatform(db);
    const manifest = JSON.parse(files.find((file) => file.path === 'scripts/tools.json')!.content);
    const definition = manifest[Object.keys(manifest).find((path) => manifest[path].name === name) ?? ''];
    const internal = service as unknown as { executeToolCall(...args: unknown[]): Promise<void> };
    const execute = vi.spyOn(internal, 'executeToolCall').mockImplementation(async (...args) => {
      db.update(agentToolCalls).set({ status: 'completed', output: 'Agent operation result.' }).where(eq(agentToolCalls.id, String(args[5]))).run();
    });
    gateway.generateAgentStep.mockResolvedValueOnce(step('direct', 'agent_skill', { name, input })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    expect(execute).toHaveBeenCalledOnce();
    expect(db.select().from(agentToolCalls).all()).toContainEqual(expect.objectContaining({ mcpToolName: name, status: 'completed', resultAppended: true }));
    const saved = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'direct')).get()!;
    expect(saved.input).toEqual(input);
    if (definition) {
      expect(saved.arguments).toEqual([JSON.stringify(input)]);
      expect(JSON.parse(saved.packageFiles.find((file) => file.path === 'scripts/tools.json')!.content)[saved.scriptPath!]).toEqual(definition);
    }
    for (const [request] of gateway.generateAgentStep.mock.calls) {
      expect(names(request)).not.toContain(name);
      expect(names(request)).toEqual(CORE_CHAT_TOOLS);
      expect(request.systemPrompt).not.toContain(CHAT_DELEGATION_RULE);
    }
    const response = gateway.generateAgentStep.mock.calls[1][0].messages.find((message: { role: string }) => message.role === 'tool');
    expect(response.content[0].toolName).toBe('agent_skill');
    expect(db.select().from(agentToolCalls).all().some((call) => call.mcpToolName === 'discover_tools')).toBe(false);
  });

  it('reads a captured Skill contract only on request, without granting direct function exposure', async () => {
    const { db, service } = await setup(0);
    const { files } = capturePlatform(db);
    files.find((file) => file.path === 'references/chat-rules/agents.md')!.content = 'Captured Agent instructions.';
    const snapshot = db.select(agentExecutionColumns).from(agentExecutions).get()!.capabilitySnapshot!;
    db.update(agentExecutions).set({ capabilitySnapshot: { ...snapshot, skills: [{ ...snapshot.skills[0], files }] } }).run();
    gateway.generateAgentStep.mockResolvedValueOnce(step('read', 'agent_skill', { name: 'run_agent' })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    const read = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'read')).get()!;
    expect(read).toMatchObject({ mcpToolName: 'agent_skill', status: 'completed', commandExecutionId: null });
    expect(JSON.parse(read.output)).toMatchObject({ name: 'run_agent', inputSchema: { required: ['agentId', 'task', 'mode'] }, instructions: expect.stringContaining('Captured Agent instructions.') });
    for (const [request] of gateway.generateAgentStep.mock.calls) {
      expect(names(request)).toEqual(CORE_CHAT_TOOLS);
      expect(request.systemPrompt).not.toContain('Captured Agent instructions.');
    }
  });

  it.each([
    { name: 'run_agent', input: { agentId: 'agent', task: 'Task' } },
    { name: 'run_agent', input: { agentId: 'agent', task: 'Task', mode: 'invalid' } },
    { name: 'cancel_agent_execution', input: { agentId: 'agent', executionId: 'execution', runId: 'child' } },
    { name: 'create_agent', input: {} },
    { name: 'delete_agent', input: {} },
    { name: 'control_agent_instance', input: { agentId: 'agent', executionId: 'execution', runId: 'child', action: 'pause' } },
    { name: 'query_platform', input: { path: '/agents' } },
  ])('rejects invalid Skill arguments before execution (%j)', async (input) => {
    const { db, service } = await setup(0);
    capturePlatform(db);
    const execute = vi.spyOn(service as unknown as { executeToolCall(): Promise<void> }, 'executeToolCall');
    gateway.generateAgentStep.mockResolvedValueOnce(step('invalid_skill', 'agent_skill', input)).mockResolvedValue(done);
    await advance(service);
    expect(execute).not.toHaveBeenCalled();
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'invalid_skill')).get()!;
    expect(call).toMatchObject({ status: 'failed', commandExecutionId: null, resultAppended: true });
    const failure = JSON.parse(call.output);
    expect(failure).toMatchObject({ code: 'PLATFORM_INPUT_INVALID', effect: 'not_started' });
    if (input.name === 'run_agent') expect(failure.evidence.skill.inputSchema.required).toEqual(['agentId', 'task', 'mode']);
  });

  it('executes an inspection through the original builtin path on the first step', async () => {
    const { db, service } = await setup(0);
    capturePlatform(db);
    const list = vi.fn().mockReturnValue([{ id: 'chosen', name: 'Chosen', responsibility: 'User tasks' }]);
    Object.assign(service, { collaboration: { list } });
    gateway.generateAgentStep.mockResolvedValueOnce(step('inspect', 'agent_skill', { name: 'inspect_agents', input: {} })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    expect(list).toHaveBeenCalledWith(WORKSPACE_ID);
    expect(db.select().from(agentToolCalls).get()).toMatchObject({ mcpToolName: 'inspect_agents', toolName: 'builtin', input: {}, status: 'completed' });
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[1][0].messages)).toContain('Chosen');
    expect(db.select().from(agentToolCalls).all()).toHaveLength(1);
  });

  it('executes a captured Agent script through the existing runner and blocks uncertain replays', async () => {
    const { db, service } = await setup(0);
    const { files } = capturePlatform(db);
    db.insert(commandExecutions).values({ id: 'command', command: 'captured script', cwd: '/tmp', status: 'succeeded', exitCode: 0 }).run();
    const start = vi.fn().mockResolvedValue({ id: 'command' });
    const wait = vi.fn().mockResolvedValue({ execution: { id: 'command', status: 'succeeded', exitCode: 0 }, stdout: 'Invalid result after a possible write.', output: 'Invalid result after a possible write.' });
    Object.assign(service, { skillScripts: { start, wait } });
    const input = { agentId: 'owner', executionId: 'execution' };
    gateway.generateAgentStep.mockResolvedValueOnce(step('first', 'agent_skill', { name: 'cancel_agent_execution', input }))
      .mockResolvedValueOnce(step('replay', 'agent_skill', { name: 'cancel_agent_execution', input })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(files, 'scripts/cancel-agent-execution.mjs', [JSON.stringify(input)], expect.objectContaining({ chatContext: expect.objectContaining({ executionId: 'aex_budget' }) }));
    const first = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'first')).get()!;
    expect(first).toMatchObject({ toolName: 'skill_script', mcpToolName: 'cancel_agent_execution', commandExecutionId: 'command', status: 'failed' });
    const replay = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'replay')).get()!;
    expect(replay).toMatchObject({ status: 'failed', commandExecutionId: null });
    expect(JSON.parse(replay.output)).toMatchObject({ code: 'PLATFORM_REPLAY_BLOCKED', effect: 'unknown' });
    for (const [request] of gateway.generateAgentStep.mock.calls.slice(1)) {
      for (const message of request.messages.filter((message: { role: string }) => message.role === 'tool')) {
        for (const part of message.content) expect(part.toolName).toBe('agent_skill');
      }
    }
  });

  it('keeps the dispatch-only acknowledgement when invoked through a Skill', async () => {
    const { db, service } = await setup(0);
    capturePlatform(db);
    const internal = service as unknown as { dispatchBackgroundAgent(...args: unknown[]): Promise<string> };
    const dispatch = vi.spyOn(internal, 'dispatchBackgroundAgent').mockImplementation(async (...args) => {
      const call = args[4] as typeof agentToolCalls.$inferSelect;
      db.update(agentToolCalls).set({ input: { ...call.input as object, __backgroundExecutionId: 'background' } }).where(eq(agentToolCalls.id, call.id)).run();
      return JSON.stringify({ executionId: 'background', background: true });
    });
    gateway.generateAgentStep.mockResolvedValueOnce(step('dispatch', 'agent_skill', { name: 'run_agent', input: { agentId: 'agent', task: 'Original task', mode: 'new' } }));
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    expect(dispatch).toHaveBeenCalledOnce();
    expect(gateway.generateAgentStep).toHaveBeenCalledOnce();
    expect(db.select().from(agentToolCalls).get()).toMatchObject({ mcpToolName: 'run_agent', toolName: 'builtin', status: 'completed', resultAppended: true });
  });

  it('keeps full rules out of system after compaction and in a new turn', async () => {
    const { db, service, restartService } = await setup(0);
    const { files } = capturePlatform(db);
    const snapshot = db.select(agentExecutionColumns).from(agentExecutions).get()!.capabilitySnapshot!;
    files.find((file) => file.path === 'references/chat-rules/agents.md')!.content = 'Captured Agent operation rules.';
    db.update(agentExecutions).set({ capabilitySnapshot: { ...snapshot, skills: [{ ...snapshot.skills[0], files }] } }).run();
    gateway.generateAgentStep.mockResolvedValue(done);
    await advance(service);
    for (const id of ['compacted', 'next-user-turn']) {
      db.update(agentExecutions).set(executionUpdates('aex_budget', { status: 'running', modelMessages: [{ role: 'user', content: 'Continue' }], displayMessages: [{ id, role: 'user', content: 'Continue', createdAt: new Date().toISOString() }] })).run();
      await advance(restartService());
    }
    for (const [request] of gateway.generateAgentStep.mock.calls) {
      expect(request.systemPrompt).not.toContain('Captured Agent operation rules.');
      expect(request.systemPrompt).not.toContain(CHAT_DELEGATION_RULE);
      expect(names(request)).toEqual(CORE_CHAT_TOOLS);
      expect(names(request)).not.toContain('upload_local_images');
    }
    expect(db.select().from(agentToolCalls).all()).toEqual([]);
  });

  it('rejects an undiscovered Agent dispatch without executing it', async () => {
    const { db, service } = await setup(0);
    capturePlatform(db);
    const execute = vi.spyOn(service as unknown as { executeToolCall(): Promise<void> }, 'executeToolCall');
    gateway.generateAgentStep.mockResolvedValueOnce(step('hidden_agent', 'run_agent', { agentId: 'agent', task: 'Task', mode: 'new' })).mockResolvedValue(done);
    await advance(service);
    expect(execute).not.toHaveBeenCalled();
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'hidden_agent')).get()!;
    expect(call).toMatchObject({ status: 'failed', resultAppended: true, commandExecutionId: null });
    expect(call.output).toContain('agent_skill');
  });

  it('rejects an undiscovered script without starting it and explains how to load it', async () => {
    const { db, service } = await setup(0);
    const { skill } = capturePlatform(db);
    const call = { toolCallId: 'hidden', toolName: 'skill_script', modelToolName: 'upload_local_images', skillId: skill.id, scriptPath: 'scripts/upload-local-images.mjs', input: { files: [] }, arguments: ['{"files":[]}'] };
    gateway.generateAgentStep.mockResolvedValueOnce({ ...step('hidden', 'upload_local_images', call.input), toolCalls: [call] }).mockResolvedValue(done);
    await advance(service);
    const saved = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'hidden')).get()!;
    expect(saved).toMatchObject({ status: 'failed', resultAppended: true, commandExecutionId: null });
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[1][0].messages)).toContain('discover_tools');
    expect(names(gateway.generateAgentStep.mock.calls[1][0])).not.toContain('upload_local_images');
  });

  it('records tool activity without queuing WeChat tool-start messages', async () => {
    const { db, service } = await setup(0);
    db.insert(externalChats).values({ id: 'wechat:user', workspaceId: WORKSPACE_ID, channel: 'wechat', externalId: 'user', userId: 'user', executionId: 'aex_budget' }).run();
    const internal = service as unknown as { executeToolCall(...args: unknown[]): Promise<void> };
    let finishTool!: () => void;
    vi.spyOn(internal, 'executeToolCall').mockImplementation(async (...args) => {
      await new Promise<void>((resolve) => { finishTool = resolve; });
      db.update(agentToolCalls).set({ status: 'completed', output: 'done' }).where(eq(agentToolCalls.id, String(args[5]))).run();
    });
    vi.useFakeTimers();
    try {
      const toolCalls = [{ toolCallId: 'inspect', toolName: 'discover_tools', input: {} }];
      gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [{ role: 'assistant', content: toolCalls.map((call) => ({ type: 'tool-call', ...call })) }], toolCalls, finishReason: 'tool-calls', contextDropped: 0 }).mockResolvedValue(done);
      await advance(service);
      await vi.waitFor(() => expect(finishTool).toBeTypeOf('function'));
      const notices = () => db.select().from(chatSubmissions).all().map((row) => (row.reference as { dispatchNotice?: string } | null)?.dispatchNotice);
      expect(notices()).toEqual([]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(notices()).toEqual([]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(notices()).toEqual([]);
      expect(db.select().from(agentExecutionEvents).all().map((row) => row.data)).toContainEqual(expect.objectContaining({ kind: 'native_activity', phase: 'tool_start' }));
      const beforeFinish = notices().length;
      finishTool();
      await vi.waitFor(() => expect(db.select().from(agentToolCalls).get()!.status).toBe('completed'));
      await vi.advanceTimersByTimeAsync(40_000);
      expect(notices()).toHaveLength(beforeFinish);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not mark a newly started turn failed when it only aborted a predecessor still unwinding its own model request', async () => {
    const { db, service } = await setup(0);
    const internal = service as unknown as { activeModelRequests: Map<string, AbortController> };
    // Simulates continueTurn's interrupt=true cancelTurn: it aborts the in-flight model request
    // and flips status back to 'running' for the next turn before the aborted request's own
    // catch block runs. That catch block must recognize the abort and skip marking the (now
    // different) running turn as failed.
    gateway.generateAgentStep.mockImplementationOnce(async () => {
      const controller = internal.activeModelRequests.get('aex_budget')!;
      controller.abort();
      db.update(agentExecutions).set({ status: 'running' }).where(eq(agentExecutions.id, 'aex_budget')).run();
      throw new Error(controller.signal.reason instanceof Error ? controller.signal.reason.message : 'aborted');
    });
    await advance(service);
    const execution = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'aex_budget')).get()!;
    expect(execution.status).toBe('running');
    expect(execution.error).toBeNull();
    expect(execution.errorCode).toBeNull();
  });
});
