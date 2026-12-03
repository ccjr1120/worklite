// @vitest-environment node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { BuiltinAgentToolsService } from './builtin-agent-tools.service';
import { realpath } from 'node:fs/promises';
import type { ProjectExecutorService } from './project-executor.service';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { commandExecutions, agentCapabilityResults, artifacts, auditLogs, agentExecutions, agents, agentToolCalls, chatConversationSessions, createDb, initializeDatabase, type Database } from '@worklite/db';
import type { WorkflowAgentToolCall } from '@worklite/model-gateway';
import type { WorkspaceResourcesService } from '../teams/team-resources.service';
import type { AgentCapabilitiesService } from './agent-capabilities.service';
import type { IsolatedAgentInvocationService } from './isolated-agent-invocation.service';
import { AgentCollaborationService } from './agent-collaboration.service';
import { AgentActionsService } from './agent-actions.service';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { ConfigService } from '@nestjs/config';
import type { WechatOfficialAccountService } from '../connections/wechat-official-account.service';
import type { ChatAttachmentsService } from './chat-attachments.service';
import { createCanvas } from '@napi-rs/canvas';

let db: Database;
afterEach(() => db?.$client.close());
type Invocation = Parameters<IsolatedAgentInvocationService['execute']>[0];
const tool = (toolName: string, input: unknown): WorkflowAgentToolCall => ({ toolName, input, toolCallId: `model-${toolName}` });
async function setup() {
  db = createDb(':memory:'); await initializeDatabase(db);
  for (const id of ['lead', 'researcher', 'writer']) db.insert(agents).values({ id, workspaceId: 'workspace_personal', name: id, kind: 'custom', responsibility: `Purpose of ${id}`, systemPrompt: id, model: 'provider/model', collaboration: { subAgentIds: id === 'lead' ? ['researcher', 'writer'] : [], capabilities: id === 'lead' ? [{ id: 'image', type: 'worklite/image', typeVersion: '1', config: {} }] : [], publicModels: ['provider/model'] } }).run();
  db.insert(agentExecutions).values({ id: 'execution', workspaceId: 'workspace_personal', agentId: 'lead', status: 'running' }).run();
  const execute = vi.fn<(request: Invocation) => Promise<string>>();
  const capability = vi.fn<AgentCapabilitiesService['execute']>();
  const resources = { resolveSkillIds: async (_workspace: string, ids: string[]) => ids, workflowMcpRuntimes: async () => [] } as unknown as WorkspaceResourcesService;
  const executeEngine = vi.fn<ProjectExecutorService['execute']>(async () => 'Engine result');
  const executors = { requireModel: async () => {}, captureLaunch: async (executor: string, model: string | null) => ({ executor, model, commandArguments: [] }), execute: executeEngine } as unknown as ProjectExecutorService;
  const builtinTools = { start: vi.fn(async () => ({ id: 'command-private' })), wait: vi.fn(async () => ({ execution: { exitCode: 0 }, output: 'Saved' })), cancel: vi.fn(async () => ({})) };
  const executeAssignedTool = vi.fn<IsolatedAgentInvocationService['executeAssignedTool']>(async () => ({ type: 'text', value: 'Existing evidence' }));
  const actions = new AgentActionsService(db, { hasSession: () => true, hasLoginBrowser: () => true } as unknown as WechatOfficialAccountService, { create: async () => ({ id: 'att_qr', markdown: '![公众号授权二维码](/api/chat/attachments/att_qr)', expiresAt: new Date(Date.now() + 120_000).toISOString() }) } as unknown as ChatAttachmentsService, new ConfigService({ WORKLITE_PUBLIC_URL: 'https://worklite.example' }));
  const messageChannel = new ChatMessageChannelService(db);
  const newService = () => new AgentCollaborationService(db, resources, { execute, executeAssignedTool } as unknown as IsolatedAgentInvocationService, { execute: capability } as unknown as AgentCapabilitiesService, executors, builtinTools as unknown as BuiltinAgentToolsService, actions, messageChannel);
  return { service: newService(), newService, execute, capability, executeEngine, builtinTools, executeAssignedTool, messageChannel };
}

describe('Agent-selected collaboration', () => {
  it('lets a delegated lead inspect calls from a sibling task in its conversation', async () => {
    const { service, execute } = await setup();
    const workspaceId = 'workspace_personal';
    db.insert(chatConversationSessions).values([{ id: 'chat', workspaceId }, { id: 'other', workspaceId }]).run();
    db.update(agentExecutions).set({ conversationId: 'chat' }).where(eq(agentExecutions.id, 'execution')).run();
    db.insert(agentExecutions).values([{ id: 'target', workspaceId, agentId: 'lead', conversationId: 'chat' },
      { id: 'unrelated', workspaceId, agentId: 'lead', conversationId: 'other' }]).run();
    db.insert(agentToolCalls).values({ id: 'running', workspaceId, executionId: 'target', agentId: 'lead', toolCallId: 'model-call',
      toolName: 'builtin', mcpToolName: 'run_sub_agent', workingDirectory: '', status: 'running' }).run();
    execute.mockImplementationOnce(async (request) => {
      expect(request.managedTools?.map((tool) => tool.name)).toContain('read_task_evidence');
      const inspect = async (executionId: string) => JSON.parse(await request.executeManagedTool!(tool('read_task_evidence', { executionId })));
      expect((await inspect('target')).result).toMatchObject({ execution: { id: 'target' }, calls: [{ name: 'run_sub_agent', status: 'running' }] });
      expect(await inspect('unrelated')).toMatchObject({ status: 'failed', error: 'Background task not found in this conversation.' });
      return 'Checked';
    });
    await service.run(workspaceId, 'execution', 'lead', 'Investigate task', new AbortController().signal);
  });

  it.each(['codex', 'claude'] as const)('records %s child public messages and live tool summaries', async (runtime) => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: runtime, projectDirectory: process.cwd() }, collaboration: { subAgentIds: [], capabilities: [], publicModels: [] } }).where(eq(agents.id, 'researcher')).run();
    let childRunId = '';
    executeEngine.mockImplementationOnce(async (request) => {
      childRunId = request.correlation!.agentRunId!;
      await request.onEvent?.({ phase: runtime === 'codex' ? 'codex.item_completed' : 'claude.agent_message', itemId: 'message', itemType: runtime === 'codex' ? 'agentMessage' : 'agent_message', text: '正在检查实现' });
      await request.onEvent?.({ phase: runtime === 'codex' ? 'codex.item_started' : 'claude.tool_started', itemId: 'tool', itemType: runtime === 'codex' ? 'commandExecution' : 'Bash', summary: 'pnpm test' });
      expect(db.select().from(auditLogs).where(eq(auditLogs.id, childRunId)).get()?.metadata).toMatchObject({
        currentActivity: { phase: 'tool', toolName: 'pnpm test' },
        activities: [expect.objectContaining({ kind: 'message', text: '正在检查实现' }), expect.objectContaining({ kind: 'tool', summary: 'pnpm test', status: 'running' })],
      });
      await request.onEvent?.({ phase: runtime === 'codex' ? 'codex.item_completed' : 'claude.tool_completed', itemId: 'tool', itemType: runtime === 'codex' ? 'commandExecution' : 'Bash', status: 'completed' });
      return '检查完成';
    });
    execute.mockImplementationOnce(async (request) => {
      await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: '检查实现' }));
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', '检查实现', new AbortController().signal);
    expect(db.select().from(auditLogs).where(eq(auditLogs.id, childRunId)).get()?.metadata).toMatchObject({ output: '检查完成', currentActivity: null, activities: [expect.anything(), expect.objectContaining({ summary: 'pnpm test', status: 'completed' })] });
  });

  it('lets an engine sub-Agent finish with empty text once it has delivered through report_background_task', async () => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: process.cwd() }, collaboration: { subAgentIds: [], capabilities: [], publicModels: [] } }).where(eq(agents.id, 'researcher')).run();
    executeEngine.mockImplementationOnce(async (request) => {
      expect(request.hasDeliveredResult).toBeTypeOf('function');
      return '';
    });
    let receipt: { result: { status: string } } | undefined;
    execute.mockImplementationOnce(async (request) => {
      receipt = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: 'Deliver' })) as string);
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Deliver', new AbortController().signal);
    expect(receipt!.result.status).toBe('completed');
  });

  it('answers wait_sub_agent from the saved invocation after the lead was resumed', async () => {
    const { service, newService, execute } = await setup();
    const saved = { id: 'air_done', agentId: 'researcher', parentRunId: 'air_old_lead', status: 'completed', output: 'Saved result', error: null };
    db.insert(auditLogs).values({ id: saved.id, workspaceId: 'workspace_personal', action: 'agent.invocation', resource: 'execution', metadata: saved }).run();
    db.insert(auditLogs).values({ id: 'air_cut', workspaceId: 'workspace_personal', action: 'agent.invocation', resource: 'execution', metadata: { ...saved, id: 'air_cut', status: 'running' } }).run();
    db.insert(auditLogs).values({ id: 'air_other', workspaceId: 'workspace_personal', action: 'agent.invocation', resource: 'another-execution', metadata: { ...saved, id: 'air_other' } }).run();
    execute.mockImplementationOnce(async (request) => {
      const wait = async (runId: string) => JSON.parse(await request.executeManagedTool!(tool('wait_sub_agent', { runId })) as string);
      expect(await wait('air_done')).toMatchObject({ result: { status: 'completed', result: 'Saved result' } });
      expect(await wait('air_cut')).toMatchObject({ result: { status: 'running', recovered: true } });
      expect(await wait('air_other')).toMatchObject({ status: 'failed', error: 'Directly owned sub-Agent invocation not found.' });
      expect(await wait('air_missing')).toMatchObject({ status: 'failed', error: 'Directly owned sub-Agent invocation not found.' });
      return 'Done';
    });
    await (newService() ?? service).run('workspace_personal', 'execution', 'lead', 'Resume', new AbortController().signal);
  });

  it('hands the lead task\'s attachment image paths to every sub-Agent it delegates to', async () => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: process.cwd() }, collaboration: { subAgentIds: [], capabilities: [], publicModels: [] } }).where(eq(agents.id, 'researcher')).run();
    db.update(agents).set({ runtime: { kind: 'claude', projectDirectory: process.cwd() }, collaboration: { subAgentIds: [], capabilities: [], publicModels: [] } }).where(eq(agents.id, 'writer')).run();
    const block = '[附件图片]\n1. /data/chat-attachment-files/chat_1/aa11.png (image/png)';
    const inputs: string[] = [];
    executeEngine.mockImplementation(async (request) => { inputs.push(request.input as string); return 'ok'; });
    execute.mockImplementationOnce(async (request) => {
      await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: '先做设计' }));
      await request.executeManagedTool!(tool('run_sub_agents', { tasks: [
        { agentId: 'writer', task: `实现\n\n${block}` },
        { agentId: 'researcher', task: { $result: 'missing' } },
      ] }));
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', `按图实现\n\n${block}`, new AbortController().signal);
    expect(inputs).toHaveLength(2);
    expect(JSON.parse(inputs[0]!)).toBe(`先做设计\n\n${block}`);
    // A task that already lists the path is not given a second copy.
    expect(JSON.parse(inputs[1]!)).toBe(`实现\n\n${block}`);
  });

  it('hands paths from a lead whose task is the Chat conversation, as the real dispatch runs it', async () => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: process.cwd() }, collaboration: { subAgentIds: [], capabilities: [], publicModels: [] } }).where(eq(agents.id, 'researcher')).run();
    const block = '[附件图片]\n1. /data/chat-attachment-files/chat_1/aa11.png (image/png)';
    const inputs: string[] = [];
    executeEngine.mockImplementation(async (request) => { inputs.push(request.input as string); return 'ok'; });
    execute.mockImplementationOnce(async (request) => {
      await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: '先做设计' }));
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', { conversation: [{ id: 'm', role: 'user', content: `按图实现\n\n${block}`, createdAt: new Date().toISOString() }] }, new AbortController().signal);
    expect(JSON.parse(inputs[0]!)).toBe(`先做设计\n\n${block}`);
  });

  it('does not invent attachments for a lead task without a valid block', async () => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: process.cwd() }, collaboration: { subAgentIds: [], capabilities: [], publicModels: [] } }).where(eq(agents.id, 'researcher')).run();
    const inputs: string[] = [];
    executeEngine.mockImplementation(async (request) => { inputs.push(request.input as string); return 'ok'; });
    execute.mockImplementationOnce(async (request) => {
      await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: '查看' }));
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', '按图实现\n\n[附件图片]\n1. /data/../../etc/passwd.png (image/png)\n2. /data/x/a.svg (image/svg+xml)', new AbortController().signal);
    expect(JSON.parse(inputs[0]!)).toBe('查看');
  });

  it('binds specialist tool schemas to owned stable ids and recovers from a display-name request', async () => {
    const { service, execute } = await setup();
    db.update(agents).set({ name: 'im-codex' }).where(eq(agents.id, 'writer')).run();
    execute.mockImplementation(async (request) => {
      if (!request.systemPrompt.startsWith('lead')) return 'Implemented';
      const one = request.managedTools!.find((item) => item.name === 'run_sub_agent')!;
      const batch = request.managedTools!.find((item) => item.name === 'run_sub_agents')!;
      const takeover = request.managedTools!.find((item) => item.name === 'use_sub_agent_tool')!;
      expect(one.inputSchema).toMatchObject({ properties: { agentId: { enum: ['researcher', 'writer'] } } });
      expect(batch.inputSchema).toMatchObject({ properties: { tasks: { items: { properties: { agentId: { enum: ['researcher', 'writer'] } } } } } });
      expect(takeover.inputSchema).toMatchObject({ properties: { agentId: { enum: ['researcher', 'writer'] } } });
      const wrong = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'im-codex', task: 'Work' })));
      expect(wrong.result).toMatchObject({ status: 'failed', error: expect.stringContaining('Available ids: ["researcher","writer"]') });
      const right = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Work' })));
      expect(right.result).toMatchObject({ status: 'completed', result: 'Implemented' });
      return 'Done';
    });
    expect(await service.run('workspace_personal', 'execution', 'lead', 'Work', new AbortController().signal)).toBe('Done');
  });

  it('attributes empty-model Codex snapshots to the exact invocation and replaces usage when that session continues', async () => {
    const { service, newService, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: process.cwd() }, providerId: null, model: '', collaboration: { subAgentIds: [], capabilities: [], publicModels: [] } }).where(eq(agents.id, 'researcher')).run();
    let childRunId = '';
    executeEngine.mockImplementationOnce(async (request) => {
      expect(request.model).toBeNull();
      expect(request.correlation).toMatchObject({ agentExecutionId: 'execution', agentRunId: expect.stringMatching(/^air_/) });
      childRunId = request.correlation!.agentRunId!;
      await request.runtimeSession!.onSession('codex-thread');
      await request.onEvent?.({ phase: 'codex.started', commandExecutionId: 'command-first' });
      for (const totalTokens of [35, 120, 120]) await request.onEvent?.({ phase: 'codex.usage', commandExecutionId: 'command-first', usage: { inputTokens: totalTokens - 20, outputTokens: 20, totalTokens, cacheReadTokens: 10, cacheCreationTokens: null } });
      throw new Error('Interrupted after usage');
    });
    execute.mockImplementationOnce(async (request) => {
      const receipt = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: 'Implement' })) as string);
      expect(receipt.result.status).toBe('failed');
      return 'Failure reported';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Implement', new AbortController().signal, undefined, undefined, undefined, 'air_lead');
    expect(db.select().from(auditLogs).where(eq(auditLogs.id, childRunId)).get()?.metadata).toMatchObject({ parentRunId: 'air_lead', status: 'failed', commandExecutionId: 'command-first', usage: { totalTokens: 120, cacheReadTokens: 10, cacheCreationTokens: null } });
    executeEngine.mockImplementationOnce(async (request) => {
      expect(request.runtimeSession?.resumeId).toBe('codex-thread');
      await request.onEvent?.({ phase: 'codex.usage', commandExecutionId: 'command-resumed', usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 } });
      return 'Finished';
    });
    execute.mockImplementationOnce(async (request) => {
      await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', runId: childRunId, task: 'Continue' }));
      return 'Done';
    });
    await newService().run('workspace_personal', 'execution', 'lead', 'Continue', new AbortController().signal, undefined, undefined, undefined, 'air_lead');
    expect(db.select().from(auditLogs).where(eq(auditLogs.id, childRunId)).get()?.metadata).toMatchObject({ status: 'completed', commandExecutionId: 'command-resumed', usage: { totalTokens: 180 } });
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'agent.invocation')).all()).toHaveLength(2);
  });

  it('keeps the Codex command attribution and unknown usage if startup fails before any token report', async () => {
    const { service, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: process.cwd() }, collaboration: { subAgentIds: [], capabilities: [], publicModels: [] } }).where(eq(agents.id, 'lead')).run();
    executeEngine.mockImplementationOnce(async (request) => {
      await request.onEvent?.({ phase: 'codex.started', commandExecutionId: 'command-startup' });
      throw new Error('No usage reported');
    });
    await expect(service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal)).rejects.toThrow('No usage reported');
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'agent.invocation')).get()?.metadata).toMatchObject({ status: 'failed', commandExecutionId: 'command-startup', usage: null });
  });

  it('asks the original native specialist with saved evidence across lead continuations', async () => {
    const { service, execute } = await setup();
    let childRunId = '';
    execute.mockImplementation(async (request) => {
      if (request.systemPrompt.startsWith('researcher')) {
        await request.onMessages?.([{ role: 'user', content: 'Original task' }, { role: 'assistant', content: [{ type: 'text', text: 'Implemented with evidence' }] }]);
        return 'Implemented with evidence';
      }
      const receipt = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: 'Implement' })) as string);
      childRunId = receipt.result.runId;
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Implement', new AbortController().signal, undefined, undefined, undefined, 'air_lead');
    execute.mockImplementation(async (request) => {
      if (request.systemPrompt.startsWith('researcher')) {
        expect(request.initialMessages).toEqual([{ role: 'user', content: 'Original task' }, { role: 'assistant', content: [{ type: 'text', text: 'Implemented with evidence' }] }, { role: 'user', content: '"Explain the change"' }]);
        return 'Explanation from saved context';
      }
      const receipt = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', runId: childRunId, task: 'Explain the change' })) as string);
      expect(receipt.result).toMatchObject({ runId: childRunId, status: 'completed', result: 'Explanation from saved context' });
      return 'Explained';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Explain', new AbortController().signal, undefined, undefined, undefined, 'air_lead');
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'agent.invocation')).all()).toHaveLength(2);
  });

  it.each(['codex', 'claude'] as const)('persists and continues the original %s session after the lead ends', async (kind) => {
    const { service, newService, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind, projectDirectory: process.cwd() } }).where(eq(agents.id, 'researcher')).run();
    let childRunId = '';
    executeEngine.mockImplementationOnce(async (request) => {
      await request.runtimeSession!.onSession('saved-engine-session');
      return 'Implemented';
    });
    execute.mockImplementationOnce(async (request) => {
      const receipt = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: 'Implement' })) as string);
      childRunId = receipt.result.runId;
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Implement', new AbortController().signal, undefined, undefined, undefined, 'air_lead');
    executeEngine.mockImplementationOnce(async (request) => {
      expect(request.runtimeSession!.resumeId).toBe('saved-engine-session');
      expect(request.input).toBe('"Explain the change"');
      return 'Explained';
    });
    execute.mockImplementationOnce(async (request) => {
      const receipt = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', runId: childRunId, task: 'Explain the change', background: true })) as string);
      expect(receipt.result.runId).toBe(childRunId);
      const result = JSON.parse(await request.executeManagedTool!(tool('wait_sub_agent', { runId: childRunId })) as string);
      expect(result.result.result).toBe('Explained');
      return 'Done';
    });
    await newService().run('workspace_personal', 'execution', 'lead', 'Explain', new AbortController().signal, undefined, undefined, undefined, 'air_lead');
    expect(executeEngine).toHaveBeenCalledTimes(2);
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'agent.invocation')).all()).toHaveLength(2);
  });

  it('rejects foreign, unsettled and legacy invocations without launching replacement work', async () => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: process.cwd() } }).where(eq(agents.id, 'writer')).run();
    const base = { id: 'air_old', agentId: 'researcher', parentRunId: 'air_lead', status: 'completed' };
    db.insert(auditLogs).values({ id: base.id, workspaceId: 'workspace_personal', action: 'agent.invocation', resource: 'execution', metadata: base }).run();
    execute.mockImplementationOnce(async (request) => {
      for (const patch of [{ agentId: 'writer' }, { parentRunId: 'another-parent' }, { status: 'running' }, { status: 'completed' }]) {
        db.update(auditLogs).set({ metadata: { ...base, ...patch } }).where(eq(auditLogs.id, base.id)).run();
        const receipt = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', runId: base.id, task: 'Explain' })) as string);
        expect(receipt.result.status).toBe('failed');
      }
      const receipt = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', runId: 'air_missing', task: 'Explain' })) as string);
      expect(receipt.result.status).toBe('failed');
      const background = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', runId: 'air_missing', task: 'Explain', background: true })) as string);
      expect(background.result.status).toBe('failed');
      return 'Unavailable';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Explain', new AbortController().signal, undefined, undefined, undefined, 'air_lead');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(executeEngine).not.toHaveBeenCalled();
  });

  it('saves successful research before the lead completes, without saving failed output', async () => {
    const { service, execute } = await setup();
    execute.mockImplementation(async (request) => {
      if (request.systemPrompt.startsWith('researcher')) return 'Research findings';
      if (request.systemPrompt.startsWith('writer')) throw new Error('Failed writing');
      await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: 'Research' }));
      expect(db.select().from(artifacts).all()).toMatchObject([{ name: 'researcher', content: 'Research findings' }]);
      await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Write' }));
      expect(db.select().from(artifacts).all()).toHaveLength(1);
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Task', new AbortController().signal);
  });

  it('continues the original lead invocation with its saved model history and result references', async () => {
    const { service, execute } = await setup();
    execute.mockImplementationOnce(async (request) => {
      await request.onMessages?.([{ role: 'user', content: 'Original' }, { role: 'assistant', content: [{ type: 'text', text: 'Research complete' }] }]);
      return 'First version';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Original', new AbortController().signal, undefined, undefined, undefined, 'air_original');
    const saved = db.select().from(agentExecutions).where(eq(agentExecutions.id, 'execution')).get()!;
    db.update(agentExecutions).set({ modelMessages: [...saved.modelMessages, { role: 'user', content: 'Change the title' }] }).where(eq(agentExecutions.id, 'execution')).run();
    db.update(agents).set({ collaboration: { subAgentIds: [], capabilities: [], publicModels: ['provider/new-model'] } }).where(eq(agents.id, 'lead')).run();
    execute.mockImplementationOnce(async (request) => {
      expect(request.publicModelId).toEqual(['provider/model']);
      expect(request.initialMessages).toEqual([...saved.modelMessages, { role: 'user', content: 'Change the title' }]);
      return 'Revised version';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Change the title', new AbortController().signal, undefined, undefined, undefined, 'air_original');
    const runs = db.select().from(auditLogs).where(eq(auditLogs.action, 'agent.invocation')).all();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: 'air_original', resource: 'execution', metadata: { task: 'Original', status: 'completed', output: 'Revised version' } });
    db.insert(agentExecutions).values({ id: 'fresh-execution', workspaceId: 'workspace_personal', agentId: 'lead' }).run();
    execute.mockImplementationOnce(async (request) => {
      expect(request.publicModelId).toEqual(['provider/new-model']);
      return 'Fresh version';
    });
    await service.run('workspace_personal', 'fresh-execution', 'lead', 'Fresh task', new AbortController().signal);
  });

  it('persists live activity and partial output while a run is in progress', async () => {
    const { service, execute } = await setup();
    const current = () => db.select().from(auditLogs).where(eq(auditLogs.action, 'agent.invocation')).get()!.metadata;
    execute.mockImplementationOnce(async (request) => {
      expect(current()).toMatchObject({ status: 'running', currentActivity: { phase: 'model' } });
      request.beforeToolCall?.(tool('bash', { command: 'pwd' }));
      expect(current()).toMatchObject({ currentActivity: { phase: 'tool', toolName: 'bash' } });
      await request.onBuiltinTool?.({ toolName: 'bash', input: {}, commandExecutionId: 'command', exitCode: 0, status: 'succeeded' });
      expect(current()).toMatchObject({ currentActivity: { phase: 'model' } });
      await request.onTextDelta?.('Partial response');
      expect(current()).toMatchObject({ output: 'Partial response' });
      return 'Final response';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Task', new AbortController().signal);
    expect(current()).toMatchObject({ status: 'completed', currentActivity: null, output: 'Final response' });
  });

  it('resumes a private capability with the original operation and arguments', async () => {
    const { service, execute, capability } = await setup();
    db.update(agents).set({ collaboration: { subAgentIds: [], capabilities: [{ id: 'publish', type: 'wechat-official-account/publish', typeVersion: '2', config: {} }], publicModels: ['provider/model'], privateTools: [{ name: 'publish_private', description: 'Publish article', inputSchema: { type: 'object', properties: { input: {}, resumeCallId: { type: 'string' } } }, handler: { kind: 'capability', capabilityId: 'publish' } }] } }).where(eq(agents.id, 'lead')).run();
    const png = createCanvas(128, 128).toBuffer('image/png');
    capability.mockResolvedValueOnce({ status: 'waiting_for_input', pendingAction: { id: 'action-private', type: 'wechat_login', title: 'Login', description: 'Scan to log in', qrCode: `data:image/png;base64,${png.toString('base64')}`, expiresAt: new Date(Date.now() + 120_000) } }).mockResolvedValueOnce({ status: 'completed' });
    execute.mockImplementation(async (request) => {
      const first = JSON.parse(await request.executeManagedTool!(tool('publish_private', { input: { article: 'Original' } })));
      expect(first.result.status).toBe('waiting_for_input');
      expect(first.result.qrImage.markdown).toBe('![公众号授权二维码](/api/chat/attachments/att_qr)');
      expect(first.result.scanUrl).toBe('https://mp.weixin.qq.com/');
      expect(first.result.markdown).toContain(first.result.scanUrl);
      const second = JSON.parse(await request.executeManagedTool!(tool('publish_private', { input: { article: 'Changed' }, resumeCallId: first.result.callId })));
      expect(second.result.status).toBe('completed');
      return 'Complete';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Publish', new AbortController().signal);
    expect(capability.mock.calls[1]?.[2]).toBe(capability.mock.calls[0]?.[2]);
    expect(capability.mock.calls[1]?.[4]).toEqual({ article: 'Original' });
  });

  it('executes a saved private command with data arguments and records the command reference', async () => {
    const { service, execute, builtinTools } = await setup();
    db.insert(commandExecutions).values({ id: 'command-private', command: 'node save.mjs', cwd: '/tmp', status: 'succeeded', exitCode: 0 }).run();
    db.update(agents).set({ collaboration: { subAgentIds: [], capabilities: [], publicModels: ['provider/model'], privateTools: [{ name: 'save_private', description: 'Save a file', inputSchema: { type: 'object' }, handler: { kind: 'command', command: 'node save.mjs', workingDirectory: '/tmp' } }] } }).where(eq(agents.id, 'lead')).run();
    execute.mockImplementation(async (request) => {
      const result = JSON.parse(await request.executeManagedTool!(tool('save_private', { title: '$(touch /tmp/never-run)' })));
      expect(result.result).toBe('Saved');
      return 'Complete';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Save', new AbortController().signal);
    expect(builtinTools.start).toHaveBeenCalledWith('bash', { command: expect.stringMatching(/^export WORKLITE_TOOL_INPUT_BASE64='[A-Za-z0-9+/=]+'\nnode save.mjs$/) }, { cwd: '/tmp' });
    const call = db.select().from(agentToolCalls).all()[0]!;
    expect(call.commandExecutionId).toBe('command-private');
    expect(call.status).toBe('completed');
    builtinTools.wait.mockResolvedValueOnce({ execution: { exitCode: 1 }, output: 'Failed' });
    execute.mockImplementation(async (request) => {
      const result = JSON.parse(await request.executeManagedTool!(tool('save_private', {})));
      expect(result.status).toBe('failed');
      expect(result.error).toContain('exited with code 1');
      return 'Failed';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Save', new AbortController().signal);
  });

  it('exposes private tools only to the owning Agent and executes their assigned capability', async () => {
    const { service, execute, capability } = await setup();
    const lead = db.select().from(agents).where(eq(agents.id, 'lead')).get()!;
    db.update(agents).set({ collaboration: { ...lead.collaboration!, privateTools: [{ name: 'draw_private', description: 'Draw an image', inputSchema: { type: 'object', properties: { input: {} } }, handler: { kind: 'capability', capabilityId: 'image' } }] } }).where(eq(agents.id, 'lead')).run();
    capability.mockResolvedValue({ image: 'done' });
    execute.mockImplementation(async (request) => {
      if (!request.systemPrompt.startsWith('lead')) {
        expect(request.managedTools?.map((item) => item.name)).not.toContain('draw_private');
        const denied = JSON.parse(await request.executeManagedTool!(tool('draw_private', { input: {} })));
        expect(denied.status).toBe('failed');
        return 'Child';
      }
      expect(request.managedTools?.map((item) => item.name)).toContain('draw_private');
      const result = JSON.parse(await request.executeManagedTool!(tool('draw_private', { input: { prompt: 'A flower' } })));
      expect(result.result).toEqual({ image: 'done' });
      await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Review' }));
      return 'Complete';
    });
    expect(await service.run('workspace_personal', 'execution', 'lead', 'Draw', new AbortController().signal)).toBe('Complete');
    expect(capability).toHaveBeenCalledTimes(1);
    expect(capability.mock.calls[0]?.[4]).toEqual({ prompt: 'A flower' });
    expect(db.select().from(agentToolCalls).all().find((call) => call.mcpToolName === 'draw_private' && call.status === 'completed')).toBeTruthy();
  });

  it('lists only public Agents without exposing their private sub-Agents', async () => {
    const { service } = await setup();
    db.insert(agents).values({ id: 'nested', workspaceId: 'workspace_personal', name: 'Nested', kind: 'custom', responsibility: '', systemPrompt: '', model: '' }).run();
    db.update(agents).set({ collaboration: { subAgentIds: ['nested'], capabilities: [] } }).where(eq(agents.id, 'writer')).run();
    db.insert(agents).values({ id: 'elsewhere', workspaceId: 'workspace_personal', name: 'Standalone', kind: 'custom', responsibility: '', systemPrompt: '', model: '' }).run();
    expect(service.list('workspace_personal')).toEqual([
      expect.objectContaining({ id: 'lead', name: 'lead', responsibility: 'Purpose of lead', subAgents: expect.any(Array) }),
      expect.objectContaining({ id: 'elsewhere', name: 'Standalone', responsibility: '', skills: [], capabilities: [], subAgents: [] }),
    ]);
    const lead = service.list('workspace_personal').find((agent) => agent.id === 'lead')!;
    expect(lead.subAgents.length).toBeGreaterThan(0);
    expect(lead.subAgents[0]).toEqual(expect.objectContaining({ id: expect.any(String), name: expect.any(String), responsibility: expect.any(String), skills: expect.any(Array), tools: { builtin: expect.any(Array), private: expect.any(Array), mcpServerIds: expect.any(Array) } }));
  });

  it('prevents Chat from dispatching a private sub-Agent directly', async () => {
    const { service, execute, executeEngine } = await setup();
    await expect(service.run('workspace_personal', 'execution', 'writer', 'Task', new AbortController().signal)).rejects.toThrow('Sub-Agents are private');
    expect(execute).not.toHaveBeenCalled();
    expect(executeEngine).not.toHaveBeenCalled();
    expect(db.select().from(auditLogs).all()).toEqual([]);
  });

  it('lets the lead choose parallel specialists and then adapt its next task to their results', async () => {
    const { service, execute } = await setup();
    const started: string[] = [];
    let release!: () => void;
    const both = new Promise<void>((resolve) => { release = resolve; });
    execute.mockImplementation(async (request) => {
      if (request.systemPrompt.startsWith('lead')) {
        const parallel = JSON.parse(await request.executeManagedTool!(tool('run_sub_agents', { tasks: [{ agentId: 'writer', task: 'draft' }, { agentId: 'researcher', task: 'facts' }] })));
        expect(parallel.result.map((item: { agentId: string }) => item.agentId)).toEqual(['writer', 'researcher']);
        const next = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: { $result: parallel.resultRef, path: '$.1.result' } })));
        expect(next.result.result).toBe('finished');
        return 'Complete';
      }
      started.push(request.systemPrompt.split('\n')[0]!);
      if (started.length === 2) release();
      await both;
      if (started.length > 2) expect(request.context).toBe('facts');
      return request.systemPrompt.startsWith('researcher') ? 'facts' : 'finished';
    });
    expect(await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal)).toBe('Complete');
    expect(started).toEqual(['writer', 'researcher', 'writer']);
    expect(db.select().from(agentToolCalls).all().every((call) => call.resultAppended && call.status === 'completed')).toBe(true);
  });

  it('records per-invocation usage, repeated sub-Agent calls and failures independently', async () => {
    const { service, execute } = await setup();
    execute.mockImplementation(async (request) => {
      await request.onModelRound?.({ round: 1, model: 'provider/model', finishReason: 'stop', toolCalls: 0, contextDropped: 0, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, reasoningTokens: null } });
      if (request.systemPrompt.startsWith('lead')) {
        await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'first' }));
        await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'fail' }));
        return 'Done';
      }
      if (request.context === 'fail') throw new Error('Writer failed');
      await request.onModelRound?.({ round: 2, model: 'provider/model', finishReason: 'stop', toolCalls: 0, contextDropped: 0, usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25, reasoningTokens: null } });
      return 'Draft';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal);
    const runs = db.select().from(auditLogs).where(eq(auditLogs.action, 'agent.invocation')).all().map((row) => row.metadata);
    const root = runs.find((run) => run.agentId === 'lead')!;
    expect(root.model).toBe('provider/model');
    expect(root.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    const children = runs.filter((run) => run.agentId === 'writer');
    expect(children).toHaveLength(2);
    expect(children.every((run) => run.parentRunId === root.id)).toBe(true);
    expect(children.find((run) => run.task === 'first')).toMatchObject({ output: 'Draft', usage: { totalTokens: 40 } });
    expect(children.find((run) => run.task === 'fail')).toMatchObject({ status: 'failed', usage: { totalTokens: 15 } });
  });

  it('binds a clicked Chat mention to the exact root invocation', async () => {
    const { service, execute } = await setup();
    db.update(agentExecutions).set({ displayMessages: [{ id: 'message', role: 'user', content: '[@lead](/agents/lead?runId=air_selected-work) Update one image', createdAt: new Date().toISOString() }] }).where(eq(agentExecutions.id, 'execution')).run();
    execute.mockResolvedValue('Updated');
    await service.run('workspace_personal', 'execution', 'lead', 'Update one image', new AbortController().signal);
    expect(db.select().from(auditLogs).where(eq(auditLogs.id, 'air_selected-work')).get()?.metadata).toMatchObject({ agentId: 'lead', output: 'Updated' });
  });
  it('passes image results by execution-scoped reference without sending base64 back to the model', async () => {
    const { service, execute, capability } = await setup();
    capability.mockResolvedValueOnce({ data: [{ b64Json: 'large-image-bytes' }] }).mockResolvedValueOnce('stored');
    execute.mockImplementation(async (request) => {
      const first = await request.executeManagedTool!(tool('use_capability', { capabilityId: 'image', input: { prompt: 'draw' } }));
      expect(first).not.toContain('large-image-bytes');
      const ref = JSON.parse(first).resultRef as string;
      await request.executeManagedTool!(tool('use_capability', { capabilityId: 'image', input: { coverImage: { $result: ref } } }));
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal);
    expect(capability.mock.calls[1]?.[4]).toEqual({ coverImage: { data: [{ b64Json: 'large-image-bytes' }] } });
    expect(db.select().from(agentCapabilityResults).all()).toHaveLength(2);
  });

  it('rejects an unassigned specialist and unknown capability before invoking them', async () => {
    const { service, execute, capability } = await setup();
    execute.mockImplementation(async (request) => {
      expect(JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'other', task: 'x' })))).toMatchObject({ status: 'failed' });
      expect(JSON.parse(await request.executeManagedTool!(tool('use_capability', { capabilityId: 'other' })))).toMatchObject({ status: 'failed' });
      return 'Cannot do that';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal);
    expect(execute).toHaveBeenCalledTimes(1); expect(capability).not.toHaveBeenCalled();
  });

  it('preserves a migrated engine lead’s assigned sub-Agents and capabilities through MCP', async () => {
    const { service, execute, capability, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: process.cwd() }, model: 'gpt-test', collaboration: { subAgentIds: ['writer'], capabilities: [{ id: 'image', type: 'worklite/image', typeVersion: '1', config: {} }], publicModels: [] } }).where(eq(agents.id, 'lead')).run();
    execute.mockResolvedValue('Written');
    capability.mockResolvedValue({ complete: true });
    executeEngine.mockImplementation(async (request) => {
      const server = request.mcpServers.find((server) => server.id === 'agent_tools')!;
      const client = new Client({ name: 'engine-test', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(server.endpoint), { requestInit: { headers: { authorization: `Bearer ${server.authToken}` } } }));
      try {
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['run_sub_agent', 'pause_sub_agent', 'resume_sub_agent', 'cancel_sub_agent', 'wait_sub_agent']));
        const child = await client.callTool({ name: 'run_sub_agent', arguments: { agentId: 'writer', task: 'Write' } });
        expect(child).toMatchObject({ content: [{ type: 'text', text: expect.stringContaining('Written') }] });
        const result = await client.callTool({ name: 'use_capability', arguments: { capabilityId: 'image', input: {} } });
        expect(result).toMatchObject({ content: [{ type: 'text', text: expect.stringContaining('true') }] });
      } finally { await client.close(); }
      return 'Complete';
    });
    expect(await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal)).toBe('Complete');
    expect(execute).toHaveBeenCalledOnce();
    expect(capability).toHaveBeenCalledOnce();
  });

  it('lets a native lead call an engine-backed sub-Agent in the task project directory', async () => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: '' } }).where(eq(agents.id, 'writer')).run();
    const controller = new AbortController();
    execute.mockImplementation(async (request) => {
      const response = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Implement the change' })));
      expect(response.result.result).toBe('Engine result');
      return 'Complete';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Goal', controller.signal, undefined, '/tmp');
    expect(executeEngine).toHaveBeenCalledWith(expect.objectContaining({ owner: 'agent', projectDirectory: await realpath('/tmp'), signal: expect.any(AbortSignal), model: 'provider/model' }));
  });

  it('waits for a structured directory answer and records the path the specialist actually uses', async () => {
    const { service, execute, executeEngine, messageChannel } = await setup();
    const workspaceId = 'workspace_personal';
    db.insert(chatConversationSessions).values({ id: 'aex_chat', workspaceId }).run();
    db.insert(agentExecutions).values({ id: 'aex_chat', workspaceId, agentId: 'agt_system_helper_chat', status: 'completed' }).run();
    db.update(agentExecutions).set({ conversationId: 'aex_chat' }).where(eq(agentExecutions.id, 'execution')).run();
    db.insert(auditLogs).values({ id: 'audit_dispatch', workspaceId, action: 'chat_agent.dispatched', resource: 'execution', metadata: { conversationId: 'aex_chat' } }).run();
    db.update(agents).set({ runtime: { kind: 'claude', projectDirectory: '' } }).where(eq(agents.id, 'writer')).run();
    const question = 'Which project directory should I use?';
    execute.mockImplementationOnce(async (request) => {
      expect(request.systemPrompt).toContain(JSON.stringify({ format: 'question', payload: { question } }));
      const answer = JSON.parse(await request.executeManagedTool!(tool('report_background_task', { format: 'question', payload: { question } })));
      const result = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Inspect the project', projectDirectory: answer.answer })));
      expect(result.result).toMatchObject({ status: 'completed', result: 'Engine result' });
      expect(db.select().from(auditLogs).where(eq(auditLogs.id, result.result.runId)).get()?.metadata).toMatchObject({
        requestedProjectDirectory: '/tmp', projectDirectory: await realpath('/tmp'),
      });
      return 'Complete';
    });
    const work = service.run(workspaceId, 'execution', 'lead', 'Goal', new AbortController().signal);
    await vi.waitFor(() => expect(db.select().from(agentExecutions).where(eq(agentExecutions.id, 'execution')).get()).toMatchObject({ status: 'waiting_for_input', pendingQuestion: { question } }));
    expect(executeEngine).not.toHaveBeenCalled();
    const pending = db.select().from(agentExecutions).where(eq(agentExecutions.id, 'execution')).get()!.pendingQuestion!;
    messageChannel.answer(workspaceId, 'execution', pending.id, '/tmp');
    await expect(work).resolves.toBe('Complete');
    expect(executeEngine).toHaveBeenCalledWith(expect.objectContaining({ projectDirectory: await realpath('/tmp') }));
  });

  it('rejects a path that exists only in task text and preserves the failure before engine launch', async () => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'claude', projectDirectory: '' } }).where(eq(agents.id, 'writer')).run();
    execute.mockImplementationOnce(async (request) => {
      const receipt = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Inspect /tmp', background: true })));
      expect(receipt.result).toMatchObject({ status: 'failed', error: expect.stringContaining('Ask the user') });
      expect(db.select().from(auditLogs).where(eq(auditLogs.id, receipt.result.runId)).get()?.metadata).toMatchObject({
        status: 'failed', error: expect.stringContaining('projectDirectory'), requestedProjectDirectory: null, projectDirectory: null,
      });
      return 'Stopped';
    });
    await expect(service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal)).resolves.toBe('Stopped');
    expect(executeEngine).not.toHaveBeenCalled();
  });

  it.each(['claude', 'codex'] as const)('pauses one %s instance and resumes its saved engine session without stopping a sibling', async (kind) => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind, projectDirectory: '' } }).where(eq(agents.id, 'writer')).run();
    const ready: Array<() => void> = [];
    const started = [0, 1].map(() => new Promise<void>((resolve) => ready.push(resolve)));
    const signals: AbortSignal[] = [];
    executeEngine.mockImplementation(async (request) => {
      if (request.runtimeSession?.resumeId) {
        expect(request.runtimeSession.resumeId).toBe('session-0');
        expect(request.input).toContain('Continue the interrupted task');
        return 'Resumed result';
      }
      const index = request.input.includes('First') ? 0 : 1;
      signals[index] = request.signal;
      await request.runtimeSession!.onSession(`session-${index}`);
      ready[index]!();
      if (index === 1) return 'Sibling result';
      return new Promise<string>((_resolve, reject) => {
        const abort = () => reject(request.signal.reason);
        request.signal.addEventListener('abort', abort, { once: true });
        if (request.signal.aborted) abort();
      });
    });
    execute.mockImplementation(async (request) => {
      const invoke = async (name: string, input: unknown) => JSON.parse(await request.executeManagedTool!(tool(name, input)));
      const first = (await invoke('run_sub_agent', { agentId: 'writer', task: 'First', background: true })).result;
      const sibling = (await invoke('run_sub_agent', { agentId: 'writer', task: 'Second', background: true })).result;
      await Promise.all(started);
      expect(first.runId).not.toBe(sibling.runId);
      await expect(service.controlInstance('another-workspace', 'execution', first.runId, 'pause')).rejects.toThrow('not found');
      await expect(service.controlInstance('workspace_personal', 'execution', first.runId, 'pause', 'another-parent')).rejects.toThrow('not found');
      expect(await invoke('pause_sub_agent', { runId: first.runId })).toMatchObject({ result: { status: 'paused' } });
      expect(signals[0]!.aborted).toBe(true);
      expect(signals[1]!.aborted).toBe(false);
      expect(db.select().from(auditLogs).where(eq(auditLogs.id, first.runId)).get()!.metadata).toMatchObject({ status: 'paused', finishedAt: null });
      expect((await invoke('resume_sub_agent', { runId: first.runId })).result.status).toBe('running');
      expect((await invoke('wait_sub_agent', { runId: first.runId })).result.result).toBe('Resumed result');
      expect((await invoke('wait_sub_agent', { runId: sibling.runId })).result.result).toBe('Sibling result');
      return 'Complete';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal, undefined, '/tmp');
    expect(executeEngine).toHaveBeenCalledTimes(3);
    const childRuns = db.select().from(auditLogs).where(eq(auditLogs.action, 'agent.invocation')).all().filter((row) => (row.metadata as { parentRunId: string | null }).parentRunId);
    expect(childRuns).toHaveLength(2);
    expect(childRuns.every((row) => (row.metadata as { status: string }).status === 'completed')).toBe(true);
  });

  it.each(['claude', 'codex'] as const)('cancels a paused %s child without replaying its engine session', async (kind) => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind, projectDirectory: process.cwd() } }).where(eq(agents.id, 'writer')).run();
    let childRunId = '';
    executeEngine.mockImplementation(async (request) => {
      await request.runtimeSession!.onSession('saved-session');
      return new Promise<string>((_, reject) => {
        const abort = () => reject(request.signal.reason);
        request.signal.addEventListener('abort', abort, { once: true });
        if (request.signal.aborted) abort();
      });
    });
    execute.mockImplementation(async (request) => {
      const launch = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Work', background: true })));
      childRunId = launch.result.runId;
      await vi.waitFor(() => expect(executeEngine).toHaveBeenCalledOnce());
      await request.executeManagedTool!(tool('pause_sub_agent', { runId: childRunId }));
      expect(JSON.parse(await request.executeManagedTool!(tool('cancel_sub_agent', { runId: childRunId })))).toMatchObject({ result: { status: 'cancelled' } });
      await expect(service.controlInstance('workspace_personal', 'execution', childRunId, 'resume')).rejects.toThrow('Only a paused');
      return 'Stopped child';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Work', new AbortController().signal, undefined, process.cwd());
    expect(executeEngine).toHaveBeenCalledOnce();
    expect(db.select().from(auditLogs).where(eq(auditLogs.id, childRunId)).get()!.metadata).toMatchObject({ status: 'cancelled', finishedAt: expect.any(String) });
  });

  it('delivers child controls to a waiting lead without interrupting its children or duplicating messages', async () => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: process.cwd() } }).where(eq(agents.id, 'writer')).run();
    const childSignals: AbortSignal[] = [];
    let phase = '';
    executeEngine.mockImplementation(async (request) => {
      childSignals.push(request.signal);
      await request.runtimeSession!.onSession('saved-child');
      return new Promise<string>((_, reject) => {
        const abort = () => reject(request.signal.reason);
        request.signal.addEventListener('abort', abort, { once: true });
        if (request.signal.aborted) abort();
      });
    });
    execute.mockImplementation(async (request) => {
      const invoke = async (name: string, input: unknown) => JSON.parse(await request.executeManagedTool!(tool(name, input)));
      const child = (await invoke('run_sub_agent', { agentId: 'writer', task: 'Work', background: true })).result;
      await vi.waitFor(() => expect(childSignals).toHaveLength(1));
      phase = 'pause';
      const pause = await invoke('wait_sub_agent', { runId: child.runId });
      expect(pause).toMatchObject({ instructionsFromChat: ['Pause the child'], result: { status: 'waiting' } });
      expect(childSignals[0].aborted).toBe(false);
      expect(request.signal.aborted).toBe(false);
      expect(await invoke('pause_sub_agent', { runId: child.runId })).toMatchObject({ result: { status: 'paused' } });
      phase = 'resume';
      expect(await invoke('wait_sub_agent', { runId: child.runId })).toMatchObject({ instructionsFromChat: ['Resume the child'] });
      expect(await invoke('resume_sub_agent', { runId: child.runId })).toMatchObject({ result: { status: 'running' } });
      await vi.waitFor(() => expect(childSignals).toHaveLength(2));
      phase = 'cancel';
      expect(await invoke('wait_sub_agent', { runId: child.runId })).toMatchObject({ instructionsFromChat: ['Cancel the child'] });
      expect(await invoke('cancel_sub_agent', { runId: child.runId })).toMatchObject({ result: { status: 'cancelled' } });
      expect(request.signal.aborted).toBe(false);
      return 'Child cancelled by its owning Agent';
    });
    const controller = new AbortController();
    const work = service.run('workspace_personal', 'execution', 'lead', 'Goal', controller.signal, undefined, process.cwd());
    try {
      await vi.waitFor(() => expect(phase).toBe('pause'));
      expect(() => service.message('other-workspace', 'execution', 'lead', 'Pause the child', 'wrong')).toThrow('not found');
      expect(() => service.message('workspace_personal', 'execution', 'writer', 'Pause the child', 'wrong-owner')).toThrow('not found');
      expect(service.message('workspace_personal', 'execution', 'lead', 'Pause the child', 'pause')).toMatchObject({ status: 'queued' });
      service.message('workspace_personal', 'execution', 'lead', 'Pause the child', 'pause');
      expect(() => service.message('workspace_personal', 'execution', 'lead', 'Cancel instead', 'pause')).toThrow('another request');
      await vi.waitFor(() => expect(phase).toBe('resume'));
      service.message('workspace_personal', 'execution', 'lead', 'Resume the child', 'resume');
      await vi.waitFor(() => expect(phase).toBe('cancel'));
      service.message('workspace_personal', 'execution', 'lead', 'Cancel the child', 'cancel');
      expect(await work).toBe('Child cancelled by its owning Agent');
      expect(() => service.message('workspace_personal', 'execution', 'lead', 'Resume', 'after-end')).toThrow('not found');
    } finally { controller.abort(); await Promise.allSettled([work]); }
  });

  it('returns a message to the same native lead context when its model finished before its child', async () => {
    const { service, execute } = await setup();
    let childRunId = '';
    let leadCalls = 0;
    let rootRunId: string | undefined;
    execute.mockImplementation(async (request) => {
      if (request.systemPrompt.startsWith('writer')) return new Promise<string>((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
      if (++leadCalls === 1) {
        rootRunId = request.correlation?.agentRunId;
        const launch = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Work', background: true })));
        childRunId = launch.result.runId;
        await request.onMessages?.([{ role: 'user', content: 'Original goal' }, { role: 'assistant', content: [{ type: 'text', text: 'Waiting for writer' }] }]);
        return 'Waiting for writer';
      }
      expect(request.correlation?.agentRunId).toBe(rootRunId);
      expect(request.publicModelId).toEqual(['other-provider/changed-model']);
      expect(JSON.stringify(request.initialMessages)).toContain('Original goal');
      expect(JSON.stringify(request.initialMessages)).toContain('Cancel your writer');
      expect(JSON.parse(await request.executeManagedTool!(tool('cancel_sub_agent', { runId: childRunId })))).toMatchObject({ result: { status: 'cancelled' } });
      return 'Writer cancelled';
    });
    const controller = new AbortController();
    const work = service.run('workspace_personal', 'execution', 'lead', 'Original goal', controller.signal);
    try {
      await vi.waitFor(() => expect(childRunId).not.toBe(''));
      const config = db.select().from(agents).where(eq(agents.id, 'lead')).get()!.collaboration!;
      db.update(agents).set({ collaboration: { ...config, publicModels: ['other-provider/changed-model'] } }).where(eq(agents.id, 'lead')).run();
      service.message('workspace_personal', 'execution', 'lead', 'Cancel your writer', 'after-model');
      expect(await work).toBe('Writer cancelled');
      expect(leadCalls).toBe(2);
    } finally { controller.abort(); await Promise.allSettled([work]); }
  });

  it('resumes an engine lead with the current model when a message opens the next turn', async () => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind: 'codex', projectDirectory: process.cwd() } }).where(eq(agents.id, 'lead')).run();
    execute.mockImplementation(async ({ signal }) => new Promise<string>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
    let childRunId: string | undefined;
    executeEngine.mockImplementation(async (request) => {
      const server = request.mcpServers.find((server) => server.id === 'agent_tools')!;
      const client = new Client({ name: 'message-test', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(server.endpoint), { requestInit: { headers: { authorization: `Bearer ${server.authToken}` } } }));
      try {
        if (!request.runtimeSession?.resumeId) {
          expect(request.model).toBe('provider/model');
          await request.runtimeSession!.onSession('saved-thread');
          const result = await client.callTool({ name: 'run_sub_agent', arguments: { agentId: 'writer', task: 'Work', background: true } });
          childRunId = JSON.parse((result.content as Array<{ text: string }>)[0]!.text).result.runId;
          return 'Waiting for writer';
        }
        expect(request).toMatchObject({ model: 'new-provider/new-model', launch: { model: 'new-provider/new-model' }, runtimeSession: { resumeId: 'saved-thread' } });
        expect(request.input).toContain('Cancel your writer');
        await request.runtimeSession.onSession('saved-thread');
        await client.callTool({ name: 'cancel_sub_agent', arguments: { runId: childRunId } });
        return 'Writer cancelled';
      } finally { await client.close(); }
    });
    const controller = new AbortController();
    const work = service.run('workspace_personal', 'execution', 'lead', 'Work', controller.signal);
    try {
      await vi.waitFor(() => expect(childRunId).toBeDefined());
      const config = db.select().from(agents).where(eq(agents.id, 'lead')).get()!.collaboration!;
      db.update(agents).set({ collaboration: { ...config, publicModels: ['new-provider/new-model'] } }).where(eq(agents.id, 'lead')).run();
      service.message('workspace_personal', 'execution', 'lead', 'Cancel your writer', 'new-engine-turn');
      await expect(work).resolves.toBe('Writer cancelled');
      expect(executeEngine).toHaveBeenCalledTimes(2);
    } finally { controller.abort(); await Promise.allSettled([work]); }
  });

  it.each(['codex', 'claude'] as const)('lets a %s lead receive a Chat request and cancel its child through the scoped MCP tools', async (kind) => {
    const { service, execute, executeEngine } = await setup();
    db.update(agents).set({ runtime: { kind, projectDirectory: process.cwd() } }).where(eq(agents.id, 'lead')).run();
    let childSignal: AbortSignal | undefined;
    execute.mockImplementation(async (request) => {
      childSignal = request.signal;
      return new Promise<string>((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
    });
    executeEngine.mockImplementation(async (request) => {
      const server = request.mcpServers.find((server) => server.id === 'agent_tools')!;
      const client = new Client({ name: 'control-test', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(server.endpoint), { requestInit: { headers: { authorization: `Bearer ${server.authToken}` } } }));
      const invoke = async (name: string, input: Record<string, unknown>) => {
        const reply = await client.callTool({ name, arguments: input });
        const content = reply.content as Array<{ type: string; text: string }>;
        return JSON.parse(content[0].text);
      };
      try {
        const launch = await invoke('run_sub_agent', { agentId: 'writer', task: 'Work', background: true });
        expect(launch.result.status).toBe('running');
        await vi.waitFor(() => expect(childSignal).toBeDefined());
        service.message('workspace_personal', 'execution', 'lead', 'Cancel your writer child', 'engine-control');
        const wait = await invoke('wait_sub_agent', { runId: launch.result.runId });
        expect(wait.instructionsFromChat).toEqual(['Cancel your writer child']);
        expect(childSignal?.aborted).toBe(false);
        expect(await invoke('cancel_sub_agent', { runId: launch.result.runId })).toMatchObject({ result: { status: 'cancelled' } });
        expect(childSignal?.aborted).toBe(true);
        expect(request.signal.aborted).toBe(false);
      } finally { await client.close(); }
      return 'Cancelled by the owning engine lead';
    });
    expect(await service.run('workspace_personal', 'execution', 'lead', 'Work', new AbortController().signal, undefined, process.cwd())).toBe('Cancelled by the owning engine lead');
  });

  it('lets a lead cancel a native background child while preserving a sibling and enforcing ownership', async () => {
    const { service, execute } = await setup();
    let childSignal: AbortSignal | undefined;
    let siblingSignal: AbortSignal | undefined;
    let finishSibling!: (result: string) => void;
    execute.mockImplementation(async (request) => {
      if (request.systemPrompt.startsWith('researcher')) {
        childSignal = request.signal;
        return new Promise<string>((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
      }
      if (request.systemPrompt.startsWith('writer')) {
        siblingSignal = request.signal;
        return new Promise<string>((resolve) => { finishSibling = resolve; });
      }
      const invoke = async (name: string, input: unknown) => JSON.parse(await request.executeManagedTool!(tool(name, input)));
      const child = (await invoke('run_sub_agent', { agentId: 'researcher', task: 'Work', background: true })).result;
      expect(child).toMatchObject({ status: 'running' });
      const sibling = (await invoke('run_sub_agent', { agentId: 'writer', task: 'Sibling', background: true })).result;
      expect(await invoke('cancel_sub_agent', { runId: 'not-owned' })).toMatchObject({ status: 'failed' });
      expect(childSignal?.aborted).toBe(false);
      expect(await invoke('run_sub_agent', { agentId: 'researcher', runId: child.runId, task: 'Invalid running continuation', background: true })).toMatchObject({ result: { status: 'failed' } });
      expect(await invoke('cancel_sub_agent', { runId: child.runId })).toMatchObject({ result: { status: 'cancelled' } });
      expect(childSignal?.aborted).toBe(true);
      expect(siblingSignal?.aborted).toBe(false);
      finishSibling('Sibling result');
      expect(await invoke('wait_sub_agent', { runId: sibling.runId })).toMatchObject({ result: { result: 'Sibling result' } });
      expect(request.signal.aborted).toBe(false);
      return 'Done';
    });
    expect(await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal)).toBe('Done');
  });

  it('propagates cancellation to the active model and does not commit a tool result afterwards', async () => {
    const { service, execute, capability } = await setup();
    const controller = new AbortController();
    execute.mockImplementation(async (request) => { expect(request.signal.aborted).toBe(false); return await request.executeManagedTool!(tool('use_capability', { capabilityId: 'image', input: {} })); });
    capability.mockImplementation(async (...args) => { controller.abort(new Error('cancelled')); expect(args[5].aborted).toBe(true); return 'late'; });
    await expect(service.run('workspace_personal', 'execution', 'lead', 'Goal', controller.signal)).rejects.toThrow('cancelled');
    expect(db.select().from(agentCapabilityResults).all()).toHaveLength(0);
    expect(db.select().from(agentToolCalls).all()[0]?.status).toBe('cancelled');
  });

  it('freezes the reachable directory and rejects cycles before the first model call', async () => {
    const { service, execute } = await setup();
    db.update(agents).set({ collaboration: { subAgentIds: ['lead'], capabilities: [], publicModels: ['provider/model'] } }).where(and(eq(agents.id, 'researcher'), eq(agents.workspaceId, 'workspace_personal'))).run();
    await expect(service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal)).rejects.toThrow('cycle');
    expect(execute).not.toHaveBeenCalled();
  });
  it('lets the lead repair a failed research result and deliver it without repeating research', async () => {
    const { service, execute, capability } = await setup();
    const researcher = db.select().from(agents).where(eq(agents.id, 'researcher')).get()!;
    db.update(agents).set({ collaboration: { ...researcher.collaboration!, outputFormat: 'json', outputContract: ['findings'] } }).where(eq(agents.id, 'researcher')).run();
    let researchCalls = 0;
    capability.mockResolvedValue('Saved');
    execute.mockImplementation(async (request) => {
      if (request.systemPrompt.startsWith('researcher')) {
        researchCalls++;
        await request.onMcpCall?.({ serverId: 'search', toolName: 'search', input: {}, result: 'Source evidence', status: 'succeeded' });
        return JSON.stringify({ evidence: ['Verified source'] });
      }
      expect(request.systemPrompt).toContain('outputContract');
      expect(request.systemPrompt).toContain('findings');
      const failed = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: 'Research' })));
      expect(failed.result).toMatchObject({ status: 'failed', kind: 'output_contract', partialResult: { evidence: ['Verified source'] }, toolCalls: [{ result: 'Source evidence' }] });
      const raw = JSON.parse(await request.executeManagedTool!(tool('read_result', { resultRef: failed.resultRef, path: '$.partialResult' })));
      const repaired = JSON.parse(await request.executeManagedTool!(tool('store_result', { value: { findings: raw.result.evidence } })));
      await request.executeManagedTool!(tool('use_capability', { capabilityId: 'image', input: { $result: repaired.resultRef } }));
      return 'Delivered';
    });
    expect(await service.run('workspace_personal', 'execution', 'lead', 'Deliver', new AbortController().signal)).toBe('Delivered');
    expect(researchCalls).toBe(1);
    expect(capability.mock.calls[0]?.[4]).toEqual({ findings: ['Verified source'] });
    const failedRun = db.select().from(auditLogs).all().find((row) => row.metadata.agentId === 'researcher');
    expect(failedRun?.metadata).toMatchObject({ status: 'failed', output: '{"evidence":["Verified source"]}' });
  });

  it('applies task-specific instructions, model, contract and limits without changing the template', async () => {
    const { service, execute } = await setup();
    const saved = db.select().from(agents).where(eq(agents.id, 'writer')).get()!;
    execute.mockImplementation(async (request) => {
      if (request.systemPrompt.startsWith('lead')) {
        const result = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Use existing facts', overrides: { instructions: 'Repair only', model: 'provider/model', outputFormat: 'json', outputContract: ['article'], limits: { maxToolCalls: 2, maxToolRounds: 3 } } })));
        expect(result.result).toMatchObject({ status: 'completed', result: { article: 'Repaired' } });
        const denied = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'x', overrides: { model: 'unassigned/model' } })));
        expect(denied.result.status).toBe('failed');
        return 'Done';
      }
      expect(request.systemPrompt).toMatch(/^Repair only/);
      expect(request.systemPrompt).toContain('"outputContract":["article"]');
      expect(request.limits).toMatchObject({ maxToolCalls: 2, maxToolRounds: 3 });
      return '{"article":"Repaired"}';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal);
    expect(db.select().from(agents).where(eq(agents.id, 'writer')).get()).toEqual(saved);
  });

  it('retains streamed output and completed tool evidence when a specialist crashes', async () => {
    const { service, execute } = await setup();
    execute.mockImplementation(async (request) => {
      if (request.systemPrompt.startsWith('lead')) {
        const failed = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Draft' })));
        expect(failed.result).toMatchObject({ status: 'failed', rawOutput: 'Partial draft', toolCalls: [{ commandExecutionId: 'cmd-saved' }] });
        return 'Recovered';
      }
      await request.onTextDelta?.('Partial draft');
      await request.onBuiltinTool?.({ toolName: 'bash', input: {}, commandExecutionId: 'cmd-saved', exitCode: 0, status: 'succeeded' });
      throw new Error('Provider disconnected');
    });
    expect(await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal)).toBe('Recovered');
  });

  it('lets the lead take over an assigned specialist tool without invoking its model', async () => {
    const { service, execute, executeAssignedTool } = await setup();
    execute.mockImplementation(async (request) => {
      const result = JSON.parse(await request.executeManagedTool!(tool('use_sub_agent_tool', { agentId: 'researcher', toolName: 'search', input: { query: 'missing fact' } })));
      expect(result.result.value).toBe('Existing evidence');
      const denied = JSON.parse(await request.executeManagedTool!(tool('use_sub_agent_tool', { agentId: 'unassigned' })));
      expect(denied.status).toBe('failed');
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(executeAssignedTool).toHaveBeenCalledTimes(1);
    expect(executeAssignedTool.mock.calls[0]?.[1]).toMatchObject({ toolName: 'search', input: { query: 'missing fact' } });
  });

  it('isolates invalid parallel assignments and retains successful sibling results', async () => {
    const { service, execute } = await setup();
    execute.mockImplementation(async (request) => {
      if (!request.systemPrompt.startsWith('lead')) return 'Useful facts';
      const result = JSON.parse(await request.executeManagedTool!(tool('run_sub_agents', { tasks: [{ agentId: 'researcher', task: 'Facts' }, { agentId: 'unassigned', task: 'Invalid' }] })));
      expect(result.result).toMatchObject([{ status: 'completed', result: 'Useful facts' }, { status: 'failed' }]);
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal);
  });

  it('reserves shared tool capacity for the lead after a specialist exhausts its allocation', async () => {
    const { service, execute } = await setup();
    execute.mockImplementation(async (request) => {
      if (!request.systemPrompt.startsWith('lead')) {
        let calls = 0;
        while (!request.beforeToolCall?.(tool('test_tool', {}))) { calls++; if (calls > 128) throw new Error('Budget was not bounded'); }
        return 'Existing evidence';
      }
      await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: 'Research' }));
      const rejected = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'More work' })));
      expect(rejected.result.status).toBe('failed');
      expect(request.beforeToolCall?.(tool('test_tool', {}))).toBeUndefined();
      return 'Delivered with existing evidence';
    });
    expect(await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal)).toBe('Delivered with existing evidence');
  });

  it('enforces a specialist deadline while allowing the lead to recover', async () => {
    const { service, execute } = await setup();
    execute.mockImplementation(async (request) => {
      if (request.systemPrompt.startsWith('lead')) {
        const failed = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Write', overrides: { timeoutMs: 10 } })));
        expect(failed.result.status).toBe('failed');
        expect(request.signal.aborted).toBe(false);
        return 'Took over';
      }
      await new Promise<void>((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
      return 'Unreachable';
    });
    expect(await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal)).toBe('Took over');
  });

  it('pages complete saved content and prevents reading another execution’s results', async () => {
    const { service, execute } = await setup();
    db.insert(agentExecutions).values({ id: 'other-execution', workspaceId: 'workspace_personal', agentId: 'lead', status: 'running' }).run();
    db.insert(agentCapabilityResults).values({ id: 'private-result', executionId: 'other-execution', value: 'Private' }).run();
    const longText = 'x'.repeat(13000) + 'Full ending';
    execute.mockImplementation(async (request) => {
      const saved = JSON.parse(await request.executeManagedTool!(tool('store_result', { value: longText })));
      expect(saved.result).not.toContain('Full ending');
      const page = JSON.parse(await request.executeManagedTool!(tool('read_result', { resultRef: saved.resultRef, offset: 13000, maxChars: 100 })));
      expect(page.result).toMatchObject({ text: 'Full ending', nextOffset: null });
      const denied = JSON.parse(await request.executeManagedTool!(tool('read_result', { resultRef: 'private-result' })));
      expect(denied.status).toBe('failed');
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal);
  });

  it('can remove template research prerequisites for a task without granting new tools', async () => {
    const { service, execute } = await setup();
    const writer = db.select().from(agents).where(eq(agents.id, 'writer')).get()!;
    db.update(agents).set({ collaboration: { ...writer.collaboration!, requiredSkillIds: ['obsolete-research'] } }).where(eq(agents.id, 'writer')).run();
    execute.mockImplementation(async (request) => {
      if (!request.systemPrompt.startsWith('lead')) {
        expect(request.systemPrompt).toContain('"requiredSkillIds":[]');
        expect(request.skills).toEqual([]);
        return 'Used existing verified facts';
      }
      const result = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'Write from provided facts', overrides: { requiredSkillIds: [], skillIds: [], builtinToolNames: [] } })));
      expect(result.result.status).toBe('completed');
      const denied = JSON.parse(await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'writer', task: 'x', overrides: { builtinToolNames: ['bash'] } })));
      expect(denied.result.status).toBe('failed');
      return 'Done';
    });
    await service.run('workspace_personal', 'execution', 'lead', 'Goal', new AbortController().signal);
  });

});

it('keeps the lead and child model parameter selections independent', async () => {
  const { service, execute } = await setup();
  db.update(agents).set({ modelParameters: { reasoningEffort: 'high', serviceTier: 'fast' } }).where(eq(agents.id, 'lead')).run();
  db.update(agents).set({ collaboration: { subAgentIds: [], capabilities: [], publicModels: ['provider/model'], modelParameters: { 'provider/model': { reasoningEffort: 'low' } } } }).where(eq(agents.id, 'researcher')).run();
  execute.mockImplementationOnce(async (request) => {
    expect(request.modelParameters).toEqual({ reasoningEffort: 'high', serviceTier: 'fast' });
    await request.executeManagedTool!(tool('run_sub_agent', { agentId: 'researcher', task: 'Research' }));
    return 'Done';
  }).mockImplementationOnce(async (request) => {
    expect(request.modelParametersByModel).toEqual({ 'provider/model': { reasoningEffort: 'low' } });
    expect(request.modelParameters).toBeUndefined();
    return 'Evidence';
  });
  expect(await service.run('workspace_personal', 'execution', 'lead', 'Work', new AbortController().signal)).toBe('Done');
  expect(execute).toHaveBeenCalledTimes(2);
});
