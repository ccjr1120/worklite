import { agentExecutionColumns, agentExecutions, agentRuntimeRuns, agents as agentDefinitions, auditLogs, chatSubmissions, createDb, initializeDatabase, type Database } from '@worklite/db';
// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import type { AgentEngine } from '@worklite/contracts';
import { eq } from 'drizzle-orm';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CodexAppServerService } from './codex-app-server.service';
import type { CommandsService } from '../commands/commands.service';
import { AgentExecutionsService } from './agent-executions.service';
import { AgentsService } from './agents.service';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { ChatDispatchService } from './chat-dispatch.service';
import { AgentRuntimeService } from './agent-runtime.service';
import { AgentCollaborationService } from './agent-collaboration.service';
import { AgentHistoryService } from './agent-history.service';
import { WorkspaceService } from '../teams/teams.service';
import { WorkspaceResourcesService } from '../teams/team-resources.service';
import { BadRequestException } from '@nestjs/common';
import type { ProjectExecutorRequest } from './project-executor.types';

const request = {} as Request;
let db: Database;
let root: string;
let runtime: AgentRuntimeService;
let executions: AgentExecutionsService;

afterEach(async () => {
  await runtime?.onModuleDestroy();
  if (executions) await vi.waitFor(() => expect((executions as unknown as { scheduledExecutions: Set<string> }).scheduledExecutions.size).toBe(0));
  db?.$client.close();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function setup(execute: (request: ProjectExecutorRequest) => Promise<string>, runtimeKind: AgentEngine = 'codex', assignedTools = false) {
  root = await mkdtemp(join(process.cwd(), '.worklite-agent-test-'));
  vi.stubEnv('WORKLITE_AGENT_RUNTIME_DIR', join(root, 'sessions'));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => [] })));
  db = createDb(':memory:');
  await initializeDatabase(db);
  const workspaces = new WorkspaceService(db);
  const unused = {} as never;
  const providers = new WorkspaceResourcesService(db, workspaces, unused, unused, unused);
  const resources = { reconcileWorkspaceSkills: async () => {}, agentMcpRuntimes: async () => [], workflowMcpRuntimes: async () => [], resolveSkillIds: async (_workspace: string, ids: string[]) => ids, providerRuntime: providers.providerRuntime.bind(providers) };
  const agents = new AgentsService(db, workspaces, resources as never);
  const adapter = { requireModel: vi.fn(async (_workspaceId: string, _executor: string, _model: string) => {}), captureLaunch: async (executor: string, model: string | null) => ({ executor, model, commandArguments: ['codex'] }), execute: vi.fn(execute) };
  runtime = new AgentRuntimeService(db, adapter as never);
  const channel = new ChatMessageChannelService(db);
  const collaboration = assignedTools ? new AgentCollaborationService(db, resources as never, unused, unused, adapter as never, undefined, undefined, channel) : undefined;
  executions = new AgentExecutionsService(db, workspaces, resources as never, unused, unused, unused, unused, unused, unused, { notify: () => {} } as never, runtime, collaboration, channel);
  const agent = await agents.create(request, 'personal', { name: 'Runtime Agent', responsibility: '', systemPrompt: 'Original instructions', runtime: { kind: runtimeKind, projectDirectory: root }, providerId: null, model: '', skillIds: [], mcpServerIds: [] });
  return { agents, agent, adapter, workspaces };
}

async function settled(id: string) {
  await vi.waitFor(() => expect((executions as unknown as { scheduledExecutions: Set<string> }).scheduledExecutions.has(id)).toBe(false));
  return db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, id)).get()!;
}

describe('runtime-backed Agent execution API', () => {
  it('keeps the engine question on its owner and resumes the original engine on answer', async () => {
    const { agent, adapter } = await setup(async (turn) => `Selected: ${await turn.onQuestion!('Which branch?')}`);
    const conversation = await executions.createConversation(request, 'personal');
    const execution = await executions.create(request, 'personal', agent.id, { message: 'Work' }, (tx, id) => {
      tx.update(agentExecutions).set({ conversationId: conversation.id }).where(eq(agentExecutions.id, id)).run();
    });
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, execution.id)).get()!.status).toBe('waiting_for_input'));
    const parent = await executions.get(request, 'personal', 'agt_system_helper_chat', conversation.id);
    expect(parent).toMatchObject({ status: 'completed', conversationStatus: 'waiting_for_input', pendingQuestion: null });
    const questionId = (await executions.get(request, 'personal', agent.id, execution.id)).pendingQuestion!.id;
    await executions.answer(request, 'personal', 'agt_system_helper_chat', conversation.id, { questionId, answer: 'main' });
    expect((await settled(execution.id)).displayMessages.at(-1)!.content).toBe('Selected: main');
    expect((await executions.get(request, 'personal', 'agt_system_helper_chat', conversation.id)).pendingQuestion).toBeNull();
    expect(adapter.execute).toHaveBeenCalledOnce();
  });

  it.each(['codex', 'claude'] as const)('switches the Gateway model of a migrated %s lead with assigned tools in its original root session', async (kind) => {
    let ready = false;
    let turns = 0;
    const { agent, adapter } = await setup(async (turn) => {
      if (++turns > 1) {
        expect(turn.runtimeSession?.resumeId).toBe('saved-root-session');
        expect(turn).toMatchObject({ model: 'new-provider/new-model', launch: { model: 'new-provider/new-model' }, modelParameters: { reasoningEffort: 'low' } });
        expect(turn.input).toContain('New direction');
        await turn.runtimeSession!.onSession('saved-root-session');
        return 'New root result';
      }
      await turn.runtimeSession!.onSession('saved-root-session');
      await turn.onTextDelta?.('Saved root output');
      ready = true;
      return new Promise<string>((_resolve, reject) => turn.signal.addEventListener('abort', () => reject(turn.signal.reason), { once: true }));
    }, kind, true);
    db.insert(agentDefinitions).values({ id: 'private-child', workspaceId: 'workspace_personal', name: 'Private child', responsibility: 'Assist', systemPrompt: 'Assist', kind: 'custom', model: 'provider/model' }).run();
    const collaboration = { subAgentIds: ['private-child'], capabilities: [], publicModels: ['old-provider/old-model'] };
    db.update(agentDefinitions).set({ collaboration }).where(eq(agentDefinitions.id, agent.id)).run();
    const first = await executions.create(request, 'personal', agent.id, { message: 'Original direction' });
    await vi.waitFor(() => expect(ready).toBe(true));
    db.update(agentDefinitions).set({ collaboration: { ...collaboration, publicModels: ['new-provider/new-model'], modelParameters: { 'new-provider/new-model': { reasoningEffort: 'low' } } } }).where(eq(agentDefinitions.id, agent.id)).run();
    await executions.continue(request, 'personal', agent.id, first.id, { message: 'New direction' });
    const result = await settled(first.id);
    expect(result.status).toBe('completed');
    expect(result.displayMessages.map((message) => message.content)).toEqual(['Original direction', 'Saved root output', 'New direction', 'New root result']);
    const runs = db.select().from(auditLogs).where(eq(auditLogs.action, 'agent.invocation')).all();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.metadata?.model).toBe('new-provider/new-model');
    expect(adapter.execute).toHaveBeenCalledTimes(2);
  });

  it.each(['codex', 'claude', 'antigravity'] as const)('%s interrupts a running turn, waits for cleanup and retains its session and partial reply', async (kind) => {
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => { release = resolve; });
    let stopping = false;
    let turns = 0;
    const { agent, adapter } = await setup(async (turn) => {
      if (++turns > 1) {
        expect(stopping).toBe(true);
        expect(turn.runtimeSession?.resumeId).toBe('saved-thread');
        expect(turn.input).toBe('New direction');
        expect(await readFile(join(turn.projectDirectory, 'existing-output.txt'), 'utf8')).toBe('Existing output');
        return 'New result';
      }
      await turn.runtimeSession!.onSession('saved-thread');
      await writeFile(join(turn.projectDirectory, 'existing-output.txt'), 'Existing output');
      await turn.onTextDelta?.('Saved partial result');
      await new Promise<void>((resolve) => turn.signal.addEventListener('abort', () => { stopping = true; resolve(); }, { once: true }));
      await cleanup;
      turn.signal.throwIfAborted();
      return 'Stale result';
    }, kind);
    const first = await executions.create(request, 'personal', agent.id, { message: 'Original direction' });
    await vi.waitFor(() => expect(turns).toBe(1));
    await vi.waitFor(() => expect(adapter.execute.mock.calls[0]?.[0].signal.aborted).toBe(false));
    // Invalid messages must not stop useful work.
    await expect(executions.continue(request, 'personal', agent.id, first.id, { message: ' ' })).rejects.toThrow();
    expect(stopping).toBe(false);
    let accepted = false;
    const continuation = executions.continue(request, 'personal', agent.id, first.id, { message: 'New direction' }).then((view) => { accepted = true; return view; });
    await vi.waitFor(() => expect(stopping).toBe(true));
    expect(accepted).toBe(false);
    expect(turns).toBe(1);
    release();
    expect((await continuation).id).toBe(first.id);
    expect((await settled(first.id)).status).toBe('completed');
    const view = await executions.get(request, 'personal', agent.id, first.id);
    expect(view.messages.map((message) => message.content)).toEqual(['Original direction', 'Saved partial result', 'New direction', 'New result']);
    expect(db.select().from(agentRuntimeRuns).all().map((run) => run.status)).toEqual(['cancelled', 'completed']);
    expect(adapter.execute.mock.calls[1]?.[0].resourceDirectory).toBe(adapter.execute.mock.calls[0]?.[0].resourceDirectory);
    expect(adapter.execute).toHaveBeenCalledTimes(2);
  });

  it.each(['codex', 'claude'] as const)('%s serializes rapid direction changes without overlapping turns or losing accepted messages', async (kind) => {
    let active = 0;
    let started = false;
    const { agent } = await setup(async (turn) => {
      active++;
      expect(active).toBe(1);
      try {
        await turn.runtimeSession!.onSession('saved-thread');
        started = true;
        if (turn.input.includes('Final direction')) {
          expect(turn.input).toContain('Intermediate direction');
          return 'Final result';
        }
        return await new Promise<string>((_resolve, reject) => {
          turn.signal.addEventListener('abort', () => reject(turn.signal.reason), { once: true });
          if (turn.signal.aborted) reject(turn.signal.reason);
        });
      } finally { active--; }
    }, kind);
    const first = await executions.create(request, 'personal', agent.id, { message: 'Original direction' });
    await vi.waitFor(() => expect(started).toBe(true));
    const views = await Promise.all([
      executions.continue(request, 'personal', agent.id, first.id, { message: 'Intermediate direction' }),
      executions.continue(request, 'personal', agent.id, first.id, { message: 'Final direction' }),
    ]);
    expect(views.map((view) => view.id)).toEqual([first.id, first.id]);
    const result = await settled(first.id);
    expect(result.status).toBe('completed');
    expect(result.displayMessages.filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['Original direction', 'Intermediate direction', 'Final direction']);
    expect(result.displayMessages.at(-1)?.content).toBe('Final result');
    expect(active).toBe(0);
  });

  it('honors an explicit stop while a direction change is waiting for native cleanup', async () => {
    let ready = false;
    let stopping = false;
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => { release = resolve; });
    const { agent, adapter } = await setup(async (turn) => {
      await turn.runtimeSession!.onSession('saved-thread');
      ready = true;
      await new Promise<void>((resolve) => turn.signal.addEventListener('abort', () => { stopping = true; resolve(); }, { once: true }));
      await cleanup;
      turn.signal.throwIfAborted();
      return 'Stale reply';
    });
    const first = await executions.create(request, 'personal', agent.id, { message: 'Original direction' });
    await vi.waitFor(() => expect(ready).toBe(true));
    const continuation = executions.continue(request, 'personal', agent.id, first.id, { message: 'Change direction' });
    const rejected = expect(continuation).rejects.toThrow('cancelled by the user');
    await vi.waitFor(() => expect(stopping).toBe(true));
    const stop = executions.cancel(request, 'personal', agent.id, first.id);
    // Let ownership validation complete before releasing the old turn.
    await vi.waitFor(() => expect((executions as unknown as { pendingContinuations: Map<string, Set<AbortController>> }).pendingContinuations.get(first.id)?.values().next().value?.signal.aborted).toBe(true));
    release();
    await rejected;
    expect((await stop).status).toBe('cancelled');
    expect((await settled(first.id)).displayMessages.map((message) => message.content)).toEqual(['Original direction']);
    expect(adapter.execute).toHaveBeenCalledOnce();
  });

  it.each(['codex', 'claude', 'antigravity'] as const)('exposes %s lead reply chunks and tool work before the turn completes', async (runtimeKind) => {
    const partial = '验证结果'.repeat(1000); // Large enough to exercise the packed event column.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let notify!: () => void;
    const emitted = new Promise<void>((resolve) => { notify = resolve; });
    const { agent } = await setup(async (request) => {
      await request.runtimeSession!.onSession('saved-thread');
      await request.onTextDelta?.('我先检查测试');
      await request.onEvent?.({ phase: runtimeKind === 'codex' ? 'codex.item_completed' : `${runtimeKind}.agent_message`, itemType: runtimeKind === 'codex' ? 'agentMessage' : 'agent_message', text: '我先检查测试' });
      await request.onEvent?.({ phase: runtimeKind === 'codex' ? 'codex.item_started' : `${runtimeKind}.tool_started`, itemId: 'tool', itemType: runtimeKind === 'codex' ? 'commandExecution' : 'Bash', summary: 'pnpm test' });
      await request.onTextDelta?.(partial);
      notify();
      await gate;
      return '验证结果已确认';
    }, runtimeKind);
    const execution = await executions.create(request, 'personal', agent.id, { message: '检查测试' });
    try {
      await emitted;
      const history = new AgentHistoryService(db, new WorkspaceService(db));
      // The existing text batch flushes independently of the engine's turn completion.
      await vi.waitFor(async () => {
        const detail = await history.detail(request, agent.id, execution.id);
        expect(detail.run.currentActivity).toEqual({ phase: 'tool', toolName: 'pnpm test' });
        expect(detail.run.activities).toEqual([
          expect.objectContaining({ kind: 'message', text: '我先检查测试' }),
          expect.objectContaining({ kind: 'tool', summary: 'pnpm test', status: 'running' }),
          expect.objectContaining({ kind: 'message', text: partial }),
        ]);
      });
    } finally { release(); }
    expect((await settled(execution.id)).displayMessages.at(-1)?.content).toBe('验证结果已确认');
  });

  it('continues the captured backend and instructions after draft settings change', async () => {
    const { agents, agent, adapter } = await setup(async (request) => {
      await request.runtimeSession!.onSession('saved-thread');
      return `Reply: ${request.input}`;
    });
    const execution = await executions.create(request, 'personal', agent.id, { message: 'hello' });
    expect((await settled(execution.id)).status).toBe('completed');
    await agents.update(request, 'personal', agent.id, { runtime: { kind: 'claude', projectDirectory: root }, systemPrompt: 'Changed instructions' });
    await executions.continue(request, 'personal', agent.id, execution.id, { message: 'continue' });
    const row = await settled(execution.id);
    expect(row.status).toBe('completed');
    expect(row.displayMessages.map((message) => message.content)).toEqual(['hello', 'Reply: hello', 'continue', 'Reply: continue']);
    const second = adapter.execute.mock.calls[1][0];
    expect(second.launch.executor).toBe('codex');
    expect(second.systemPrompt).toContain('Original instructions');
    expect(second.systemPrompt).toContain('report_background_task');
    expect(second.systemPrompt).not.toContain('Changed instructions');
    expect(second.runtimeSession?.resumeId).toBe('saved-thread');
    expect(second.input).toBe('continue');
    expect(db.select().from(agentRuntimeRuns).all()).toHaveLength(2);
  });

  it('routes the existing answers API back into the live session', async () => {
    const { agent, adapter } = await setup(async (request) => {
      await request.runtimeSession!.onSession('saved-thread');
      return `Selected: ${await request.onQuestion!('Which branch?')}`;
    });
    const execution = await executions.create(request, 'personal', agent.id, { message: 'work' });
    await vi.waitFor(async () => expect((await executions.get(request, 'personal', agent.id, execution.id)).status).toBe('waiting_for_input'));
    const waiting = await executions.get(request, 'personal', agent.id, execution.id);
    await executions.answer(request, 'personal', agent.id, execution.id, { questionId: waiting.pendingQuestion!.id, answer: 'main' });
    const row = await settled(execution.id);
    expect(row.status).toBe('completed');
    expect(row.displayMessages.at(-1)?.content).toBe('Selected: main');
    expect(row.pendingQuestion).toBeNull();
    expect(adapter.execute).toHaveBeenCalledOnce();
  });

  it('cancels waiting work, refuses blind retry and resumes only for a new explicit message', async () => {
    let attempt = 0;
    const { agent, adapter } = await setup(async (request) => {
      await request.runtimeSession!.onSession('saved-thread');
      if (++attempt === 1) return (await request.onQuestion!('Waiting'))!;
      return 'Continued';
    });
    const execution = await executions.create(request, 'personal', agent.id, { message: 'work' });
    await vi.waitFor(async () => expect((await executions.get(request, 'personal', agent.id, execution.id)).status).toBe('waiting_for_input'));
    await executions.cancel(request, 'personal', agent.id, execution.id);
    expect((await settled(execution.id)).status).toBe('cancelled');
    await executions.continue(request, 'personal', agent.id, execution.id, { message: 'Inspect prior work, then continue' });
    expect((await settled(execution.id)).status).toBe('completed');
    expect(adapter.execute.mock.calls[1][0].runtimeSession?.resumeId).toBe('saved-thread');
  });

  it('fails a waiting conversation and retires its question when the backend exits', async () => {
    const { agent } = await setup(async (request) => {
      const answer = request.onQuestion!('Waiting');
      void answer.catch(() => undefined);
      await Promise.resolve();
      throw new Error('Backend exited during question');
    });
    const execution = await executions.create(request, 'personal', agent.id, { message: 'work' });
    const row = await settled(execution.id);
    expect(row.status).toBe('failed');
    expect(row.pendingQuestion).toBeNull();
    expect(row.error).toContain('Backend exited during question');
    await vi.waitFor(() => expect((runtime as unknown as { answers: Map<string, unknown> }).answers.size).toBe(0));
  });

  it('closes resources and rejects further messages before starting another run', async () => {
    const { agent, adapter } = await setup(async () => 'done');
    const execution = await executions.create(request, 'personal', agent.id, { message: 'work' });
    await settled(execution.id);
    await executions.closeRuntimeSession(request, 'personal', agent.id, execution.id);
    await expect(executions.continue(request, 'personal', agent.id, execution.id, { message: 'again' })).rejects.toThrow('closed');
    expect(adapter.execute).toHaveBeenCalledOnce();
    expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, execution.id)).get()?.status).toBe('completed');
  });

  it('records runtime failures and requires a new instruction instead of replaying the failed turn', async () => {
    const { agent, adapter } = await setup(async () => { throw new Error('Backend unavailable'); });
    const execution = await executions.create(request, 'personal', agent.id, { message: 'work' });
    const row = await settled(execution.id);
    expect(row.status).toBe('failed');
    expect(row.error).toContain('Backend unavailable');
    await expect(executions.retry(request, 'personal', agent.id, execution.id)).rejects.toThrow('cannot be replayed');
    expect(adapter.execute).toHaveBeenCalledOnce();
  });

  it('fails an explicit continuation when the original engine session was never saved', async () => {
    const { agent, adapter } = await setup(async () => { throw new Error('Startup could not confirm the session'); });
    const first = await executions.create(request, 'personal', agent.id, { message: 'Work' });
    expect((await settled(first.id)).status).toBe('failed');
    await executions.continue(request, 'personal', agent.id, first.id, { message: 'Continue' });
    expect(await settled(first.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('The original engine session was not saved') });
    expect(adapter.execute).toHaveBeenCalledOnce();
  });

  it('retains public text streamed before a backend failure', async () => {
    const { agent } = await setup(async (request) => {
      await request.onTextDelta?.('已经检查了配置，准备运行测试');
      throw new Error('Backend disconnected');
    });
    const execution = await executions.create(request, 'personal', agent.id, { message: '检查实现' });
    expect((await settled(execution.id)).status).toBe('failed');
    const detail = await new AgentHistoryService(db, new WorkspaceService(db)).detail(request, agent.id, execution.id);
    expect(detail.run.activities).toEqual([expect.objectContaining({ kind: 'message', text: '已经检查了配置，准备运行测试' })]);
    expect(detail.run.currentActivity).toBeNull();
  });
});

it('resolves the new Provider and model parameters on a runtime continuation and retains the saved session', async () => {
  const { agents, agent, adapter } = await setup(async (request) => {
    await request.runtimeSession!.onSession('saved-thread');
    return 'Done';
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true, json: async () => url.endsWith('/old-id')
      ? { name: 'old-provider', protocol: 'openai/responses', models: ['old-model'] }
      : url.endsWith('/new-id') ? { name: 'new-provider', protocol: 'openai/responses', models: ['new-model'] } : [],
  })));
  const modelParameters = { reasoningEffort: 'high' as const, serviceTier: 'fast' as const };
  await agents.update(request, 'personal', agent.id, { providerId: 'old-id', model: 'old-model', modelParameters });
  const execution = await executions.create(request, 'personal', agent.id, { message: 'Work' });
  expect((await settled(execution.id)).status).toBe('completed');
  expect(adapter.execute.mock.calls[0]?.[0]).toMatchObject({ model: 'old-provider/old-model', modelParameters });
  await agents.update(request, 'personal', agent.id, { providerId: 'new-id', model: 'new-model', modelParameters: { reasoningEffort: 'low' } });

  adapter.requireModel.mockRejectedValueOnce(new BadRequestException('The new Provider cannot serve this engine.'));
  await executions.continue(request, 'personal', agent.id, execution.id, { message: 'Continue' });
  expect(await settled(execution.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('The new Provider cannot serve this engine') });
  expect(adapter.execute).toHaveBeenCalledOnce();

  await executions.continue(request, 'personal', agent.id, execution.id, { message: 'Continue after the Provider is restored' });
  expect((await settled(execution.id)).status).toBe('completed');
  expect(adapter.execute.mock.calls[1]?.[0]).toMatchObject({
    model: 'new-provider/new-model', launch: { model: 'new-provider/new-model' },
    modelParameters: { reasoningEffort: 'low' }, runtimeSession: { resumeId: 'saved-thread' },
  });
  expect(adapter.requireModel).toHaveBeenLastCalledWith('workspace_personal', 'codex', 'new-provider/new-model');
});

it('captures a runtime model candidate and its own parameters from collaboration settings', async () => {
  const { agents, agent, adapter } = await setup(async () => 'Done');
  const parameters = { reasoningEffort: 'high' as const, serviceTier: 'fast' as const };
  await agents.update(request, 'personal', agent.id, { collaboration: { subAgentIds: [], capabilities: [], publicModels: ['provider/model'], modelParameters: { 'provider/model': parameters } } });
  const execution = await executions.create(request, 'personal', agent.id, { message: 'Work' });
  expect((await settled(execution.id)).status).toBe('completed');
  expect(adapter.execute.mock.calls[0]?.[0]).toMatchObject({ model: 'provider/model', modelParameters: parameters });
});


// Exercise the real Codex adapter and bound MCP tools without launching a model or shell.
async function codexTurn(turn: ProjectExecutorRequest, work: (client: Client) => Promise<void>, answer = '', nativeQuestion?: (response: unknown) => void): Promise<string> {
  let receive!: (event: { type: string; data: string }) => void;
  let complete!: (value: { status: string }) => void;
  const completion = new Promise<{ status: string }>((resolve) => { complete = resolve; });
  const emit = (message: unknown) => receive({ type: 'stdout', data: `${JSON.stringify(message)}\n` });
  let answerQuestion!: (value: unknown) => void;
  const questionResponse = new Promise<unknown>((resolve) => { answerQuestion = resolve; });
  const commands = {
    openStdioProcess: async (_args: unknown, _cwd: unknown, _env: unknown, listener: typeof receive) => {
      receive = listener;
      return { executionId: 'codex-test-command', completion,
        write: async (line: string) => {
          const rpc = JSON.parse(line);
          if (rpc.id === 'confirm-rpc' && !rpc.method) answerQuestion(rpc.result);
          if (rpc.method === 'initialize') emit({ id: rpc.id, result: { userAgent: 'codex/0.163.0' } });
          if (rpc.method === 'thread/start' || rpc.method === 'thread/resume') emit({ id: rpc.id, result: { thread: { id: 'test-thread' }, model: rpc.params.model, modelProvider: rpc.params.modelProvider } });
          if (rpc.method === 'turn/start') {
            emit({ id: rpc.id, result: { turn: { id: 'test-turn' } } });
            const server = turn.mcpServers.find((server) => server.allowedTools.includes('report_background_task'))!;
            const client = new Client({ name: 'codex-result-test', version: '1' });
            try {
              await client.connect(new StreamableHTTPClientTransport(new URL(server.endpoint), { requestInit: { headers: { Authorization: `Bearer ${server.authToken}` } } }));
              // Earlier commentary must not satisfy a missing answer.
              emit({ method: 'item/completed', params: { threadId: 'test-thread', item: { id: 'progress', type: 'agentMessage', phase: 'commentary', text: 'Investigating' } } });
              if (nativeQuestion) {
                emit({ id: 'confirm-rpc', method: 'item/tool/requestUserInput', params: { turnId: 'test-turn', questions: [{ id: 'confirm', question: '按方案实施？', options: [{ label: '确认' }, { label: '调整' }] }] } });
                nativeQuestion(await questionResponse);
              }
              await work(client);
              if (answer) emit({ method: 'item/completed', params: { threadId: 'test-thread', item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: answer } } });
              emit({ method: 'item/completed', params: { threadId: 'test-thread', item: { id: 'closing', type: 'agentMessage', phase: 'final_answer', text: '' } } });
              emit({ method: 'turn/completed', params: { threadId: 'test-thread', turn: { id: 'test-turn', status: 'completed', error: null } } });
            } finally { await client.close(); }
          }
        },
        close: async () => { complete({ status: 'succeeded' }); },
      };
    },
    cancel: async () => { complete({ status: 'cancelled' }); },
  };
  return new CodexAppServerService(commands as unknown as CommandsService).execute(turn, { directory: turn.projectDirectory, systemPrompt: turn.systemPrompt, mcpServers: [] });
}

function enableAssignedTools(agentId: string) {
  db.insert(agentDefinitions).values({ id: 'unused-child', workspaceId: 'workspace_personal', name: 'Unused child', responsibility: 'Assist', systemPrompt: 'Assist', kind: 'custom', model: 'provider/model' }).run();
  db.update(agentDefinitions).set({ collaboration: { subAgentIds: ['unused-child'], capabilities: [], publicModels: [] } }).where(eq(agentDefinitions.id, agentId)).run();
}

describe('Codex empty closing messages through Agent settlement', () => {
  it.each([false, true])('completes a delivered result with no final text (assigned tools=%s)', async (assignedTools) => {
    const { agent } = await setup((turn) => codexTurn(turn, async (client) => {
      if (assignedTools) expect((await client.callTool({ name: 'store_result', arguments: { value: { report: 'Verified report' } } })).isError).not.toBe(true);
      const receipt = await client.callTool({ name: 'report_background_task', arguments: { format: 'result', payload: { text: 'Verified report' }, dedupeKey: 'first-result' } });
      expect(receipt.content).toEqual([expect.objectContaining({ text: expect.stringContaining('accepted') })]);
    }), 'codex', assignedTools);
    if (assignedTools) enableAssignedTools(agent.id);
    vi.unstubAllGlobals();
    const conversation = await executions.createConversation(request, 'personal');
    const execution = await executions.create(request, 'personal', agent.id, { message: 'Investigate' }, (tx, id) => {
      tx.update(agentExecutions).set({ conversationId: conversation.id }).where(eq(agentExecutions.id, id)).run();
      tx.insert(auditLogs).values({ id: 'delivery-binding', workspaceId: 'workspace_personal', resource: id, action: 'chat_agent.dispatched', metadata: { conversationId: conversation.id } }).run();
    });
    const result = await settled(execution.id);
    expect(result).toMatchObject({ status: 'completed', error: null, errorCode: null });
    expect((await executions.get(request, 'personal', agent.id, execution.id)).messages.at(-1)?.content).toBe('Verified report');
    // The task's report stays on the task; Chat only receives the compact state notice.
    const chatMessages = db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, conversation.id)).get()!.displayMessages;
    expect(chatMessages.filter((message) => message.role === 'user')).toEqual([]);
    expect(chatMessages.some((message) => message.agentMessage)).toBe(false);
    if (assignedTools) {
      expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'agent.invocation')).get()!.metadata).toMatchObject({ status: 'completed', output: 'Verified report', error: null });
    } else expect(db.select().from(agentRuntimeRuns).all()).toEqual([expect.objectContaining({ status: 'completed', error: null })]);
    // A subsequent turn explicitly reports the same conclusion with its own receipt.
    await executions.continue(request, 'personal', agent.id, execution.id, { message: 'Another investigation' });
    const next = await settled(execution.id);
    expect(next.status).toBe('completed');
    expect(next.displayMessages.filter((message) => message.agentMessage?.format === 'result')).toHaveLength(2);
  });

  it('routes a native Codex question through Chat and accepts only its bound answer', async () => {
    const received = vi.fn();
    const { agent, adapter, workspaces } = await setup((turn) => codexTurn(turn, async (client) => {
      await client.callTool({ name: 'report_background_task', arguments: { format: 'result', payload: { text: '已按方案实施' } } });
    }, '', received), 'codex', true);
    enableAssignedTools(agent.id);
    vi.unstubAllGlobals();
    const conversation = await executions.createConversation(request, 'personal');
    db.update(agentExecutions).set({ status: 'running' }).where(eq(agentExecutions.id, conversation.id)).run();
    const execution = await executions.create(request, 'personal', agent.id, { message: 'Investigate' }, (tx, id) => {
      tx.update(agentExecutions).set({ conversationId: conversation.id }).where(eq(agentExecutions.id, id)).run();
      tx.insert(auditLogs).values({ id: 'delivery-binding', workspaceId: 'workspace_personal', resource: id, action: 'chat_agent.dispatched', metadata: { conversationId: conversation.id } }).run();
    });
    const chat = () => executions.get(request, 'personal', conversation.agentId, conversation.id);
    const task = () => executions.get(request, 'personal', agent.id, execution.id);
    await vi.waitFor(async () => expect((await task()).pendingQuestion).toMatchObject({ question: '按方案实施？', options: ['确认', '调整'], chatMessageExecutionId: execution.id }));
    const questionId = (await task()).pendingQuestion!.id;
    expect((await chat()).pendingQuestion).toBeNull();
    const dispatch = new ChatDispatchService(db, workspaces, executions);
    const foregroundReference = { kind: 'conversation' as const, executionId: conversation.id, afterMessageId: null, afterSequence: 0 };
    db.insert(chatSubmissions).values({ id: 'foreground', executionId: conversation.id, workspaceId: 'workspace_personal',
      target: { kind: 'conversation' }, reference: foregroundReference, message: 'An independent Chat turn' }).run();
    expect(await chat()).toMatchObject({ status: 'running', conversationStatus: 'waiting_for_input' });
    expect(received).not.toHaveBeenCalled();
    await dispatch.receive(request, conversation.id, { id: 'bound', kind: 'answer', text: '确认', questionId });
    expect((await chat()).status).toBe('running');
    expect(db.select().from(chatSubmissions).where(eq(chatSubmissions.id, 'foreground')).get()).toMatchObject({ reference: foregroundReference, settled: false });
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith({ answers: { confirm: { answers: ['确认'] } } }));
    expect((await settled(execution.id))).toMatchObject({ status: 'completed', pendingQuestion: null });
    expect((await chat()).pendingQuestion).toBeNull();
    expect((await chat()).messages).toEqual([]);
    expect((await task()).messages.filter((message) => message.agentMessage?.format === 'result').map((message) => message.content)).toEqual(['已按方案实施']);
    await expect(dispatch.receive(request, conversation.id, { id: 'stale', kind: 'answer', text: '确认', questionId })).rejects.toThrow('no longer pending');
    expect(adapter.execute).toHaveBeenCalledOnce();
  });

  it.each([false, true])('clears a delivery question if its engine exits before the answer (assigned tools=%s)', async (assignedTools) => {
    let releaseEngine!: () => void;
    const engineExit = new Promise<void>((resolve) => { releaseEngine = resolve; });
    const client = new Client({ name: 'unfinished-question-test', version: '1' });
    const { agent } = await setup(async (turn) => {
      const bridge = turn.mcpServers.find((server) => server.allowedTools.includes('report_background_task'))!;
      await client.connect(new StreamableHTTPClientTransport(new URL(bridge.endpoint), { requestInit: { headers: { Authorization: `Bearer ${bridge.authToken}` } } }));
      void client.callTool({ name: 'report_background_task', arguments: { format: 'question', payload: { question: '是否继续？' } } }).catch(() => undefined);
      await engineExit;
      return 'Engine stopped';
    }, 'codex', assignedTools);
    if (assignedTools) enableAssignedTools(agent.id);
    vi.unstubAllGlobals();
    const conversation = await executions.createConversation(request, 'personal');
    const execution = await executions.create(request, 'personal', agent.id, { message: 'Investigate' }, (tx, id) => {
      tx.update(agentExecutions).set({ conversationId: conversation.id }).where(eq(agentExecutions.id, id)).run();
      tx.insert(auditLogs).values({ id: 'delivery-binding', workspaceId: 'workspace_personal', resource: id, action: 'chat_agent.dispatched', metadata: { conversationId: conversation.id } }).run();
    });
    const chat = () => executions.get(request, 'personal', conversation.agentId, conversation.id);
    try {
      await vi.waitFor(async () => expect((await executions.get(request, 'personal', agent.id, execution.id)).pendingQuestion?.question).toBe('是否继续？'));
      expect((await chat()).pendingQuestion).toBeNull();
      releaseEngine();
      expect(await settled(execution.id)).toMatchObject({ status: 'failed', pendingQuestion: null });
      expect((await chat()).pendingQuestion).toBeNull();
    } finally {
      releaseEngine();
      await client.close();
    }
  });

  it.each(['note', 'store_result', 'rejected-result', 'contract-result', 'answer'] as const)('handles %s followed by an empty closing message', async (scenario) => {
    const { agent } = await setup((turn) => codexTurn(turn, async (client) => {
      if (scenario === 'contract-result') await client.callTool({ name: 'report_background_task', arguments: { format: 'result', payload: { text: 'Delivered without required JSON' } } });
      if (scenario === 'note') await client.callTool({ name: 'report_background_task', arguments: { format: 'note', payload: { text: 'Still working' } } });
      if (scenario === 'store_result') await client.callTool({ name: 'store_result', arguments: { value: { report: 'Saved only' } } });
      if (scenario === 'rejected-result') {
        const receipt = await client.callTool({ name: 'report_background_task', arguments: { format: 'result', payload: { text: '   ' } } });
        expect(receipt.content).toEqual([expect.objectContaining({ text: expect.stringContaining('rejected') })]);
      }
    }, scenario === 'answer' ? 'Verified answer' : ''), 'codex', true);
    enableAssignedTools(agent.id);
    if (scenario === 'contract-result') db.update(agentDefinitions).set({ collaboration: { subAgentIds: ['unused-child'], capabilities: [], publicModels: [], outputFormat: 'json', outputContract: ['report'] } }).where(eq(agentDefinitions.id, agent.id)).run();
    vi.unstubAllGlobals();
    const conversation = await executions.createConversation(request, 'personal');
    const execution = await executions.create(request, 'personal', agent.id, { message: 'Investigate' }, (tx, id) => {
      if (scenario !== 'rejected-result') {
        tx.update(agentExecutions).set({ conversationId: conversation.id }).where(eq(agentExecutions.id, id)).run();
        tx.insert(auditLogs).values({ id: 'delivery-binding', workspaceId: 'workspace_personal', resource: id, action: 'chat_agent.dispatched', metadata: { conversationId: conversation.id } }).run();
      }
    });
    expect((await settled(execution.id)).status).toBe(scenario === 'answer' ? 'completed' : 'failed');
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'agent.invocation')).get()!.metadata).toMatchObject(scenario === 'answer'
      ? { status: 'completed', output: 'Verified answer' }
      : { status: 'failed', error: 'Codex App Server returned an empty task result.' });
  });
});
