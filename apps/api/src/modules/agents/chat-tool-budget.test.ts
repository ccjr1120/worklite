import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentExecutionColumns, executionUpdates, CHAT_DELEGATION_RULE, CHAT_RULES, agentCapabilityResults, agentExecutionEvents, commandExecutions, agentExecutions, agentToolCalls, agents, auditLogs, chatConversationSessions, chatSubmissions, chatTaskProgress, externalChats, skills as skillRows, skillFiles, platformSkillPackages, platformSkillPackageFiles, createDb, initializeDatabase, workspaces as workspaceRows, type Database } from '@worklite/db';
import { AgentExecutionsService } from './agent-executions.service';
import { ChatInvestigationService } from './chat-investigation.service';
import type { GatewayToolDefinition } from '@worklite/model-gateway';
import { LOCAL_CLAUDE_PROXY_TOOLS, type LocalClaudeProxyModels } from '@worklite/contracts';
import { localSkillId } from '../skills/local-skill-source';
import { LocalClaudeProxyService } from '../model-providers/local-claude-proxy.service';
import type { HostNotificationsService } from '../notifications/host-notifications.service';
import * as webSearch from '../web-search/tavily-search';

const gateway = vi.hoisted(() => ({ generateAgentStep: vi.fn(), runWorkflowAgent: vi.fn() }));
vi.mock('@worklite/model-gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@worklite/model-gateway')>()),
  createModelGateway: () => ({ generateAgentStep: gateway.generateAgentStep, runWorkflowAgent: gateway.runWorkflowAgent }),
}));

const WORKSPACE_ID = 'workspace_personal';
const CHAT_AGENT_ID = 'agt_system_helper_chat';
const CORE_CHAT_TOOLS = ['load_tool'];
const dbs: Database[] = [];
const tempDirectories: string[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.$client.close();
  for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
  gateway.generateAgentStep.mockReset();
  gateway.runWorkflowAgent.mockReset();
});

async function setup(priorToolCalls: number, path = ':memory:', localClaudeProxy?: LocalClaudeProxyService) {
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
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName: 'inspect_agents', input: {} }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName: 'inspect_agents', output: { type: 'text', value: 'ok' } }] },
      ]),
    ] as never,
  }).run();
  for (const toolCallId of calls) {
    db.insert(agentToolCalls).values({
      id: `acall_${toolCallId}`, executionId: 'aex_budget', workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID, toolCallId,
      toolName: 'builtin', mcpToolName: 'inspect_agents', workingDirectory: '/tmp', status: 'completed', resultAppended: true,
    }).run();
  }
  const workspaces = { getWorkspace: async () => ({ id: WORKSPACE_ID, slug: 'personal' }) };
  const resources = { providerRuntime: async () => ({ provider: { id: 'provider', adapter: 'openai', apiKey: 'key' }, model: 'model', protocol: 'openai/responses' }) };
  const attachments = { describe: () => undefined, load: () => undefined };
  const hostNotifications = { notify: () => {} } as unknown as HostNotificationsService;
  const mcpRuntime = { discover: async () => [] };
  const unused = {} as never;
  const logs = vi.fn();
  const stats = vi.fn();
  const usage = vi.fn();
  const investigation = new ChatInvestigationService(db, { requestLogs: logs, stats } as never, { list: () => [] } as never, { usage } as never);
  const restartService = () => new AgentExecutionsService(db, workspaces as never, resources as never, unused, mcpRuntime as never, unused, unused, unused, attachments as never, hostNotifications, unused, undefined, undefined, investigation, localClaudeProxy);
  return { db, service: restartService(), restartService, investigation, logs, stats, usage };
}

async function advance(service: AgentExecutionsService, request: unknown = {}) {
  return (service as unknown as { advance(request: unknown, slug: string, id: string): Promise<{ status: string; error: string | null }> })
    .advance(request, 'personal', 'aex_budget');
}

function skillChoices(request: { builtinTools: readonly GatewayToolDefinition[] }, name: string, key = 'name') {
  const properties = request.builtinTools.find((tool) => tool.name === name)?.inputSchema.properties as Record<string, { description?: string }> | undefined;
  return properties?.[key]?.description;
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

  it.each(['wechat', 'web'] as const)('gives Chat the same channel catalog regardless of %s delivery', async (channel) => {
    const { db, service } = await setup(0);
    if (channel !== 'web') db.insert(externalChats).values({ id: `${channel}:user`, workspaceId: WORKSPACE_ID, channel, externalId: 'user', userId: 'user', executionId: 'aex_budget' }).run();
    gateway.generateAgentStep.mockResolvedValueOnce({ text: 'Done.', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 });
    await advance(service);
    const { systemPrompt } = gateway.generateAgentStep.mock.calls[0]![0];
    expect(systemPrompt).toContain('The supported WorkLite Chat channels are Web, 微信, CLI.');
    expect(systemPrompt).not.toContain('Current conversation delivery channel:');
  });

  it('supplies Skill metadata, shared entry points and the bound delivery port before any action', async () => {
    const { service } = await setup(0);
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 });

    await advance(service);

    const request = gateway.generateAgentStep.mock.calls[0]![0] as { systemPrompt: string; builtinTools: GatewayToolDefinition[] };
    expect(request.systemPrompt).not.toContain(CHAT_DELEGATION_RULE);
    expect(request.systemPrompt).toContain('You are Chat.');
    expect(request.systemPrompt).toContain('A clear request to configure an existing Agent authorizes the requested change. Proceed without another confirmation');
    expect(request.systemPrompt).toContain('Keep Agent-owned preferences and memories scoped to the named Agent. Enabling long-term memory for an Agent requires persistent read and write tools scoped to that Agent.');
    expect(request.systemPrompt).toContain('Enable memory even if the user wants to provide entries later.');
    expect(request.systemPrompt).toContain('Ask for a storage category only when setting up a new saved background task');
    expect(request.systemPrompt).toContain('Proceed directly with one-time Agent dispatches (including mode=new), edits to existing Agent packages such as installing private Skills, and updates or continuations of existing tasks.');
    expect(request.systemPrompt).toContain('For a new saved background task, first ask the user to choose its storage category unless they already named it for this task.');
    expect(request.systemPrompt).toContain('Current category directories for new saved background tasks:');
    expect(request.systemPrompt).toContain('ask only for its purpose');
    expect(request.systemPrompt).toContain("wait for the user's answer before dispatching");
    expect(request.systemPrompt).toContain('without a recurring Agent schedule');
    expect(request.systemPrompt).toContain('leave scheduling to WorkLite');
    expect(request.systemPrompt).toContain('ready but unscheduled');
    expect(request.systemPrompt).toContain('a silently updated status.json');
    expect(request.systemPrompt).not.toContain('search_memories');
    expect(request.systemPrompt).not.toContain('run_bg_task');
    expect(skillChoices(request, 'load_tool')).toContain('run_bg_task: Delegate the original request');
    expect(request.systemPrompt).not.toContain('inputSchema');
    expect(request.builtinTools.map((tool) => tool.name)).toEqual(CORE_CHAT_TOOLS);
    expect(CHAT_RULES.agents.content).toContain(CHAT_DELEGATION_RULE);
    expect(CHAT_RULES.agents.content).toContain('collaboration.privateTools field lists installed private tools');
    expect(CHAT_RULES.agents.content).toContain('delegate the entire authorized change in one run_bg_task with onCompletion=follow_up');
    expect(CHAT_RULES.memory.content).toContain('Route requests about a specific Agent’s memory or preferences to that Agent’s configuration or private memory.');
    expect(CHAT_RULES.agents.content).toContain('cancellation does not delete the instance');
    expect(CHAT_RULES.agents.content).toContain('the same execution reads the current Agent model and Provider settings');
  });

  it('reads task progress directly without a second model or loading saved execution output', async () => {
    const { db, service } = await setup(0);
    db.insert(chatConversationSessions).values({ id: 'aex_budget', workspaceId: WORKSPACE_ID }).onConflictDoNothing().run();
    db.insert(agents).values({ id: 'worker_agent', workspaceId: WORKSPACE_ID, name: 'Worker', kind: 'custom', responsibility: 'Verify changes', model: 'model' }).run();
    db.insert(agentExecutions).values({ id: 'aex_worker', workspaceId: WORKSPACE_ID, agentId: 'worker_agent', conversationId: 'aex_budget', status: 'completed', error: 'raw-execution-canary' }).run();
    db.insert(auditLogs).values({ id: 'worker_binding', workspaceId: WORKSPACE_ID, action: 'chat_agent.dispatched', resource: 'aex_worker', metadata: { conversationId: 'aex_budget' } }).run();
    db.insert(chatTaskProgress).values({ workspaceId: WORKSPACE_ID, executionId: 'aex_worker',
      items: [{ id: 'checks', kind: 'task', title: 'Checks', status: 'completed', progress: 'Tests passed' }] }).run();
    const call = { toolCallId: 'progress', toolName: 'read_background_progress', input: { taskId: 'aex_worker' } };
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
    const { db, service, logs, stats, usage } = await setup(0);
    const input = { question: 'Why did the latest Gateway call fail?' };
    const call = { toolCallId: 'investigation', toolName: 'investigate_chat', input };
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', ...call }] }],
      toolCalls: [call], finishReason: 'tool-calls', contextDropped: 0 }).mockResolvedValueOnce({ text: 'Gateway returned HTTP 503.', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 });
    logs.mockResolvedValue({ items: [{ id: 'raw-log-id', provider: 'provider', status: 503, request: { private: 'raw-prompt-canary' } }], retentionHours: 12,
      from: '2026-11-25T00:00:00.000Z', to: '2026-11-26T00:00:00.000Z', retainedFrom: '2026-11-25T12:00:00.000Z' });
    const totals = { requests: 3, usageRequests: 3, totalTokens: 900 };
    stats.mockResolvedValue({ summary: totals, breakdown: [], attribution: { groupBy: 'surface', groups: [{ key: 'chat', ...totals }] } });
    usage.mockResolvedValue({ run: { id: 'aex_child' }, invocations: Array.from({ length: 20 }, (_, index) => ({ id: `air_${index}` })), gatewayUsage: null });
    db.insert(agents).values({ id: 'agent', workspaceId: WORKSPACE_ID, name: 'Agent', systemPrompt: '', responsibility: 'Test', model: '' }).run();
    db.insert(agentExecutions).values({ id: 'aex_child', workspaceId: WORKSPACE_ID, agentId: 'agent', status: 'failed' } as never).run();
    db.insert(auditLogs).values({ id: 'failure_call', workspaceId: WORKSPACE_ID, action: 'platform.tool_failure', resource: 'call',
      metadata: { executionId: 'aex_budget', scriptPath: 'scripts/update-agent.mjs', failure: { stage: 'api', code: 'API_409', effect: 'not_applied', retry: 'correct_request', evidence: { body: 'raw-failure-canary' } } } }).run();
    gateway.runWorkflowAgent.mockImplementationOnce(async (request) => {
      expect(request.correlation).toEqual({ surface: 'chat_investigation', conversationId: 'aex_budget' });
      expect(request.initialUserContent).toContain(input.question);
      expect(request.initialUserContent).not.toContain('conditional tasks');
      expect(request.initialMessages).toBeUndefined();
      expect(request.builtinTools.map((tool: { name: string }) => tool.name)).toEqual(['find_agents', 'workspace_inventory', 'find_conversation', 'read_execution_evidence', 'read_run_usage', 'read_tool_failures', 'search_gateway_logs', 'gateway_stats']);
      expect(request.skillScripts).toEqual([]);
      expect(request.mcpTools).toEqual([]);
      const evidence = await request.executeTool({ toolName: 'search_gateway_logs', input: { from: '2026-11-25T00:00:00Z', to: '2026-11-26T00:00:00Z' } });
      expect(evidence.value).toContain('raw-log-id');
      expect(evidence.value).not.toContain('raw-prompt-canary');
      expect(await request.executeTool({ toolName: 'run_bg_task', input: {} })).toMatchObject({ type: 'error-text' });
      const totals = await request.executeTool({ toolName: 'gateway_stats', input: { from: '2026-11-25T00:00:00Z', to: '2026-11-26T00:00:00Z', groupBy: 'surface' } });
      expect(totals.value).toContain('900');
      await request.executeTool({ toolName: 'gateway_stats', input: { from: '2026-11-25T00:00:00Z', to: '2026-11-26T00:00:00Z', scope: 'workspace' } });
      const runUsage = JSON.parse((await request.executeTool({ toolName: 'read_run_usage', input: { id: 'aex_child' } })).value);
      expect(runUsage).toMatchObject({ invocationsTotal: 20 });
      expect(runUsage.invocations).toHaveLength(12);
      const failures = await request.executeTool({ toolName: 'read_tool_failures', input: {} });
      expect(JSON.parse(failures.value)).toEqual([expect.objectContaining({ toolCallId: 'call', code: 'API_409', effect: 'not_applied', retry: 'correct_request' })]);
      expect(failures.value).not.toContain('raw-failure-canary');
      return { text: 'Gateway returned HTTP 503.' };
    });

    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()?.status).toBe('completed'));
    expect(logs).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'aex_budget' }), expect.objectContaining({ startGateway: false }));
    expect(stats).toHaveBeenNthCalledWith(1, expect.objectContaining({ conversationId: 'aex_budget', groupBy: 'surface' }), expect.objectContaining({ startGateway: false }));
    expect(stats.mock.calls[1]![0]).not.toHaveProperty('conversationId');
    expect(usage).toHaveBeenCalledWith(WORKSPACE_ID, 'aex_child');
    expect(gateway.runWorkflowAgent).toHaveBeenCalledOnce();
    const parent = JSON.stringify(gateway.generateAgentStep.mock.calls[1]![0].messages);
    expect(parent).toContain('Gateway returned HTTP 503.');
    expect(parent).not.toMatch(/search_gateway_logs|raw-log-id|raw-prompt-canary/);
    expect(db.select().from(agentToolCalls).all().map((tool) => tool.mcpToolName)).toEqual(['investigate_chat']);
  });

  it('traces dispatched directory values and child failures from the current Chat', async () => {
    const { db, investigation } = await setup(0);
    db.insert(chatConversationSessions).values({ id: 'aex_budget', workspaceId: WORKSPACE_ID }).run();
    db.insert(agents).values({ id: 'agent', workspaceId: WORKSPACE_ID, name: 'coder', systemPrompt: '', responsibility: 'Test', model: '' }).run();
    db.insert(agentExecutions).values({
      id: 'aex_child', workspaceId: WORKSPACE_ID, agentId: 'agent', conversationId: 'aex_budget', projectDirectory: '/repo', status: 'completed',
    }).run();
    db.insert(agentToolCalls).values({
      id: 'acall_dispatch', executionId: 'aex_budget', workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID, toolCallId: 'dispatch',
      toolName: 'builtin', mcpToolName: 'run_bg_task', workingDirectory: '/api', status: 'completed',
      input: { agentId: 'agent', mode: 'new', projectDirectory: '/repo', task: 'private-task-canary' }, dispatchReceipt: { agentId: 'agent', agentName: 'coder', executionId: 'aex_child', runId: 'air_child', backgroundTaskId: 'aex_child', background: true, status: 'running' },
    }).run();
    db.insert(auditLogs).values([
      { id: 'air_failed', workspaceId: WORKSPACE_ID, action: 'agent.invocation', resource: 'aex_child',
        metadata: { agentName: 'implementer', parentRunId: 'air_lead', status: 'failed', error: 'An existing projectDirectory is required', task: 'private-child-canary' } },
      { id: 'air_completed', workspaceId: WORKSPACE_ID, action: 'agent.invocation', resource: 'aex_child',
        metadata: { agentName: 'implementer', parentRunId: 'air_lead', status: 'completed', requestedProjectDirectory: '/tmp/worktree', projectDirectory: '/private/tmp/worktree' } },
    ]).run();
    gateway.runWorkflowAgent.mockImplementationOnce(async (request) => {
      const read = async (id?: string) => {
        const evidence = await request.executeTool({ toolName: 'read_execution_evidence', input: id ? { id } : {} });
        expect(evidence.type).toBe('text');
        expect(evidence.value).not.toMatch(/private-task-canary|private-child-canary/);
        return JSON.parse(evidence.value);
      };
      expect(await read()).toMatchObject({ dispatches: [{ id: 'acall_dispatch', agentName: 'coder', executionId: 'aex_child', requestedProjectDirectory: '/repo' }] });
      expect(await read('aex_child')).toMatchObject({ execution: { projectDirectory: '/repo' }, invocations: expect.arrayContaining([expect.objectContaining({ id: 'air_failed', agentName: 'implementer' })]) });
      expect((await read('air_failed')).invocations).toMatchObject([{ status: 'failed', error: 'An existing projectDirectory is required', projectDirectory: null }]);
      expect((await read('air_completed')).invocations).toMatchObject([{ status: 'completed', requestedProjectDirectory: '/tmp/worktree', projectDirectory: '/private/tmp/worktree' }]);
      return { text: 'The requested path was /tmp/worktree.' };
    });
    const answer = await investigation.investigate({ workspaceId: WORKSPACE_ID, conversationId: 'aex_budget' },
      'Which directory did coder pass to implementer?', {} as never, new AbortController().signal);
    expect(answer).toMatchObject({ status: 'completed', summary: 'The requested path was /tmp/worktree.' });
  });

  it('finds the preceding Chat session and reads its usage and log coverage with full IDs', async () => {
    const { db, investigation, logs, stats, usage } = await setup(0);
    const previousId = 'aex_62fe8a2e-f4a8-455f-83e7-b872efa17944';
    const agentId = 'aex_22c6c035-42e1-4151-bc42-b73f7fbf0fd7';
    const sharedPrefixId = 'aex_22c6c035-55ff-455f-83e7-b872efa17944';
    const otherConversationId = 'aex_43fc3512-a13f-45bf-98e2-71e27d71c331';
    const foreignId = 'aex_62fe8a2e-55ff-455f-83e7-b872efa17944';
    const invocationId = 'air_84bc235a-28a6-4b68-be52-af2911745e64';
    const now = new Date('2026-11-27T03:13:16Z');
    const previous = new Date('2026-11-27T02:46:17Z');
    const older = new Date('2026-11-27T02:00:00Z');
    const updated = new Date('2026-11-27T03:25:03Z');
    db.insert(chatConversationSessions).values([
      { id: otherConversationId, workspaceId: WORKSPACE_ID, instanceId: 'cli', createdAt: older },
      { id: previousId, workspaceId: WORKSPACE_ID, instanceId: 'cli', createdAt: previous },
      { id: 'aex_budget', workspaceId: WORKSPACE_ID, instanceId: 'cli', createdAt: now },
      { id: 'aex_web', workspaceId: WORKSPACE_ID, instanceId: 'web', createdAt: new Date(now.getTime() - 1000) },
      { id: 'aex_later', workspaceId: WORKSPACE_ID, instanceId: 'cli', createdAt: now },
    ]).run();
    db.insert(agents).values({ id: 'investigation-agent', workspaceId: WORKSPACE_ID, name: 'Agent', systemPrompt: '', responsibility: 'Test', model: '' }).run();
    db.insert(agentExecutions).values([
      { id: otherConversationId, workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID, updatedAt: new Date(updated.getTime() + 1000) },
      { id: previousId, workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID, createdAt: previous, updatedAt: updated, usage: { requests: 29, inputTokens: 360000 } },
      { id: 'aex_web', workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID },
      { id: 'aex_later', workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID },
      { id: agentId, workspaceId: WORKSPACE_ID, agentId: 'investigation-agent', conversationId: previousId },
      { id: sharedPrefixId, workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID },
    ]).run();
    db.insert(workspaceRows).values({ id: 'workspace_other', slug: 'other', name: 'Other' }).run();
    db.insert(agentExecutions).values({ id: foreignId, workspaceId: 'workspace_other', agentId: CHAT_AGENT_ID }).run();
    db.insert(auditLogs).values({ id: invocationId, workspaceId: WORKSPACE_ID, action: 'agent.invocation', resource: agentId, metadata: {} }).run();
    const range = { from: '2026-11-27T00:00:00.000Z', to: '2026-11-27T03:13:00.000Z' };
    const chat = { requests: 29, usageRequests: 29, totalTokens: 373944 };
    const agent = { requests: 43, usageRequests: 43, totalTokens: 2259323 };
    const lastRequestAt = '2026-11-27T03:05:12.000Z';
    const retainedFrom = '2026-11-27T00:30:00.000Z';
    const chatGroup = { key: 'chat', conversationId: previousId, lastRequestAt, ...chat };
    stats.mockImplementation(async ({ groupBy, conversationId }) => ({
      ...range,
      breakdown: [],
      summary: conversationId ? chat : { requests: 72, usageRequests: 72, totalTokens: 2633267 },
      attribution: {
        groupBy,
        groups: groupBy === 'agent_run'
          ? [{ key: 'agent', agentExecutionId: agentId, agentRunId: invocationId, ...agent }]
          : conversationId ? [chatGroup] : [
            { key: 'older', conversationId: otherConversationId, lastRequestAt: '2026-11-27T02:43:02.000Z', requests: 42, usageRequests: 42, totalTokens: 2259322 },
            chatGroup,
            { key: 'foreign', conversationId: foreignId, lastRequestAt: '2026-11-27T02:02:03.000Z', requests: 1, usageRequests: 1, totalTokens: 1 },
          ],
      },
    }));
    logs.mockImplementation(async ({ from, to }) => ({ from, to, items: [], nextCursor: null, retentionHours: 12, retainedFrom }));
    usage.mockResolvedValue({ run: { id: invocationId }, invocations: [], gatewayUsage: null });

    gateway.runWorkflowAgent.mockImplementationOnce(async (request) => {
      expect(request.maxToolCalls).toBeGreaterThanOrEqual(8);
      expect(request.maxToolRounds).toBeGreaterThanOrEqual(5);
      const read = async (toolName: string, input: Record<string, string>) => {
        const result = await request.executeTool({ toolName, input });
        expect(result.type, result.value).toBe('text');
        return JSON.parse(result.value);
      };
      expect(await read('find_conversation', {})).toEqual({ id: previousId, createdAt: previous.toISOString(), updatedAt: updated.toISOString() });
      expect((await read('find_conversation', { id: '62fe8a' })).id).toBe(previousId);
      expect(await read('read_run_usage', { id: 'aex_62fe8a2e' })).toMatchObject({
        conversationId: previousId, savedChatRuntimeUsage: { requests: 29 }, gatewayUsage: { status: 'available', summary: chat },
        linkedAgentExecutions: [{ id: agentId }],
      });
      expect(await read('gateway_stats', { ...range, id: previousId, groupBy: 'conversation' })).toMatchObject({
        scope: 'conversation', filters: { conversationId: previousId }, summary: chat, ungrouped: { requests: 0 },
        groupingCoverage: expect.stringContaining('only requests with conversationId'),
        groups: [{ conversationId: previousId, lastRequestAt, ...chat }],
      });
      expect(await read('gateway_stats', { ...range, scope: 'workspace', groupBy: 'agent_run' })).toMatchObject({
        scope: 'workspace', filters: {}, summary: { requests: 72 },
        groupingCoverage: expect.stringContaining('only requests with agentExecutionId or agentRunId'),
        ungrouped: chat, groups: [{ agentExecutionId: agentId, agentRunId: invocationId, ...agent }],
      });
      expect(await read('search_gateway_logs', { ...range, id: '62fe8a2e' })).toMatchObject({
        filters: { conversationId: previousId }, retentionCoverage: 'partial', items: [],
      });
      const expired = await request.executeTool({ toolName: 'search_gateway_logs', input: { ...range, to: '2026-11-27T00:15:00.000Z', id: 'air_84bc235a' } });
      expect(expired.type).toBe('error-text');
      expect(JSON.parse(expired.value)).toMatchObject({
        code: 'GATEWAY_REQUEST_LOGS_EXPIRED', retainedFrom, filters: { agentExecutionId: agentId, agentRunId: invocationId },
        message: expect.stringMatching(/logs have expired.*retained summaries.*gateway_stats/),
      });
      expect(await read('read_run_usage', { id: 'air_84bc235a' })).toMatchObject({ run: { id: invocationId } });
      return { text: 'Previous conversation had 29 Gateway requests.' };
    }).mockImplementationOnce(async (request) => {
      const ambiguousInput = { id: 'aex_22c6c035' };
      const expectedCandidates = [{ id: agentId, kind: 'agent_execution' }, { id: sharedPrefixId, kind: 'conversation' }];
      for (const [toolName, input] of [['read_run_usage', ambiguousInput], ['search_gateway_logs', { ...range, ...ambiguousInput }]] as const) {
        const ambiguous = await request.executeTool({ toolName, input });
        expect(ambiguous.type).toBe('error-text');
        expect(JSON.parse(ambiguous.value)).toMatchObject({
          code: 'AMBIGUOUS_ID_PREFIX', prefix: ambiguousInput.id, candidates: expectedCandidates, moreCandidates: false,
        });
      }
      const foreign = await request.executeTool({ toolName: 'read_run_usage', input: { id: foreignId } });
      expect(foreign).toEqual({ type: 'error-text', value: expect.stringContaining('not found') });
      const logsInWindow = await request.executeTool({ toolName: 'search_gateway_logs', input: { ...range, from: retainedFrom } });
      expect(logsInWindow.type).toBe('text');
      expect(JSON.parse(logsInWindow.value)).toMatchObject({ retentionCoverage: 'full', items: [] });
      const workspace = await request.executeTool({ toolName: 'gateway_stats', input: { ...range, scope: 'workspace', groupBy: 'conversation' } });
      expect(workspace.type).toBe('text');
      expect(JSON.parse(workspace.value).groups.slice(0, 2).map((group: { conversationId: string }) => group.conversationId))
        .toEqual([previousId, otherConversationId]);
      return { text: 'The given IDs need clarification.' };
    });
    const investigate = (question: string) => investigation.investigate({ workspaceId: WORKSPACE_ID, conversationId: 'aex_budget' }, question,
      { provider: { adapter: 'openai', apiKey: 'test' }, model: 'model' } as never, new AbortController().signal);
    await expect(investigate('How much did the previous conversation use?')).resolves.toMatchObject({
      status: 'completed', summary: 'Previous conversation had 29 Gateway requests.',
      conversations: [{ id: previousId, createdAt: previous, updatedAt: updated, lastRequestAt }],
      issues: [{ code: 'GATEWAY_REQUEST_LOGS_EXPIRED', retainedFrom }],
    });
    await expect(investigate('Check both supplied execution IDs.')).resolves.toMatchObject({
      status: 'completed',
      conversations: [{ id: previousId, lastRequestAt }, { id: otherConversationId, lastRequestAt: '2026-11-27T02:43:02.000Z' }],
      issues: [{ code: 'AMBIGUOUS_ID_PREFIX', candidates: [{ id: agentId }, { id: sharedPrefixId }] }],
    });
    expect(usage).toHaveBeenCalledExactlyOnceWith(WORKSPACE_ID, invocationId);
  });

  it.each([11, 12, 30])('keeps accepting tools after %i prior calls', async (count) => {
    const { db, service } = await setup(count);
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [{ role: 'assistant', content: [1, 2].map((index) => ({ type: 'tool-call', toolCallId: `next_${index}`, toolName: 'read_background_progress', input: {} })) }], toolCalls: [
      { toolCallId: 'next_1', toolName: 'read_background_progress', input: {} },
      { toolCallId: 'next_2', toolName: 'read_background_progress', input: {} },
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
    const toolCalls = [1, 2, 3].map((index) => ({ toolCallId: `parallel_${index}`, toolName: 'read_background_progress', input: {} }));
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [{ role: 'assistant', content: toolCalls.map((call) => ({ type: 'tool-call', ...call })) }], toolCalls, finishReason: 'tool-calls', contextDropped: 0 })
      .mockResolvedValueOnce({ text: 'Done.', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 });
    await advance(service);
    await vi.waitFor(() => expect([...pending.keys()]).toEqual(['parallel_1', 'parallel_2', 'parallel_3']));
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
    const toolCalls = [{ toolCallId: 'inspect', toolName: 'read_background_progress', input: {} }];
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

  it('keeps CLI follow-up input queued until the current turn has replied', async () => {
    const mode = 'follow_up' as const;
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

  it('shortens an oversized past turn in the actual request and preserves its stored history', async () => {
    const { db, service } = await setup(0);
    const original = history(30000);
    db.update(agentExecutions).set(executionUpdates('aex_budget', { modelMessages: original as never })).run();
    gateway.generateAgentStep.mockResolvedValue(done);
    await advance(service);
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()).toMatchObject({ status: 'completed', modelMessages: original });
    expect(gateway.generateAgentStep).toHaveBeenCalledOnce();
    expect(gateway.generateAgentStep.mock.calls[0][0].messages).toEqual([
      original[0], { role: 'assistant', content: [{ type: 'text', text: 'Evidence '.repeat(30000).slice(0, 1999) + '…' }] }, original[2],
    ]);
    expect(gateway.generateAgentStep.mock.calls[0][0].onContextCheckpoint).toBeUndefined();
    expect(db.select().from(agentCapabilityResults).all()).toEqual([]);
  });

  it('keeps the prompt cache for an hour only while a background task of the conversation runs', async () => {
    const { db, service } = await setup(0);
    gateway.generateAgentStep.mockResolvedValue(done);
    await advance(service);
    expect(gateway.generateAgentStep.mock.calls[0][0].promptCacheTtl).toBeUndefined();
    db.insert(chatConversationSessions).values({ id: 'aex_budget', workspaceId: WORKSPACE_ID }).onConflictDoNothing().run();
    db.insert(agentExecutions).values({ id: 'background', workspaceId: WORKSPACE_ID, agentId: CHAT_AGENT_ID, conversationId: 'aex_budget', status: 'running' }).run();
    db.update(agentExecutions).set({ status: 'running' }).where(eq(agentExecutions.id, 'aex_budget')).run();
    await advance(service);
    expect(gateway.generateAgentStep.mock.calls[1][0].promptCacheTtl).toBe('1h');
  });

  it('retains history and reports context overflow without a compression retry', async () => {
    const { db, service } = await setup(0);
    const original = history(10000);
    db.update(agentExecutions).set(executionUpdates('aex_budget', { modelMessages: original as never })).run();
    gateway.generateAgentStep.mockRejectedValueOnce(new Error('context_length_exceeded'));
    await advance(service);
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()).toMatchObject({ status: 'failed', modelMessages: original });
    expect(gateway.generateAgentStep).toHaveBeenCalledOnce();
    expect(db.select().from(agentCapabilityResults).all()).toEqual([]);
  });

  it('rejects truncated tool parameters without executing side effects', async () => {
    const { db, service } = await setup(0);
    const execute = vi.spyOn(service as unknown as { executeToolCall(): Promise<void> }, 'executeToolCall');
    const call = { toolCallId: 'truncated', toolName: 'read_background_progress', input: {} };
    gateway.generateAgentStep.mockResolvedValueOnce({ text: '', toolCalls: [call], responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', ...call }] }], finishReason: 'length', contextDropped: 0 }).mockResolvedValue(done);
    await advance(service);
    expect(execute).not.toHaveBeenCalled();
    expect(db.select().from(agentToolCalls).get()).toMatchObject({ status: 'failed', resultAppended: true });
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[1][0].messages)).toContain('truncated');
  });
});

describe('native Chat tools', () => {
  const done = { text: 'Done.', responseMessages: [], toolCalls: [], finishReason: 'stop', contextDropped: 0 };
  const step = (id: string, toolName: string, input: unknown) => ({ text: '', responseMessages: [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName, input }] }], toolCalls: [{ toolCallId: id, toolName, input }], finishReason: 'tool-calls', contextDropped: 0 });
  function capturePlatform(db: Database) {
    const skill = { id: localSkillId(WORKSPACE_ID, 'worklite-workspace', 'platform'), name: 'worklite-workspace', instructions: 'Platform rules must not be eagerly injected.' };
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

  it('prepares the selected category and returns the task directory through Chat', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chat-bg-directory-'));
    tempDirectories.push(root);
    vi.stubEnv('WORKLITE_BG_TASKS_DIR', root);
    try {
      const { db, service } = await setup(0);
      captureModules(db);
      const name = 'prepare_bg_task_directory';
      gateway.generateAgentStep
        .mockResolvedValueOnce(step('load_prepare', 'load_tool', { name }))
        .mockResolvedValueOnce(step('prepare', name, { category: '监控', taskName: 'rex-hub' }))
        .mockResolvedValueOnce(done);
      await advance(service);
      await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
      const directory = join(root, '监控', 'rex-hub');
      expect(statSync(directory).isDirectory()).toBe(true);
      const [initial, , after] = gateway.generateAgentStep.mock.calls.map(([request]) => request);
      expect(initial.systemPrompt).toContain('Current category directories for new saved background tasks: ["agents"]');
      expect(JSON.stringify(after.messages)).toContain(directory);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('recalls the last coder deliverable and creates only the selected category in a new Chat', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chat-bg-recall-'));
    tempDirectories.push(root);
    vi.stubEnv('WORKLITE_BG_TASKS_DIR', root);
    try {
      const { db, service } = await setup(0);
      captureModules(db);
      const workspaceId = WORKSPACE_ID;
      const createdAt = new Date();
      db.insert(chatConversationSessions).values(['previous', 'unrelated', 'mobile', 'aex_budget', 'later'].map(id => ({
        id, workspaceId, instanceId: id === 'mobile' ? 'wechat' : 'cli', createdAt,
      }))).run();
      db.insert(agents).values(['coder', 'reviewer'].map(name => ({
        id: name, name, workspaceId, kind: 'custom' as const, responsibility: name, model: 'model',
      }))).run();
      for (const [id, conversationId, agentId] of [
        ['old', 'previous', 'coder'], ['match', 'previous', 'coder'], ['different-agent', 'unrelated', 'reviewer'],
        ['different-channel', 'mobile', 'coder'], ['future', 'later', 'coder'],
      ] as const) {
        db.insert(agentExecutions).values({ id, conversationId, agentId, workspaceId, status: 'completed', createdAt,
          displayMessages: [{ id: 'result', role: 'assistant', content: '/' + id + '/check.sh', createdAt: createdAt.toISOString() }],
        }).run();
        db.insert(auditLogs).values({ id: 'dispatch-' + id, workspaceId, action: 'chat_agent.dispatched', resource: id }).run();
      }
      const read = 'read_background_progress';
      const prepare = 'prepare_bg_task_directory';
      gateway.generateAgentStep
        .mockResolvedValueOnce(step('load_progress', 'load_tool', { name: read }))
        .mockResolvedValueOnce(step('current', read, {}))
        .mockResolvedValueOnce(step('unknown', read, { previousAgent: 'absent' }))
        .mockResolvedValueOnce(step('previous_task', read, { previousAgent: 'Coder' }))
        .mockResolvedValueOnce(step('load_directory', 'load_tool', { name: prepare }))
        .mockResolvedValueOnce(step('category', prepare, { category: 'status' }))
        .mockResolvedValueOnce(done);
      await advance(service);
      await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, 'aex_budget')).get()?.status).toBe('completed'));
      const calls = new Map(db.select().from(agentToolCalls).all().map(call => [call.toolCallId, call]));
      expect(JSON.parse(calls.get('current')!.output).items).toHaveLength(5);
      expect(JSON.parse(calls.get('unknown')!.output).items).toEqual([]);
      expect(JSON.parse(calls.get('previous_task')!.output)).toMatchObject({ conversationId: 'later', items: [
        { taskId: 'future', agentName: 'coder', finalReply: '/future/check.sh' },
      ] });
      expect(calls.get('category')?.status).toBe('completed');
      expect(readdirSync(join(root, 'status'))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reuses the loaded web search schema in a later user turn', async () => {
    const { db, service } = await setup(0);
    captureModules(db);
    const results = [{ title: 'Node.js docs', url: 'https://nodejs.org/api/globals.html', excerpt: 'AbortSignal' }];
    const search = vi.spyOn(webSearch, 'searchWeb').mockResolvedValue({ results });
    const query = 'Node.js AbortSignal';
    gateway.generateAgentStep
      .mockResolvedValueOnce(step('load_search', 'load_tool', { name: 'web_search' }))
      .mockResolvedValueOnce(step('search_web', 'web_search', { query }))
      .mockResolvedValueOnce(done);

    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));

    const [initial, selected, after] = gateway.generateAgentStep.mock.calls.map(([request]) => request);
    expect(names(initial)).toEqual(['load_tool']);
    for (const request of [initial, selected, after]) expect(request.directToolNames).toEqual(['load_tool']);
    expect(skillChoices(selected, 'load_tool')).toEqual(skillChoices(initial, 'load_tool'));
    expect(skillChoices(initial, 'load_tool')).toContain('web_search: Search the public web');
    expect(skillChoices(initial, 'load_tool')).not.toMatch(/read_skill|tavily|"query"/);
    expect(names(selected)).toEqual(['web_search', 'load_tool']);
    expect(names(after)).toEqual(['web_search', 'load_tool']);
    expect(selected.builtinTools[0].inputSchema.required).toEqual(['query']);
    expect(search).toHaveBeenCalledExactlyOnceWith(query, expect.any(AbortSignal));
    const history = JSON.stringify(after.messages);
    expect(history).toContain('load_search');
    expect(history).toContain('call_tool');
    expect(history).toContain('search_web');
    expect(history).toContain(results[0]!.url);
    gateway.generateAgentStep
      .mockResolvedValueOnce(step('search_again', 'web_search', { query: 'AbortController' }))
      .mockResolvedValueOnce(done);
    await service.queueMessage({} as never, 'personal', CHAT_AGENT_ID, 'aex_budget', { mode: 'follow_up', message: 'Search for AbortController too.' });
    await vi.waitFor(() => {
      expect(gateway.generateAgentStep).toHaveBeenCalledTimes(5);
      expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed');
    });
    const followUp = gateway.generateAgentStep.mock.calls[3][0];
    expect(names(followUp)).toEqual(['web_search', 'load_tool']);
    expect(search).toHaveBeenLastCalledWith('AbortController', expect.any(AbortSignal));
    expect(JSON.stringify(followUp.messages)).toContain('load_search');
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.mcpToolName, 'load_tool')).all()).toHaveLength(1);
  });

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

  it('loads selected tool schemas and executes delete_agent from its owning Skill', async () => {
    const { db, service } = await setup(0);
    const skills = captureModules(db);
    const agentSkill = skills.find((skill) => skill.name === 'worklite-agents')!;
    const chatSkill = skills.find((skill) => skill.name === 'worklite-chat')!;
    agentSkill.files.find((file) => file.path === 'references/chat-rules/agents.md')!.content = 'Captured modular Agent rules.';
    chatSkill.files.find((file) => file.path === 'references/chat-rules/tooling.md')!.content = 'Captured modular tooling rules.';
    const snapshot = db.select(agentExecutionColumns).from(agentExecutions).get()!.capabilitySnapshot!;
    db.update(agentExecutions).set({ capabilitySnapshot: { ...snapshot, skills } }).run();
    const internal = service as unknown as { executeToolCall(...args: unknown[]): Promise<void> };
    const execute = internal.executeToolCall.bind(internal);
    vi.spyOn(internal, 'executeToolCall').mockImplementation(async (...args) => {
      const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, String(args[5]))).get()!;
      if (call.mcpToolName !== 'delete_agent') return execute(...args);
      db.update(agentToolCalls).set({ status: 'completed', output: 'Deleted requested Agent.' }).where(eq(agentToolCalls.id, call.id)).run();
    });
    gateway.generateAgentStep
      .mockResolvedValueOnce(step('load_delete', 'load_tool', { name: 'delete_agent' }))
      .mockResolvedValueOnce(step('delete_module', 'delete_agent', { agentId: 'requested-agent' }))
      .mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    const calls = db.select().from(agentToolCalls).all();
    expect(calls.every((call) => call.status === 'completed')).toBe(true);
    const saved = calls.find((call) => call.toolCallId === 'delete_module')!;
    expect(saved).toMatchObject({ skillId: agentSkill.id, skillName: 'worklite-agents', scriptPath: 'scripts/delete-agent.mjs', arguments: [JSON.stringify({ agentId: 'requested-agent' })] });
    expect(saved.packageFiles.some((file) => file.path === 'scripts/create-provider.mjs')).toBe(false);
    const first = gateway.generateAgentStep.mock.calls[0][0];
    expect(names(first)).toEqual(['load_tool']);
    expect(names(gateway.generateAgentStep.mock.calls[1][0])).toEqual(['load_tool', 'delete_agent']);
    expect(skillChoices(first, 'load_tool')).toContain('providers: Configure model providers');
    expect(skillChoices(first, 'load_tool')).toContain('memory: Search and manage durable workspace memories');
    expect(skillChoices(first, 'load_tool')).not.toMatch(/create_provider|search_memories|list_memories|save_memory|delete_memory/);
    expect(first.systemPrompt).not.toMatch(/read_background_progress|investigate_chat|ask_question|create_provider|search_memories/);
    for (const [request] of gateway.generateAgentStep.mock.calls) expect(request.systemPrompt).not.toContain('Captured modular Agent rules.');
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[2][0].messages)).toContain('load_tool');
  });

  const names = (request: { builtinTools: Array<{ name: string }>; skillScripts: Array<{ tool?: { name: string } }> }) => [...request.builtinTools.map((tool) => tool.name), ...request.skillScripts.flatMap((script) => script.tool ? [script.tool.name] : [])];

  const claudeModels: LocalClaudeProxyModels = {
    default: 'provider/sonnet', haiku: null, sonnet: null, opus: null, fable: null, subagent: null,
  };

  function chatRequest(headers: Record<string, string | undefined>, remoteAddress = '127.0.0.1') {
    return { socket: { remoteAddress }, get: (name: string) => name === 'host' ? '127.0.0.1:23391' : headers[name] };
  }

  it.each([
    { origin: 'http://127.0.0.1:23390' },
    { 'x-chat-channel': 'cli' },
  ])('loads the providers module and manages the local Claude Code proxy from %j', async (headers) => {
    const proxy = new LocalClaudeProxyService({} as never);
    const inactive = { enabled: false, models: null };
    const active = { enabled: true, models: claudeModels };
    const inspect = vi.spyOn(proxy, 'status').mockReturnValue(inactive);
    const apply = vi.spyOn(proxy, 'apply').mockResolvedValue(active);
    const restore = vi.spyOn(proxy, 'restore').mockReturnValue(inactive);
    const { db, service } = await setup(0, ':memory:', proxy);
    captureModules(db);
    gateway.generateAgentStep
      .mockResolvedValueOnce(step('open_providers', 'load_tool', { name: 'providers' }))
      .mockResolvedValueOnce(step('load_inspect', 'load_tool', { name: LOCAL_CLAUDE_PROXY_TOOLS.inspect }))
      .mockResolvedValueOnce(step('inspect_proxy', LOCAL_CLAUDE_PROXY_TOOLS.inspect, {}))
      .mockResolvedValueOnce(step('load_apply', 'load_tool', { name: LOCAL_CLAUDE_PROXY_TOOLS.apply }))
      .mockResolvedValueOnce(step('apply_proxy', LOCAL_CLAUDE_PROXY_TOOLS.apply, { models: claudeModels }))
      .mockResolvedValueOnce(step('load_restore', 'load_tool', { name: LOCAL_CLAUDE_PROXY_TOOLS.restore }))
      .mockResolvedValueOnce(step('restore_proxy', LOCAL_CLAUDE_PROXY_TOOLS.restore, {}))
      .mockResolvedValueOnce(done);

    await advance(service, chatRequest(headers));
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));

    const [initial, expanded, selected] = gateway.generateAgentStep.mock.calls.map(([request]) => request);
    expect(skillChoices(initial, 'load_tool')).toContain('manage the local Claude Code proxy');
    expect(skillChoices(initial, 'load_tool')).not.toContain(LOCAL_CLAUDE_PROXY_TOOLS.apply);
    expect(skillChoices(expanded, 'load_tool')).toEqual(skillChoices(initial, 'load_tool'));
    for (const name of Object.values(LOCAL_CLAUDE_PROXY_TOOLS)) expect(JSON.stringify(expanded.messages)).toContain(name);
    expect(names(selected)).toContain(LOCAL_CLAUDE_PROXY_TOOLS.inspect);
    expect(inspect).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledExactlyOnceWith(claudeModels, expect.any(AbortSignal));
    expect(restore).toHaveBeenCalledOnce();
    for (const [toolCallId, state] of Object.entries({ inspect_proxy: inactive, apply_proxy: active, restore_proxy: inactive })) {
      expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, toolCallId)).get()).toMatchObject({
        status: 'completed', output: JSON.stringify(state), commandExecutionId: null,
      });
    }
  });

  it.each([
    ['a remote request', chatRequest({ 'x-chat-channel': 'cli' }, '192.0.2.1')],
    ['a nonlocal browser origin', chatRequest({ origin: 'https://worklite.example' })],
    ['a server-side loopback request', chatRequest({})],
    ['a conversation without a client request', {}],
  ])('denies writing the local Claude Code proxy from %s', async (_description, request) => {
    const proxy = new LocalClaudeProxyService({} as never);
    const apply = vi.spyOn(proxy, 'apply');
    const { db, service } = await setup(0, ':memory:', proxy);
    captureModules(db);
    gateway.generateAgentStep
      .mockResolvedValueOnce(step('load_apply', 'load_tool', { name: LOCAL_CLAUDE_PROXY_TOOLS.apply }))
      .mockResolvedValueOnce(step('apply_proxy', LOCAL_CLAUDE_PROXY_TOOLS.apply, { models: claudeModels }))
      .mockResolvedValueOnce(done);

    await advance(service, request);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));

    expect(apply).not.toHaveBeenCalled();
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'apply_proxy')).get()!;
    expect(call.status).toBe('failed');
    expect(JSON.parse(call.output)).toMatchObject({
      failure: { code: 'PLATFORM_PERMISSION_DENIED', effect: 'not_started', evidence: { message: expect.stringContaining('本机') } },
    });
  });

  it.each([true, false])('uses the queued message source for Claude Code proxy writes (local: %s)', async (local) => {
    const proxy = new LocalClaudeProxyService({} as never);
    const restore = vi.spyOn(proxy, 'restore').mockReturnValue({ enabled: false, models: null });
    const { db, service } = await setup(0, ':memory:', proxy);
    captureModules(db);
    const localRequest = chatRequest({ origin: 'http://127.0.0.1:23390' });
    const remoteRequest = chatRequest({ origin: 'https://worklite.example' });
    const queued = await service.queueMessage((local ? localRequest : remoteRequest) as never, 'personal', CHAT_AGENT_ID, 'aex_budget', {
      mode: 'steering', message: 'Restore the local Claude Code configuration.',
    });
    expect(queued.queuedMessages?.[0]).not.toHaveProperty('localChatClient');
    gateway.generateAgentStep
      .mockResolvedValueOnce(step('load_restore', 'load_tool', { name: LOCAL_CLAUDE_PROXY_TOOLS.restore }))
      .mockResolvedValueOnce(step('restore_proxy', LOCAL_CLAUDE_PROXY_TOOLS.restore, {}))
      .mockResolvedValueOnce(done);

    await advance(service, local ? remoteRequest : localRequest);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));

    expect(restore).toHaveBeenCalledTimes(local ? 1 : 0);
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'restore_proxy')).get()?.status).toBe(local ? 'completed' : 'failed');
    expect(gateway.generateAgentStep.mock.calls[0][0].messages.at(-1)).toEqual({
      role: 'user', content: 'Restore the local Claude Code configuration.',
    });
  });

  it('returns opened module operations as the load result and keeps the directory fixed', async () => {
    const { db, service } = await setup(0);
    const modules = captureModules(db);
    const workspace = modules.find((module) => module.name === 'worklite-workspace')!;
    const manifest = JSON.parse(workspace.files.find((file) => file.path === 'scripts/tools.json')!.content);
    const internal = service as unknown as { executeToolCall(...args: unknown[]): Promise<void> };
    const execute = internal.executeToolCall.bind(internal);
    vi.spyOn(internal, 'executeToolCall').mockImplementation(async (...args) => {
      const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, String(args[5]))).get()!;
      if (call.mcpToolName !== 'query_platform') return execute(...args);
      db.update(agentToolCalls).set({ status: 'completed', output: 'Requested workspace data.' }).where(eq(agentToolCalls.id, call.id)).run();
    });
    gateway.generateAgentStep
      .mockResolvedValueOnce(step('open_workspace', 'load_tool', { name: 'workspace' }))
      .mockResolvedValueOnce(step('load_query', 'load_tool', { name: 'query_platform' }))
      .mockResolvedValueOnce(step('query', 'query_platform', { path: '/platform/snapshot' }))
      .mockResolvedValueOnce(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    const [initial, expanded, selected, after] = gateway.generateAgentStep.mock.calls.map(([request]) => request);
    expect(names(initial)).toEqual(['load_tool']);
    const directory = skillChoices(initial, 'load_tool')!;
    expect(directory.split('\n').slice(1, 10).map((line) => line.split(':')[0])).toEqual(['workspace', 'providers', 'chat', 'projects', 'artifacts', 'memory', 'publishing', 'deployment', 'settings']);
    expect(directory).not.toMatch(/query_platform|create_provider|create_mcp_server/);
    expect(names(expanded)).toEqual(['load_tool']);
    expect(skillChoices(expanded, 'load_tool')).toEqual(directory);
    const opened = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'open_workspace')).get()!;
    expect(opened.status).toBe('completed');
    expect(opened.output.split('\n').slice(1, -1).map((line) => line.split(':')[0]).sort()).toEqual(['create_mcp_server', 'create_skill', 'delete_mcp_server', 'query_platform']);
    expect(opened.output).not.toContain('create_provider');
    expect(JSON.stringify(expanded.messages)).toContain('open_workspace');
    expect(names(selected)).toEqual(['load_tool', 'query_platform']);
    expect(names(after)).toEqual(['load_tool', 'query_platform']);
    expect(skillChoices(after, 'load_tool')).toEqual(directory);
    expect(selected.skillScripts[0].tool).toEqual(manifest['scripts/query-platform.mjs']);
    expect(JSON.stringify(selected.messages)).toContain('open_workspace');
    expect(JSON.stringify(selected.messages)).toContain('load_query');
    expect(JSON.stringify(after.messages)).toContain('load_tool');
    expect(JSON.stringify(after.messages)).toContain('Requested workspace data.');
  });

  it('does not let Chat deliver notes through the Agent delivery tool', async () => {
    const { db, service } = await setup(0);
    gateway.generateAgentStep.mockResolvedValueOnce(step('deliver', 'report_background_task', { format: 'note', payload: { text: '主动投递内容' }, dedupeKey: 'one' })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'deliver')).get()).toMatchObject({ status: 'failed' });
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.displayMessages.some((message) => message.agentMessage)).toBe(false);
  });

  it('answers a channel question in the same native batch without injecting a user model message', async () => {
    const { db, service } = await setup(0);
    gateway.generateAgentStep.mockResolvedValueOnce(step('question', 'ask_question', { question: '选择？', options: ['A', 'B'] })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('waiting_for_input'));
    const pending = db.select(agentExecutionColumns).from(agentExecutions).get()!.pendingQuestion!;
    await service.answer({} as never, 'personal', CHAT_AGENT_ID, 'aex_budget', { questionId: pending.id, answer: 'A' });
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(2);
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'question')).get()!;
    expect(call.output).toBe('A');
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.displayMessages).toContainEqual(expect.objectContaining({ content: '选择？\n1. A\n2. B', agentMessage: expect.objectContaining({ format: 'question' }) }));
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.modelMessages.filter((message) => message.role === 'user')).toHaveLength(1);
  });

  it('cancels a pending channel question and releases its native tool batch', async () => {
    const { db, service } = await setup(0);
    gateway.generateAgentStep.mockResolvedValueOnce(step('question', 'ask_question', { question: '继续？' }));
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('waiting_for_input'));
    await service.cancel({} as never, 'personal', CHAT_AGENT_ID, 'aex_budget');
    await vi.waitFor(() => expect((service as unknown as { activeNativeBatches: Map<string, unknown> }).activeNativeBatches.size).toBe(0));
    expect(db.select(agentExecutionColumns).from(agentExecutions).get()!).toMatchObject({ status: 'cancelled', pendingQuestion: null });
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(1);
  });

  it('loads selected Skill bodies only on demand from the captured turn while preserving the main prompt', async () => {
    const { db, service } = await setup(0);
    capturePlatform(db);
    const snapshot = db.select(agentExecutionColumns).from(agentExecutions).get()!.capabilitySnapshot!;
    snapshot.agent.systemPrompt = 'Single main Chat prompt.';
    snapshot.skills.push({ id: 'selected_user_skill', name: 'selected-user-skill', instructions: '---\nname: selected-user-skill\ndescription: Use for selected user tasks.\n---\nKeep my selected Skill.', files: [] });
    db.update(agentExecutions).set({ capabilitySnapshot: snapshot }).run();
    gateway.generateAgentStep.mockResolvedValueOnce(step('load_read', 'load_tool', { name: 'read_skill' }))
      .mockResolvedValueOnce(step('read_selected_skill', 'read_skill', { skillId: 'selected_user_skill' })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    for (const [request] of gateway.generateAgentStep.mock.calls) {
      expect(request.systemPrompt).toContain('Single main Chat prompt.');
      expect(request.systemPrompt).not.toContain('Agent package catalog root');
      expect(request.systemPrompt).not.toContain('Historical Shell evidence');
      expect(request.systemPrompt).not.toContain('Conversation-owned project tasks');
      expect(request.systemPrompt).not.toContain('Bound conversation tasks');
      expect(request.systemPrompt).not.toContain('Keep my selected Skill.');
      expect(request.systemPrompt).not.toContain('selected-user-skill');
      expect(request.systemPrompt).not.toContain(CHAT_RULES.delivery.content);
      expect(request.systemPrompt).not.toContain('upload_local_images');
    }
    const initial = gateway.generateAgentStep.mock.calls[0][0];
    const selected = gateway.generateAgentStep.mock.calls[1][0];
    expect(names(initial)).toEqual(['load_tool']);
    expect(skillChoices(initial, 'load_tool')).toContain('Use for selected user tasks.');
    expect(skillChoices(initial, 'load_tool')).not.toContain('selected_user_skill');
    expect(names(selected)).toEqual(['read_skill', 'load_tool']);
    expect(skillChoices(selected, 'read_skill', 'skillId')).toContain('selected_user_skill');
    expect(skillChoices(selected, 'read_skill', 'skillId')).not.toContain('Keep my selected Skill.');
    const read = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'read_selected_skill')).get()!;
    expect(read).toMatchObject({ status: 'completed', output: expect.stringContaining('Keep my selected Skill.') });
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[0][0].messages)).not.toContain('Keep my selected Skill.');
    expect(JSON.stringify(gateway.generateAgentStep.mock.calls[2][0].messages)).toContain('Keep my selected Skill.');
  });

  it('advertises platform Skill metadata and reads one contract before validated execution', async () => {
    const { db, service } = await setup(0);
    const { skill, files } = capturePlatform(db);
    const internal = service as unknown as { executeToolCall(...args: unknown[]): Promise<void> };
    const executeToolCall = internal.executeToolCall.bind(internal);
    const runScript = vi.fn();
    vi.spyOn(internal, 'executeToolCall').mockImplementation(async (...args) => {
      const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, String(args[5]))).get()!;
      if (call.toolName !== 'skill_script') return executeToolCall(...args);
      runScript(call.toolCallId);
      db.update(agentToolCalls).set({ status: 'completed', output: 'Registered requested image.' }).where(eq(agentToolCalls.id, call.id)).run();
    });
    const image = { files: [{ path: '/tmp/screenshot.png', description: 'Screenshot' }] };
    gateway.generateAgentStep
      .mockResolvedValueOnce(step('read_contract', 'load_tool', { name: 'upload_local_images' }))
      .mockResolvedValueOnce(step('send_image', 'upload_local_images', image))
      .mockResolvedValueOnce(step('invalid_image', 'upload_local_images', {}))
      .mockResolvedValueOnce(step('unavailable_skill', 'load_tool', { name: 'not_available' }))
      .mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    expect(runScript.mock.calls).toEqual([['send_image']]);
    const first = gateway.generateAgentStep.mock.calls[0][0];
    expect(names(first)).toEqual(['load_tool']);
    expect(names(first)).not.toContain('upload_local_images');
    expect(first.systemPrompt).not.toContain('upload_local_images');
    expect(skillChoices(first, 'load_tool')).toContain('workspace: Inspect workspace resources');
    expect(skillChoices(first, 'load_tool')).not.toContain('upload_local_images');
    expect(skillChoices(first, 'load_tool')).not.toContain('Existing absolute image path on the API host');
    const manifest = JSON.parse(files.find((file) => file.path === 'scripts/tools.json')!.content);
    expect(first.systemPrompt.length).toBeLessThan(JSON.stringify(Object.values(manifest)).length / 3);
    const read = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'read_contract')).get()!;
    expect(read).toMatchObject({ status: 'completed', scriptPath: null, commandExecutionId: null });
    expect(JSON.parse(read.output.slice(read.output.indexOf('\n') + 1))).toEqual({ name: 'upload_local_images', description: manifest['scripts/upload-local-images.mjs'].description, inputSchema: manifest['scripts/upload-local-images.mjs'].inputSchema });
    const selected = gateway.generateAgentStep.mock.calls[1][0];
    expect(names(selected)).toEqual(['load_tool', 'upload_local_images']);
    expect(selected.skillScripts[0].tool).toEqual(manifest['scripts/upload-local-images.mjs']);
    expect(JSON.stringify(selected.messages)).toContain('load_tool');
    const saved = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'send_image')).get()!;
    expect(saved).toMatchObject({ skillId: skill.id, scriptPath: 'scripts/upload-local-images.mjs', input: image, status: 'completed' });
    const failed = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'invalid_image')).get()!;
    expect(failed).toMatchObject({ status: 'failed', commandExecutionId: null, resultAppended: true });
    expect(JSON.parse(failed.output)).toMatchObject({ code: 'PLATFORM_INPUT_INVALID', fields: [{ path: '$.files', rule: 'required' }] });
    const unavailable = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'unavailable_skill')).get()!;
    expect(unavailable).toMatchObject({ status: 'failed', commandExecutionId: null });
    expect(JSON.parse(unavailable.output)).toMatchObject({ code: 'TOOL_UNKNOWN', effect: 'not_started' });
    const next = gateway.generateAgentStep.mock.calls[2][0];
    expect(JSON.stringify(next.messages)).toContain('Registered requested image.');
    const results = next.messages.flatMap((message: { role: string; content: unknown[] }) => message.role === 'tool' ? message.content : []);
    expect(results).toEqual([
      expect.objectContaining({ toolCallId: 'read_contract', toolName: 'load_tool' }),
      expect.objectContaining({ toolCallId: 'send_image', toolName: 'upload_local_images' }),
    ]);
    const finalHistory = db.select(agentExecutionColumns).from(agentExecutions).get()!.modelMessages;
    expect(JSON.stringify(finalHistory)).toContain('read_contract');
    expect(JSON.stringify(finalHistory)).toContain('send_image');
  });

  it.each([
    ['inspect_agents', {}],
    ['query_agents', { path: '/agents/agent' }],
    ['run_bg_task', { agentId: 'agent', task: 'User task', mode: 'new' }],
    ['cancel_agent_execution', { agentId: 'agent', executionId: 'execution' }],
    ['create_agent', { name: 'agent', responsibility: 'User tasks', systemPrompt: 'Complete user tasks.' }],
    ['update_agent', { agentId: 'agent', name: 'renamed' }],
    ['delete_agent', { agentId: 'agent' }],
  ])('executes %s with its captured arguments after loading', async (name, input) => {
    const { db, service } = await setup(0);
    const { files } = capturePlatform(db);
    const manifest = JSON.parse(files.find((file) => file.path === 'scripts/tools.json')!.content);
    const definition = manifest[Object.keys(manifest).find((path) => manifest[path].name === name) ?? ''];
    const internal = service as unknown as { executeToolCall(...args: unknown[]): Promise<void> };
    const executeToolCall = internal.executeToolCall.bind(internal);
    const execute = vi.spyOn(internal, 'executeToolCall').mockImplementation(async (...args) => {
      const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.id, String(args[5]))).get()!;
      if (call.mcpToolName === 'load_tool') return executeToolCall(...args);
      db.update(agentToolCalls).set({ status: 'completed', output: 'Agent operation result.' }).where(eq(agentToolCalls.id, call.id)).run();
    });
    gateway.generateAgentStep.mockResolvedValueOnce(step('load_op', 'load_tool', { name }))
      .mockResolvedValueOnce(step('direct', name, input)).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    // load_tool settles at admission; only the operation itself executes.
    expect(execute).toHaveBeenCalledTimes(1);
    expect(db.select().from(agentToolCalls).all()).toContainEqual(expect.objectContaining({ mcpToolName: name, status: 'completed', resultAppended: true }));
    const saved = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'direct')).get()!;
    expect(saved.input).toEqual(input);
    if (definition) {
      expect(saved.arguments).toEqual([JSON.stringify(input)]);
      expect(JSON.parse(saved.packageFiles.find((file) => file.path === 'scripts/tools.json')!.content)[saved.scriptPath!]).toEqual(definition);
    }
    const [initial, selected, after] = gateway.generateAgentStep.mock.calls.map(([request]) => request);
    expect(names(initial)).toEqual(['load_tool']);
    const selectedTools = definition ? ['load_tool', name] : [name, 'load_tool'];
    expect(names(selected)).toEqual(selectedTools);
    expect(names(after)).toEqual(selectedTools);
    const responses = after.messages.filter((message: { role: string }) => message.role === 'tool');
    expect(responses.flatMap((message: { content: Array<{ toolName: string }> }) => message.content.map((part) => part.toolName))).toEqual(['load_tool', name]);
  });

  it('exposes the loaded builtin with the directory and keeps its receipt on a final reply', async () => {
    const { db, service } = await setup(0);
    capturePlatform(db);
    gateway.generateAgentStep.mockResolvedValueOnce(step('read', 'load_tool', { name: 'run_bg_task' })).mockResolvedValue(done);
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    const selected = gateway.generateAgentStep.mock.calls[1][0];
    expect(names(selected)).toEqual(['run_bg_task', 'load_tool']);
    expect(selected.builtinTools[0].inputSchema.required).toEqual(['mode']);
    expect(selected.builtinTools[0].inputSchema.properties.kind.enum).toContain('status');
    const history = db.select(agentExecutionColumns).from(agentExecutions).get()!.modelMessages;
    expect(JSON.stringify(history)).toContain('load_tool');
  });

  it.each([
    { name: 'run_bg_task', input: { agentId: 'agent', task: 'Task' } },
    { name: 'run_bg_task', input: { agentId: 'agent', task: 'Task', mode: 'invalid' } },
    { name: 'cancel_agent_execution', input: { agentId: 'agent', executionId: 'execution', runId: 'child' } },
    { name: 'create_agent', input: {} },
    { name: 'delete_agent', input: {} },
  ])('rejects invalid Skill arguments before execution (%j)', async (input) => {
    const { db, service } = await setup(0);
    capturePlatform(db);
    const execute = vi.spyOn(service as unknown as { executeToolCall(): Promise<void> }, 'executeToolCall');
    gateway.generateAgentStep.mockResolvedValueOnce(step('invalid_skill', input.name, input.input)).mockResolvedValue(done);
    await advance(service);
    expect(execute).not.toHaveBeenCalled();
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'invalid_skill')).get()!;
    expect(call).toMatchObject({ status: 'failed', commandExecutionId: null, resultAppended: true });
    const failure = JSON.parse(call.output);
    expect(failure).toMatchObject({ code: 'PLATFORM_INPUT_INVALID', effect: 'not_started' });
  });

  it('executes an inspection through the original builtin path on the first step', async () => {
    const { db, service } = await setup(0);
    capturePlatform(db);
    const list = vi.fn().mockReturnValue([{ id: 'chosen', name: 'Chosen', responsibility: 'User tasks' }]);
    Object.assign(service, { collaboration: { list } });
    gateway.generateAgentStep.mockResolvedValueOnce(step('inspect', 'inspect_agents', {})).mockResolvedValue(done);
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
    gateway.generateAgentStep.mockResolvedValueOnce(step('first', 'cancel_agent_execution', input))
      .mockResolvedValueOnce(step('replay', 'cancel_agent_execution', input)).mockResolvedValue(done);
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
        for (const part of message.content) expect(part.toolName).toBe('cancel_agent_execution');
      }
    }
  });

  it('keeps the dispatch-only acknowledgement after loading the dispatch tool', async () => {
    const { db, service } = await setup(0);
    capturePlatform(db);
    const internal = service as unknown as { dispatchBackgroundAgent(...args: unknown[]): Promise<string> };
    const dispatch = vi.spyOn(internal, 'dispatchBackgroundAgent').mockImplementation(async (...args) => {
      const call = args[4] as typeof agentToolCalls.$inferSelect;
      db.update(agentToolCalls).set({ dispatchReceipt: { agentId: 'agent', agentName: 'Agent', executionId: 'background', runId: 'background', backgroundTaskId: 'background', background: true, status: 'running' } }).where(eq(agentToolCalls.id, call.id)).run();
      return JSON.stringify({ executionId: 'background', background: true });
    });
    gateway.generateAgentStep.mockResolvedValueOnce(step('load_dispatch', 'load_tool', { name: 'run_bg_task' }))
      .mockResolvedValueOnce(step('dispatch', 'run_bg_task', { agentId: 'agent', task: 'Original task', mode: 'new' }));
    await advance(service);
    await vi.waitFor(() => expect(db.select(agentExecutionColumns).from(agentExecutions).get()!.status).toBe('completed'));
    expect(dispatch).toHaveBeenCalledOnce();
    expect(gateway.generateAgentStep).toHaveBeenCalledTimes(2);
    expect(db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'dispatch')).get()).toMatchObject({ mcpToolName: 'run_bg_task', toolName: 'builtin', status: 'completed', resultAppended: true });
    expect(JSON.stringify(db.select(agentExecutionColumns).from(agentExecutions).get()!.modelMessages)).toContain('load_dispatch');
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
      expect(names(request)).toEqual(expect.arrayContaining(CORE_CHAT_TOOLS));
      expect(names(request)).not.toContain('upload_local_images');
      expect(request.systemPrompt).not.toContain('upload_local_images');
      expect(skillChoices(request, 'load_tool')).not.toContain('upload_local_images');
    }
    expect(db.select().from(agentToolCalls).all()).toEqual([]);
  });

  it('honors the gateway rejection for an invocation of a tool whose schema was not loaded', async () => {
    const { db, service } = await setup(0);
    capturePlatform(db);
    const execute = vi.spyOn(service as unknown as { executeToolCall(): Promise<void> }, 'executeToolCall');
    const hidden = step('hidden_agent', 'run_bg_task', { agentId: 'agent', task: 'Task', mode: 'new' });
    gateway.generateAgentStep.mockResolvedValueOnce({ ...hidden, toolCalls: [{ ...hidden.toolCalls[0], normalizationFailure: 'TOOL_UNKNOWN' }] }).mockResolvedValue(done);
    await advance(service);
    expect(execute).not.toHaveBeenCalled();
    const call = db.select().from(agentToolCalls).where(eq(agentToolCalls.toolCallId, 'hidden_agent')).get()!;
    expect(call).toMatchObject({ status: 'failed', resultAppended: true, commandExecutionId: null });
    expect(JSON.parse(call.output)).toMatchObject({ code: 'TOOL_UNKNOWN', effect: 'not_started' });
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
      const toolCalls = [{ toolCallId: 'inspect', toolName: 'read_background_progress', input: {} }];
      gateway.generateAgentStep.mockResolvedValueOnce({ text: '', responseMessages: [{ role: 'assistant', content: toolCalls.map((call) => ({ type: 'tool-call', ...call })) }], toolCalls, finishReason: 'tool-calls', contextDropped: 0 }).mockResolvedValue(done);
      await advance(service);
      await vi.waitFor(() => expect(finishTool).toBeTypeOf('function'));
      const notices = () => db.select().from(chatSubmissions).all().map((row) => row.id);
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
