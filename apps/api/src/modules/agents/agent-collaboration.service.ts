import { chatStatusPanelInput } from '../status-panels/status-panel-config';
import { decryptSecret } from '../connections/connection-secrets';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { appendAttachmentBlock, attachmentImagesInTask } from './chat-attachment-paths';
import { chatDeliveryPolicy } from './chat-delivery-policy';
import { REPORT_BACKGROUND_TASK_TOOL } from '@worklite/contracts';
import { openChatRuntimeMcp } from './chat-runtime-mcp';
import { platformInputIssues } from './platform-failure';
import { encodeMessageState, patchExecutionMessages, executionUpdates, agentExecutionColumns, normalizeAgentModelMessages, agentCapabilityResults, artifacts, auditLogs, agentExecutions, mcpServers, agentMcpServers, agentPendingActions, agents, agentSkills, agentToolCalls, skillFiles, skills, type Database, type StoredAgentDefinitionSnapshot, type StoredAgentModelSelection } from '@worklite/db';

import { AgentActionsService } from './agent-actions.service';
import { READ_TASK_EVIDENCE, readTaskEvidence } from './task-evidence';
import { agentFiles } from './agent-file-store';
import { agentModelSelection, currentAgentModelSelection } from './agent-model-selection';
import { requireAntigravityModel } from './agent-runtime.configuration';
import { isGatewayPublicModel } from './project-executor.types';
import { SubAgentInstance } from './sub-agent-instance';
import { delegationOverrides, delegationOverridesSchema, DelegationFailure, TASK_OWNERSHIP_PROMPT, type DelegationOverrides } from './agent-delegation';
import { BuiltinAgentToolsService } from './builtin-agent-tools.service';
import { privateToolCommand } from './agent-private-tools';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { ProjectExecutorService } from './project-executor.service';
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { AgentRunView } from '@worklite/contracts';
import type { Request } from 'express';

import type { GatewayAgentMessage, GatewayToolDefinition } from '@worklite/model-gateway';
import { DATABASE } from '../../infrastructure/database.module';
import { WorkspaceResourcesService } from '../teams/team-resources.service';
import { resolveWorkflowNodeCapability, readWorkflowOutputPath } from '@worklite/workflow-engine';
import { AgentCapabilitiesService, assertRequiredSkillScriptCalls, assertWorkflowAgentOutputContract, type SkillScriptCallRecord, workflowAgentFailure } from './agent-capabilities.service';
import { IsolatedAgentInvocationService } from './isolated-agent-invocation.service';
import { appendRuntimeActivity, runtimeCurrentActivity, settleRuntimeActivities } from './agent-runtime-activity';
import type { ProjectExecutorActivity } from './project-executor.types';

const scheduleTimingProperties = {
  intervalSeconds: { type: 'integer', minimum: 1, maximum: 2147483647, description: 'Fixed interval: seconds between the end of one run and the start of the next.' },
  cron: { type: 'string', description: '5-field cron expression (minute hour day-of-month month day-of-week) evaluated in timezone, e.g. "0 9 * * *" for every day at 09:00. Use instead of intervalSeconds.' },
  dailyAt: { type: 'string', description: '24-hour HH:MM time of day, e.g. "09:00" for every day at nine. Use instead of intervalSeconds or cron.' },
  weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, description: 'With dailyAt only: restrict to these days, 0=Sunday to 6=Saturday.' },
  timezone: { type: 'string', description: 'IANA time zone for cron/dailyAt, e.g. "Asia/Shanghai". Defaults to the server time zone.' },
};
const invocationSchema = { type: 'object', additionalProperties: false, required: ['agentId', 'task'], properties: { agentId: { type: 'string' }, task: { description: 'The complete task and relevant context, or {$result: resultRef, path?: "$.field"}.' } } };
export const CHAT_AGENT_TOOLS: GatewayToolDefinition[] = [
  {
    name: 'prepare_bg_task_directory', description: 'With category alone, create or reuse only the chosen category. Add taskName only for an identified non-Agent task when its files need a directory. Never use the category as a placeholder task name. This does not dispatch or schedule work.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['category'], properties: { category: { type: 'string', description: 'Category directory chosen by the user.' }, taskName: { type: 'string', description: 'Descriptive directory name for this task.' } } },
  },
  { name: 'inspect_agents', description: 'List the user-facing Agents and their responsibilities. Only top-level Agents are listed and counted. Sub-Agents are private implementation details of their owning Agent; do not enumerate them or classify Agents as built-in or Teams.', inputSchema: { type: 'object', additionalProperties: false, properties: {} } },
  { name: 'manage_agent_schedule', description: 'List active recurring background schedules owned by this conversation, change the timing of one by exact scheduleId, or stop future runs. A currently running task can finish. update takes intervalSeconds or a calendar rule (cron or dailyAt) and replaces the previous timing.', inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { type: 'string', enum: ['list', 'update', 'stop'] }, scheduleId: { type: 'string' }, ...scheduleTimingProperties } } },
  { name: 'run_bg_task', description: 'For a GitHub Actions monitor use kind=status, mode=new, panel and intervalSeconds; omit Agent fields. For Agent work: delegate the original user request and explicit constraints; the selected Agent decides how to fulfill the goal. Do not add extra research requirements or deliverables. Start or continue actual work, never a status/explanation query. To pause, resume or cancel a child, use mode=message with the exact owning executionId and the user request; the owning Agent controls its own children. This queues a message without interrupting the lead or siblings. A queued receipt is not control completion. To stop an entire execution use cancel_agent_execution. mode=new starts an independent task with only necessary context. For a script monitor, delegate only authoring and a one-shot test after user agreement. Give the coder no installation, scheduling or reporting configuration work. For work requiring an Agent on every run, mode=new accepts intervalSeconds (starts now, then repeats after each run settles) or a calendar rule, cron or dailyAt with optional weekdays/timezone (first run at the next matching time, not now). mode=continue appends new requirements to the exact same task; supply executionId and continuationReason. Same Agent, same project or an instance mention alone does not imply continuation. Read saved records to answer progress/failure questions; use cancellation APIs to stop. Cancelled tasks require an explicit user request to resume and resumeCancelled=true. For an explicit new direction on a running task, mode=continue interrupts the current turn and resumes the same session. Answer pending-input tasks through their question API. Inspect failed/uncertain external effects before retrying. A launch receipt confirms dispatch. Read task reports with read_background_progress and its taskId.', inputSchema: { ...invocationSchema, required: ['mode'], properties: { ...invocationSchema.properties, panel: chatStatusPanelInput, kind: { type: 'string', enum: ['agent', 'status', 'noop'], description: 'status schedules a native GitHub Actions panel (30–86400 seconds, default 60). Defaults to agent, which delegates to the selected Agent. noop completes immediately with no effect and cannot be scheduled.' }, ...scheduleTimingProperties, onCompletion: { type: 'string', enum: ['deliver', 'follow_up', 'silent'], description: 'Choose deliver for a standalone result to show the user directly. Choose follow_up when Chat must act, combine results, or make a decision afterwards. Choose silent to keep every report on the task without notifying Chat. Applies to new and continue.' }, mode: { type: 'string', enum: ['new', 'continue', 'message'] }, continuationReason: { type: 'string', description: 'For continue: identify the same task and the new requirement or supplied information. Do not use for status queries or unrelated goals.' }, resumeCancelled: { type: 'boolean', description: 'True only when the user explicitly asks to resume a cancelled task.' }, executionId: { type: 'string', description: 'Exact existing task for mode=continue or mode=message.' }, projectDirectory: { type: 'string', description: 'Absolute existing project directory; resolve names with search_local_projects.' } } } },
];
const subInvocationSchema = { ...invocationSchema, properties: { ...invocationSchema.properties, runId: { type: 'string', description: 'Continue this exact completed or failed directly owned invocation with its saved context. Never replace it with a new instance.' }, projectDirectory: { type: 'string', minLength: 1, maxLength: 4096, description: 'Absolute existing working directory for this sub-Agent, such as a prepared worktree. If omitted, uses the saved session directory, the owning Agent’s working directory or the sub-Agent’s configured directory.' }, overrides: delegationOverridesSchema, background: { type: 'boolean', description: 'Return the instance runId immediately so you can pause/resume it; collect its result with wait_sub_agent.' } } };
const SUB_AGENT_DIRECTORY_POLICY = 'Before delegating repository or file work, resolve the target directory from explicit user input or verified project context. If you cannot identify the intended directory, record a pending question with report_background_task: {"format":"question","payload":{"question":"Which project directory should I use?"}} and wait for the answer before calling run_sub_agent or run_sub_agents. Never launch a sub-Agent to guess or verify a missing directory. Pass the prepared working directory in the projectDirectory field; a path mentioned only in task text is not a working directory.';
const RESULT_TOOLS: GatewayToolDefinition[] = [
  { name: 'read_result', description: 'Read a saved result, including failed specialist raw output and tool evidence. Use path to focus on a field. For large values use offset and maxChars to read serialized text in pages. Only acr_ references from this task are valid. For a background execution ID use read_task_evidence.', inputSchema: { type: 'object', additionalProperties: false, required: ['resultRef'], properties: { resultRef: { type: 'string' }, path: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, maxChars: { type: 'integer', minimum: 1, maximum: 12000 } } } },
  { name: 'store_result', description: 'Save your own work or a repaired specialist result for subsequent tools. This only stores data; it does not publish, execute or verify its factual accuracy.', inputSchema: { type: 'object', additionalProperties: false, required: ['value'], properties: { value: {} } } },
];
const instanceSchema = { type: 'object', additionalProperties: false, required: ['runId'], properties: { runId: { type: 'string', description: 'Exact instance runId returned by a background sub-Agent launch.' } } };
const SUB_AGENT_TOOLS: GatewayToolDefinition[] = [
  { name: 'cancel_sub_agent', description: 'Cancel one directly owned native or engine-backed child invocation and its descendants using its exact runId. The lead and siblings continue. Retain evidence; do not restart without an explicit user request.', inputSchema: instanceSchema },
  ...(['pause', 'resume', 'wait'] as const).map((action) => ({ name: `${action}_sub_agent`, description: action === 'pause' ? 'Pause one directly owned engine sub-Agent instance after its session is saved. Other instances continue. Existing file changes remain.' : action === 'resume' ? 'Resume a paused instance using its saved engine session and original runId. Inspect interrupted external effects before retrying.' : 'Wait for one directly owned native or engine instance and receive its result. A new instruction to the lead returns early without stopping the child. Paused engine instances wait until resumed.', inputSchema: instanceSchema })),
  { name: 'use_sub_agent_tool', description: 'Take over a directly assigned specialist’s tools yourself without launching its model. Omit toolName to inspect its assigned Skills, executable scripts and tool schemas; then supply an exact toolName and arguments. This does not grant unassigned tools or change saved templates.', inputSchema: { type: 'object', additionalProperties: false, required: ['agentId'], properties: { agentId: { type: 'string' }, toolName: { type: 'string' }, input: {}, skillId: { type: 'string' }, scriptPath: { type: 'string' }, arguments: { type: 'array', items: { type: 'string' } } } } },
  { name: 'run_sub_agent', description: 'Ask one assigned sub-Agent to perform a task with explicit context. Choose the specialist and next task from current evidence. For questions about previous work, answer from existing results first; if needed, pass its runId to ask the original specialist using saved context.', inputSchema: subInvocationSchema },
  { name: 'run_sub_agents', description: 'Run independent assigned sub-Agent tasks concurrently and receive each result. Use a separate call when a task depends on an earlier result.', inputSchema: { type: 'object', additionalProperties: false, required: ['tasks'], properties: { tasks: { type: 'array', minItems: 1, maxItems: 4, items: subInvocationSchema } } } },
];

function assignedSubAgentTools(ids: string[]): GatewayToolDefinition[] {
  const bind = (schema: Record<string, unknown>): Record<string, unknown> => {
    const properties = object(schema.properties);
    return {
      ...schema,
      ...(properties.agentId ? { properties: { ...properties, agentId: { ...object(properties.agentId), enum: ids, description: 'Exact stable id of a directly assigned sub-Agent. Never use its display name.' } } } : {}),
      ...(properties.tasks ? { properties: { ...properties, tasks: { ...object(properties.tasks), items: bind(object(object(properties.tasks).items)) } } } : {}),
    };
  };
  return SUB_AGENT_TOOLS.map((tool) => ({ ...tool, inputSchema: bind(tool.inputSchema) }));
}
const CAPABILITY_TOOL: GatewayToolDefinition = { name: 'use_capability', description: 'Call one configured capability with its declared input ports. A WeChat publish capability also accepts independent article operations in input: {operation:"list"}; {operation:"inspect"|"verify",runId,draftId}; {operation:"render_image",runId,draftId,key,html,width?,height?}; {operation:"revise",runId,draftId,requestKey,title?,imageReplacements?:{imageKey:artifactId}}; {operation:"publish",mode:"draft"|"publish",runId?,draftId?,article?,metadata?,images?,coverImage?,imageReplacements?}. List identifies saved articles; inspect reads their text and images; publish can reuse a recorded article and replace selected images. Only call the operations needed for the user task. Supply {$result: resultRef, path?: "$.field"} anywhere in input to pass a previous result without copying large images or text. To resume a user action, supply resumeCallId from the prior result with the same capabilityId; do not create a fresh publication.', inputSchema: { type: 'object', additionalProperties: false, required: ['capabilityId'], properties: { capabilityId: { type: 'string' }, input: {}, resumeCallId: { type: 'string' } } } };

type InvocationState = { messages?: GatewayAgentMessage[]; resumeId?: string; engineModel?: string | null };
type InvocationDirectory = { requested?: string; inherited?: string };
type RecordedInvocation = AgentRunView & { requestedProjectDirectory: string | null; projectDirectory: string | null };

type AgentSnapshot = StoredAgentDefinitionSnapshot;
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
function required(value: unknown, name: string): string { if (typeof value !== 'string' || !value.trim()) throw new BadRequestException(`${name} is required.`); return value; }

@Injectable()
export class AgentCollaborationService {
  private readonly instances = new Map<string, SubAgentInstance>();
  private readonly leadInboxes = new Map<string, { workspaceId: string; agentId: string; messages: string[]; changed: AbortController }>();

  message(workspaceId: string, executionId: string, agentId: string, message: string, messageId: string) {
    const receiptId = `agent_message:${messageId}`;
    const saved = this.db.select().from(auditLogs).where(eq(auditLogs.id, receiptId)).get();
    if (saved) {
      if (saved.workspaceId !== workspaceId || saved.resource !== executionId || saved.metadata?.agentId !== agentId || saved.metadata?.message !== message) throw new BadRequestException('This messageId belongs to another request.');
      return { status: 'queued' as const, messageId };
    }
    const inbox = this.leadInboxes.get(executionId);
    if (!inbox || inbox.workspaceId !== workspaceId || inbox.agentId !== agentId) throw new NotFoundException('Live owning Agent not found. Child controls require its original execution to remain alive.');
    this.db.insert(auditLogs).values({ id: receiptId, workspaceId, resource: executionId, action: 'agent.message', metadata: { agentId, message } }).run();
    inbox.messages.push(message);
    inbox.changed.abort();
    return { status: 'queued' as const, messageId };
  }

  async controlInstance(workspaceId: string, executionId: string, runId: string, action: 'pause' | 'resume' | 'cancel', parentRunId?: string) {
    if (action === 'cancel') return this.cancelInvocation(workspaceId, executionId, runId, parentRunId);
    const instance = this.instance(workspaceId, executionId, runId, parentRunId);
    if (action === 'pause') await instance.pause();
    else instance.resume();
    return { runId, agentId: instance.agentId, status: instance.status };
  }

  private readonly activeInvocations = new Map<string, { controller: AbortController; done: Promise<void> }>();

  private async cancelInvocation(workspaceId: string, executionId: string, runId: string, parentRunId?: string) {
    const row = this.db.select().from(auditLogs).where(and(eq(auditLogs.id, runId), eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, executionId), eq(auditLogs.action, 'agent.invocation'))).get();
    const run = row?.metadata as AgentRunView | undefined;
    if (!run?.parentRunId || (parentRunId !== undefined && run.parentRunId !== parentRunId)) throw new NotFoundException('Sub-Agent invocation not found.');
    const history = this.db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, executionId), eq(auditLogs.action, 'agent.invocation'))).all();
    const descendants = new Set([runId]);
    let count: number;
    do {
      count = descendants.size;
      for (const row of history) {
        if (typeof row.metadata?.parentRunId === 'string' && descendants.has(row.metadata.parentRunId)) descendants.add(row.id);
      }
    } while (descendants.size !== count);
    const active = [...descendants].flatMap((id) => this.activeInvocations.get(id) ?? []);
    // Abort every live descendant, including those whose parent stopped before this request.
    for (const entry of active) entry.controller.abort(new Error('Sub-Agent cancelled by the user. Inspect saved effects before continuing.'));
    await Promise.all(active.map((entry) => entry.done));
    this.db.transaction((tx) => {
      for (const row of tx.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, executionId), eq(auditLogs.action, 'agent.invocation'))).all()) {
        if (!descendants.has(row.id) || !['running', 'paused', 'waiting_for_input'].includes(String(row.metadata?.status))) continue;
        tx.update(auditLogs).set({ metadata: { ...row.metadata, status: 'cancelled', currentActivity: null, finishedAt: new Date().toISOString() } }).where(eq(auditLogs.id, row.id)).run();
      }
      for (const call of tx.select().from(agentToolCalls).where(and(eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.workspaceId, workspaceId), eq(agentToolCalls.status, 'running'))).all()) {
        if (!descendants.has(String(object(call.input).__agentRunId))) continue;
        tx.update(agentToolCalls).set({ status: 'cancelled', output: call.output || 'Sub-Agent tool cancelled. Inspect saved effects before continuing.', finishedAt: new Date(), resultAppended: true }).where(eq(agentToolCalls.id, call.id)).run();
      }
    });
    const saved = this.db.select().from(auditLogs).where(eq(auditLogs.id, runId)).get()!.metadata as AgentRunView;
    return { runId, agentId: saved.agentId, status: saved.status };
  }

  private instance(workspaceId: string, executionId: string, runId: string, parentRunId?: string) {
    const instance = this.instances.get(runId);
    if (!instance || instance.workspaceId !== workspaceId || instance.executionId !== executionId || (parentRunId !== undefined && instance.parentRunId !== parentRunId)) throw new NotFoundException('Active sub-Agent instance not found.');
    return instance;
  }

  private readonly activeCapabilities = new Set<string>();
  constructor(@Inject(DATABASE) private readonly db: Database, private readonly resources: WorkspaceResourcesService, private readonly invocations: IsolatedAgentInvocationService, private readonly capabilities: AgentCapabilitiesService, private readonly executors?: ProjectExecutorService, private readonly builtinTools?: BuiltinAgentToolsService, private readonly actions?: AgentActionsService, private readonly messageChannel?: ChatMessageChannelService) {}
  private fallbackMessageChannel?: ChatMessageChannelService;
  private get chatMessages() { return this.messageChannel ?? (this.fallbackMessageChannel ??= new ChatMessageChannelService(this.db)); }

  list(workspaceId: string) {
    const catalog = agentFiles(this.db);
    catalog?.refresh(workspaceId);
    const rows = this.db.select().from(agents).where(and(eq(agents.workspaceId, workspaceId), eq(agents.kind, 'custom'))).all();
    const privateIds = new Set(rows.flatMap((agent) => agent.collaboration?.subAgentIds ?? []));
    return rows.filter((agent) => catalog ? catalog.get(agent.id)?.parentId === null : !privateIds.has(agent.id)).map((agent) => ({ id: agent.id, name: agent.name, responsibility: agent.responsibility }));
  }

  captureDefinitions(workspaceId: string, agentId: string): StoredAgentDefinitionSnapshot[] {
    const catalog = agentFiles(this.db);
    catalog?.refresh(workspaceId);
    // Freeze the complete reachable directory before invoking any model or tool.
    const directory = new Map<string, AgentSnapshot>();
    const capture = (id: string, ancestors: string[]) => {
      if (ancestors.includes(id)) throw new BadRequestException('Sub-Agent assignments contain a cycle.');
      if (directory.has(id)) return;
      const agent = this.db.select().from(agents).where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId), eq(agents.kind, 'custom'))).get();
      if (!agent || (catalog && !catalog.get(id))) throw new BadRequestException('The selected Agent must be available in this workspace.');
      const assigned = this.db.select({ id: skills.id, name: skills.name, instructions: skills.instructions, validation: skills.validation }).from(agentSkills).innerJoin(skills, eq(skills.id, agentSkills.skillId)).where(and(eq(agentSkills.agentId, id), eq(skills.workspaceId, workspaceId))).all();
      if (!catalog && assigned.some((skill) => skill.validation !== 'valid')) throw new BadRequestException('An assigned Skill is invalid.');
      const fileEntry = catalog?.get(id);
      directory.set(id, fileEntry ? { agent, skills: fileEntry.skills, serverIds: fileEntry.serverIds } : { agent, skills: assigned.map((skill) => ({ ...skill, files: this.db.select({ path: skillFiles.path, content: skillFiles.content }).from(skillFiles).where(eq(skillFiles.skillId, skill.id)).all() })), serverIds: this.db.select({ id: agentMcpServers.mcpServerId }).from(agentMcpServers).where(eq(agentMcpServers.agentId, id)).all().map((row) => row.id) });
      const snapshot = directory.get(id)!;
      snapshot.mcpServers = snapshot.serverIds.length ? this.db.select({ id: mcpServers.id, name: mcpServers.name, endpoint: mcpServers.endpoint, authSecret: mcpServers.authSecret, allowedTools: mcpServers.allowedToolNames }).from(mcpServers).where(and(eq(mcpServers.workspaceId, workspaceId), inArray(mcpServers.id, snapshot.serverIds))).all() : [];
      for (const child of agent.collaboration?.subAgentIds ?? []) capture(child, [...ancestors, id]);
    };
    this.db.transaction(() => {
      capture(agentId, []);
      if (!this.list(workspaceId).some((agent) => agent.id === agentId)) throw new BadRequestException('Select a top-level Agent. Sub-Agents are private to their owning Agent.');
    });
    return [...directory.values()];
  }

  async run(workspaceId: string, executionId: string, agentId: string, task: unknown, signal: AbortSignal, onTextDelta?: (delta: string) => void | Promise<void>, projectDirectory?: string, rootToolCallId?: string, preferredRootRunId?: string, deliverEngineQuestions = false): Promise<string> {
    const owner = this.db.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.workspaceId, workspaceId))).get();
    if (!owner) throw new NotFoundException('Agent execution not found.');
    const cleaned = normalizeAgentModelMessages(owner.modelMessages);
    if (JSON.stringify(cleaned) !== JSON.stringify(owner.modelMessages)) {
      signal.throwIfAborted();
      const resultRef = `acr_${randomUUID()}`;
      const messages = [{ role: 'user' as const, content: `Original history before recovery repair: resultRef ${resultRef}. Use read_result only when needed.` }, ...cleaned];
      this.db.transaction((tx) => {
        tx.insert(agentCapabilityResults).values({ id: resultRef, executionId, value: { kind: 'conversation-history', messages: owner.modelMessages } }).run();
        tx.update(agentExecutions).set(executionUpdates(executionId, { modelMessages: messages })).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.status, 'running'))).run();
      });
      owner.modelMessages = messages;
    }
    let persistedOwnerState = encodeMessageState(owner.modelMessages);
    const captured = owner.definitionSnapshot ?? this.captureDefinitions(workspaceId, agentId);
    if (!owner.definitionSnapshot) this.db.update(agentExecutions).set({ definitionSnapshot: captured }).where(eq(agentExecutions.id, executionId)).run();
    const directory = new Map(captured.map((snapshot) => [snapshot.agent.id, snapshot]));
    if (!directory.has(agentId)) throw new BadRequestException('The selected Agent is not available in this execution snapshot.');
    const runtimes = (snapshot: AgentSnapshot, ids: string[]) => snapshot.mcpServers
      ? snapshot.mcpServers.filter((server) => ids.includes(server.id) && server.endpoint.trim()).map((server) => ({ id: server.id, name: server.name, endpoint: server.endpoint, ...(server.authSecret ? { authToken: decryptSecret(server.authSecret) } : {}), allowedTools: server.allowedTools }))
      : this.resources.workflowMcpRuntimes(workspaceId, ids);
    const inbox = { workspaceId, agentId, messages: [] as string[], changed: new AbortController() };
    const takeMessages = () => {
      const messages = inbox.messages.splice(0);
      inbox.changed = new AbortController();
      return messages;
    };
    // Wake a waiting lead for a new instruction without interrupting any child.
    const waitForWork = async <T,>(work: Promise<T>): Promise<{ interrupted: true } | { interrupted: false; result: T }> => {
      if (inbox.messages.length) return { interrupted: true };
      const changed = inbox.changed.signal;
      let wake!: () => void;
      const message = new Promise<{ interrupted: true }>((resolve) => { wake = () => resolve({ interrupted: true }); changed.addEventListener('abort', wake, { once: true }); });
      try { return await Promise.race([work.then((result) => ({ interrupted: false as const, result })), message]); }
      finally { changed.removeEventListener('abort', wake); }
    };
    const backgroundWork = new Map<string, { parentRunId: string; agentId: string; work: Promise<unknown> }>();
    let leadMessages: GatewayAgentMessage[] | undefined;
    let remainingCalls = 128;
    const finishReserve = 16;
    const resolve = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(resolve);
      if (!value || typeof value !== 'object') return value;
      const input = object(value);
      if (typeof input.$result === 'string') {
        const row = this.db.select().from(agentCapabilityResults).where(and(eq(agentCapabilityResults.id, input.$result), eq(agentCapabilityResults.executionId, executionId))).get();
        if (!row) throw new BadRequestException('Result reference is unavailable in this execution.');
        if (input.path === undefined) return row.value;
        const found = readWorkflowOutputPath(row.value, required(input.path, 'path'));
        if (!found.exists) throw new BadRequestException('The result path does not exist.');
        return found.value;
      }
      return Object.fromEntries(Object.entries(input).map(([key, item]) => [key, resolve(item)]));
    };
    // Audit records retain the actual invocation tree independently of later Agent edits.
    const invoke = async (id: string, context: unknown, ancestors: string[], parentRunId: string | null = null, overrides: DelegationOverrides = {}, invocationSignal: AbortSignal = signal, instanceRunId?: string, continuationRunId?: string, invocationDirectory: InvocationDirectory = {}): Promise<unknown> => {
      const lastUser = [...owner.displayMessages].reverse().find((message) => message.role === 'user')?.content ?? '';
      const mention = /\[@[^\]\n]+\]\(\/agents\/([^?/)]+)\?runId=(air_[A-Za-z0-9-]+)\)/.exec(lastUser);
      const requestedRunId = parentRunId === null ? preferredRootRunId ?? (mention && decodeURIComponent(mention[1]!) === id ? mention[2] : undefined) : undefined;
      const previousId = continuationRunId ?? (parentRunId === null ? preferredRootRunId : undefined);
      const previous = previousId ? this.db.select().from(auditLogs).where(and(eq(auditLogs.id, previousId), eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, executionId), eq(auditLogs.action, 'agent.invocation'))).get() : undefined;
      const savedRun = previous?.metadata as RecordedInvocation | undefined;
      if (continuationRunId && !savedRun) throw new BadRequestException('The original sub-Agent invocation is unavailable.');
      if (savedRun && (savedRun.agentId !== id || savedRun.parentRunId !== parentRunId)) throw new BadRequestException('Only the owning Agent can continue this exact invocation.');
      if (continuationRunId && !['completed', 'failed', 'cancelled'].includes(savedRun!.status)) throw new BadRequestException('The sub-Agent invocation must settle before a follow-up.');
      const runId = savedRun?.id ?? instanceRunId ?? (requestedRunId && !this.db.select({ id: auditLogs.id }).from(auditLogs).where(eq(auditLogs.id, requestedRunId)).get() ? requestedRunId : `air_${randomUUID()}`);
      const stateId = `${runId}:state`;
      const savedState = this.db.select().from(auditLogs).where(and(eq(auditLogs.id, stateId), eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, executionId), eq(auditLogs.action, 'agent.invocation_state'))).get();
      const state = (savedState?.metadata ?? {}) as InvocationState;
      let modelSelection = parentRunId === null && owner.agentId === id ? owner.capabilitySnapshot?.modelSelection : undefined;
      if (savedRun && savedRun.runtime !== 'native' && !state.resumeId) throw new BadRequestException('The original engine session was not saved; continuation cannot resume its context.');
      if (continuationRunId && savedRun?.runtime === 'native') {
        if (!state.messages?.length) throw new BadRequestException('The original model context was not saved; do not silently start replacement research.');
        state.messages = [...state.messages, { role: 'user', content: JSON.stringify(resolve(context)) }];
      }
      const saveState = () => this.db.insert(auditLogs).values({ id: stateId, workspaceId, action: 'agent.invocation_state', resource: executionId, metadata: state }).onConflictDoUpdate({ target: auditLogs.id, set: { metadata: state } }).run();
      const runtime = directory.get(id)!.agent.runtime;
      const requestedProjectDirectory = invocationDirectory.requested;
      const taskDirectory = requestedProjectDirectory ?? (parentRunId ? savedRun?.projectDirectory : undefined) ?? invocationDirectory.inherited;
      const selectedDirectory = taskDirectory ?? (runtime.kind !== 'native' ? runtime.projectDirectory : undefined);
      const run: RecordedInvocation = { id: runId, executionId, agentId: id, agentName: directory.get(id)?.agent.name ?? id, parentRunId,
        runtime: savedRun?.runtime ?? runtime.kind,
        requestedProjectDirectory: requestedProjectDirectory ?? null, projectDirectory: savedRun?.projectDirectory ?? null,
        ...(savedRun?.model ? { model: savedRun.model } : {}),
        ...(savedRun?.commandExecutionId ? { commandExecutionId: savedRun.commandExecutionId } : {}),
        ...(savedRun?.activities ? { activities: settleRuntimeActivities(savedRun.activities) } : {}),
        task: savedRun?.task ?? invocationTask(context), currentActivity: { phase: 'model' }, status: 'running', usage: savedRun?.usage ?? null, output: '', error: null, createdAt: savedRun?.createdAt ?? new Date().toISOString(), finishedAt: null };
      if (parentRunId === null && rootToolCallId) {
        const call = this.db.select().from(agentToolCalls).where(and(eq(agentToolCalls.id, rootToolCallId), eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.workspaceId, workspaceId))).get();
        if (call) this.db.update(agentToolCalls).set({ input: { ...object(call.input), __agentInvocationId: runId } }).where(eq(agentToolCalls.id, call.id)).run();
      }
      const persist = () => this.db.update(auditLogs).set({ metadata: { ...run, overrides } }).where(eq(auditLogs.id, runId)).run();
      if (previous) persist();
      else this.db.insert(auditLogs).values({ id: runId, workspaceId, action: 'agent.invocation', resource: executionId, metadata: { ...run, overrides } }).run();
      const controller = new AbortController();
      invocationSignal = AbortSignal.any([invocationSignal, controller.signal]);
      let stopped!: () => void;
      this.activeInvocations.set(runId, { controller, done: new Promise<void>((resolve) => { stopped = resolve; }) });
      try {
        invocationSignal.throwIfAborted();
        if (!selectedDirectory && runtime.kind !== 'native') {
          throw new BadRequestException(`An existing projectDirectory is required for Agent ${run.agentName}. Ask the user if the intended directory is unknown, then pass it as projectDirectory.`);
        }
        const execute = async (attemptSignal: AbortSignal) => {
          let workingDirectory: string | undefined;
          if (selectedDirectory) {
            if (!isAbsolute(selectedDirectory)) throw new BadRequestException('An absolute projectDirectory is required.');
            workingDirectory = await realpath(selectedDirectory).catch(() => undefined);
            if (!workingDirectory || !(await stat(workingDirectory)).isDirectory()) throw new BadRequestException('projectDirectory must be an existing directory.');
            if (state.resumeId && savedRun?.projectDirectory && workingDirectory !== savedRun.projectDirectory) {
              throw new BadRequestException('A saved engine session must continue in its original projectDirectory.');
            }
          }
          run.projectDirectory = workingDirectory ?? null;
          persist();
          const activityPrefix = randomUUID();
          if (run.activities) run.activities = settleRuntimeActivities(run.activities);
          return perform(id, context, ancestors, runId, overrides, (usage, cumulative = false, commandExecutionId, model) => {
            if (model) run.model = model;
            if (!usage) {
              if (model) persist();
              if (commandExecutionId && run.commandExecutionId !== commandExecutionId) { run.commandExecutionId = commandExecutionId; persist(); }
              return;
            }
            if (commandExecutionId) run.commandExecutionId = commandExecutionId;
            run.usage = cumulative || !run.usage ? {
              inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens,
              ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
              ...(usage.cacheCreationTokens !== undefined ? { cacheCreationTokens: usage.cacheCreationTokens } : {}),
            } : {
              inputTokens: sumUsage(run.usage.inputTokens, usage.inputTokens),
              outputTokens: sumUsage(run.usage.outputTokens, usage.outputTokens),
              totalTokens: sumUsage(run.usage.totalTokens, usage.totalTokens),
              ...(run.usage.cacheReadTokens !== undefined || usage.cacheReadTokens !== undefined ? { cacheReadTokens: sumUsage(run.usage.cacheReadTokens ?? null, usage.cacheReadTokens ?? null) } : {}),
              ...(run.usage.cacheCreationTokens !== undefined || usage.cacheCreationTokens !== undefined ? { cacheCreationTokens: sumUsage(run.usage.cacheCreationTokens ?? null, usage.cacheCreationTokens ?? null) } : {}),
            };
            persist();
          }, attemptSignal, state, saveState, (activity, output, event) => {
            if (event) {
              run.activities ??= [];
              appendRuntimeActivity(run.activities, event, activityPrefix);
              run.currentActivity = runtimeCurrentActivity(run.activities);
            } else run.currentActivity = activity;
            if (output !== undefined) run.output = output;
            persist();
          }, modelSelection, workingDirectory, taskDirectory ? workingDirectory : undefined);
        };
        let result: unknown;
        if (parentRunId && runtime.kind !== 'native') {
          // Defer execution until the instance has been registered for session callbacks.
          const instance = new SubAgentInstance(workspaceId, executionId, parentRunId, id, runId, invocationSignal, async (attemptSignal) => { await Promise.resolve(); return execute(attemptSignal); }, (status) => { run.status = status; run.currentActivity = status === 'paused' ? null : { phase: 'model' }; persist(); });
          this.instances.set(runId, instance);
          result = await instance.done;
        } else result = await execute(invocationSignal);
        invocationSignal.throwIfAborted();
        if (parentRunId) {
          const content = typeof result === 'string' ? result : JSON.stringify(result);
          const artifactId = `art_${randomUUID()}`;
          const article = object(result).article;
          const body = typeof article === 'string' ? article : content;
          this.db.transaction((tx) => {
            tx.insert(artifacts).values({ id: artifactId, workspaceId, name: run.agentName, format: typeof article === 'string' ? 'markdown' : typeof result === 'string' ? 'text' : 'json', content: body, size: `${Buffer.byteLength(body, 'utf8')} B` }).run();
            tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'agent.artifact', resource: executionId, metadata: { invocationId: runId, artifactId } }).run();
          });
        }
        if (!parentRunId) {
          while (true) {
            const children = [...backgroundWork.values()];
            await waitForWork(Promise.allSettled(children.map((entry) => entry.work)));
            invocationSignal.throwIfAborted();
            if (!inbox.messages.length) {
              if ([...backgroundWork.values()].some((entry) => !children.includes(entry))) continue;
              if (this.leadInboxes.get(executionId) === inbox) this.leadInboxes.delete(executionId);
              break;
            }
            const messages = takeMessages();
            context = { instructionsFromChat: messages };
            if (directory.get(id)!.agent.runtime.kind !== 'native' && !state.resumeId) throw new BadRequestException('The owning engine session was not saved; cannot deliver instructions without starting replacement work.');
            leadMessages = [...(state.messages ?? owner.modelMessages as GatewayAgentMessage[]), { role: 'user', content: JSON.stringify(context) }];
            state.messages = leadMessages;
            saveState();
            modelSelection = currentAgentModelSelection(this.db, workspaceId, id);
            result = await execute(invocationSignal);
          }
        }
        invocationSignal.throwIfAborted();
        run.status = 'completed';
        run.output = typeof result === 'string' ? result : JSON.stringify(result) ?? '';
        return result;
      } catch (error) {
        run.status = invocationSignal.aborted ? 'cancelled' : 'failed';
        run.error = error instanceof Error ? error.message : String(error);
        if (error instanceof DelegationFailure) run.output = error.details.rawOutput;
        throw error;
      } finally {
        run.currentActivity = null; run.finishedAt = new Date().toISOString(); persist();
        this.activeInvocations.delete(runId);
        stopped();
      }
    };
    const perform = async (id: string, context: unknown, ancestors: string[], runId: string, overrides: DelegationOverrides, onUsage: (usage: AgentRunView['usage'], cumulative?: boolean, commandExecutionId?: string, model?: string) => void, parentSignal: AbortSignal, state: InvocationState, saveState: () => unknown, report: (activity: AgentRunView['currentActivity'], output?: string, event?: ProjectExecutorActivity) => void, modelSelection?: StoredAgentModelSelection, workingDirectory?: string, taskDirectory?: string): Promise<unknown> => {
      const signal = overrides.timeoutMs ? AbortSignal.any([parentSignal, AbortSignal.timeout(overrides.timeoutMs)]) : parentSignal;
      signal.throwIfAborted();
      if (remainingCalls <= (ancestors.length ? finishReserve : 0) || ancestors.length >= 8 || ancestors.includes(id)) throw new BadRequestException('Agent collaboration limit reached.');
      remainingCalls -= 1;
      const snapshot = directory.get(id);
      if (!snapshot) throw new BadRequestException('This sub-Agent was not assigned to the task.');
      const { agent } = snapshot;
      const selectAssigned = <T,>(selection: readonly T[] | undefined, assigned: readonly T[]): T[] => {
        if (selection?.some((value) => !assigned.includes(value))) throw new BadRequestException('Invocation overrides may only select assigned tools and Skills.');
        return [...(selection ?? assigned)];
      };
      const selectedSkills = selectAssigned(overrides.skillIds, snapshot.skills.map((skill) => skill.id));
      const invocationSkills = snapshot.skills.filter((skill) => selectedSkills.includes(skill.id));
      const serverIds = selectAssigned(overrides.mcpServerIds, snapshot.serverIds);
      const builtinToolNames = selectAssigned(overrides.builtinToolNames, agent.collaboration?.builtinToolNames ?? []);
      const requiredSkillIds = overrides.requiredSkillIds === undefined ? agent.collaboration?.requiredSkillIds ?? [] : selectAssigned(overrides.requiredSkillIds, selectedSkills);
      const config = { ...agent.collaboration, ...(overrides.outputFormat !== undefined ? { outputFormat: overrides.outputFormat } : {}), ...(overrides.outputContract !== undefined ? { outputContract: overrides.outputContract } : {}), ...(overrides.allowEmptyOutputKeys !== undefined ? { allowEmptyOutputKeys: overrides.allowEmptyOutputKeys } : {}), limits: { ...agent.collaboration?.limits, ...overrides.limits } };
      const instructions = overrides.instructions ?? agent.systemPrompt;
      if (config.outputFormat === 'text') { config.outputContract = []; config.allowEmptyOutputKeys = []; }
      const selection = modelSelection ?? agentModelSelection(agent);
      if (agent.runtime.kind === 'antigravity') requireAntigravityModel(selection.model || null, selection.providerId, selection.publicModels);
      let models = selection.publicModels ?? [];
      if (selection.providerId) {
        const runtime = await this.resources.providerRuntime({} as Request, 'personal', selection.providerId, selection.model);
        models = [`${runtime.provider.gatewayProviderName}/${runtime.model}`];
      }
      if (overrides.model) {
        if (!models.includes(overrides.model)) throw new BadRequestException('The requested model is not assigned to this specialist.');
        models = [overrides.model];
      }
      const validateOutput = (text: string): unknown => {
        try {
          if (config.outputFormat !== 'json') return text;
          const value: unknown = JSON.parse(text.trim().replace(/^```(?:json)?\s*\n|\n?```$/g, ''));
          assertWorkflowAgentOutputContract(value, config.outputContract, config.allowEmptyOutputKeys);
          return value;
        } catch (error) {
          let partialResult: unknown;
          try { partialResult = JSON.parse(text.trim().replace(/^```(?:json)?\s*\n|\n?```$/g, '')); } catch { /* Preserve unparseable text below. */ }
          throw new DelegationFailure({ kind: 'output_contract', rawOutput: text, partialResult, skillCalls: [], toolCalls: [] }, error);
        }
      };
      const children = config?.subAgentIds ?? [];
      const capabilityList = config?.capabilities ?? [];
      const skillCalls: SkillScriptCallRecord[] = [];
      const requiredSkills = requiredSkillIds;
      const privateTools = config?.privateTools ?? [];
      const canReadTaskEvidence = !!owner.conversationId && ancestors.length === 0;
      const tools = [REPORT_BACKGROUND_TASK_TOOL, ...RESULT_TOOLS, ...(canReadTaskEvidence ? [READ_TASK_EVIDENCE] : []), ...privateTools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), ...(children.length ? assignedSubAgentTools(children) : []), ...(capabilityList.length ? [CAPABILITY_TOOL] : [])];
      if (requiredSkills.some((skillId) => !invocationSkills.some((skill) => skill.id === skillId))) throw new BadRequestException('A required Skill is not assigned to this Agent.');
      let text: string;
      signal.throwIfAborted();
      let rawOutput = '';
      let checkpoint: GatewayAgentMessage[] = [];
      const toolActivities: unknown[] = [];
      const evidence = () => [...toolActivities, ... this.db.select().from(agentToolCalls).where(eq(agentToolCalls.executionId, executionId)).all().filter((call) => object(call.input).__agentRunId === runId).map((call) => ({ callId: call.id, toolName: call.mcpToolName, status: call.status, output: call.output, commandExecutionId: call.commandExecutionId }))];
      let lastOutputAt = 0;
      const thinking = () => report({ phase: 'model' });
      const bridgeLifetime = new AbortController();
      const toolSignal = AbortSignal.any([signal, bridgeLifetime.signal]);
      const delivery = this.chatMessages.forTurn({ workspaceId, executionId, agentName: agent.name }, toolSignal);
      const executeManagedTool = async (call: { toolName: string; input: unknown; toolCallId?: string }): Promise<string> => {
          signal.throwIfAborted();
          if (call.toolName === REPORT_BACKGROUND_TASK_TOOL.name) return delivery.execute(call.input);
          report({ phase: 'tool', toolName: call.toolName });
          const privateTool = privateTools.find((item) => item.name === call.toolName);
          const privateHandler = privateTool?.handler;
          const originalInput = object(call.input);
          const input = privateHandler?.kind === 'capability'
            ? { capabilityId: privateHandler.capabilityId, input: originalInput.input, resumeCallId: originalInput.resumeCallId }
            : originalInput;
          const callId = `atc_${randomUUID()}`;
          this.db.insert(agentToolCalls).values({ id: callId, executionId, workspaceId, agentId: owner.agentId, toolCallId: call.toolCallId ?? callId, toolName: 'builtin', mcpToolName: call.toolName, input: { ...input, __agentRunId: runId, __toolAgentId: id }, workingDirectory: '', status: 'running', resultAppended: true }).run();
          try {
            let output: unknown;
            if (call.toolName === READ_TASK_EVIDENCE.name && canReadTaskEvidence) {
              output = readTaskEvidence(this.db, workspaceId, owner.conversationId!, required(input.executionId, 'executionId'));
            } else if (call.toolName === 'read_result') {
              output = resolve({ $result: required(input.resultRef, 'resultRef'), ...(input.path !== undefined ? { path: input.path } : {}) });
              if (input.offset !== undefined || input.maxChars !== undefined) {
                const offset = input.offset ?? 0;
                const maxChars = input.maxChars ?? 12000;
                if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || typeof maxChars !== 'number' || !Number.isInteger(maxChars) || maxChars < 1 || maxChars > 12000) throw new BadRequestException('Invalid result page.');
                const text = typeof output === 'string' ? output : JSON.stringify(output);
                output = { text: text.slice(offset, offset + maxChars), totalChars: text.length, nextOffset: offset + maxChars < text.length ? offset + maxChars : null };
              }
            } else if (call.toolName === 'store_result') {
              if (!Object.hasOwn(input, 'value')) throw new BadRequestException('value is required.');
              output = resolve(input.value);
            } else if (call.toolName === 'use_sub_agent_tool') {
              const childId = required(input.agentId, 'agentId');
              if (!children.includes(childId)) throw new BadRequestException(`This sub-Agent is not assigned to its parent. Use an exact assigned agentId, not a name. Available ids: ${JSON.stringify(children)}.`);
              const child = directory.get(childId)!;
              const childDirectory = workingDirectory ?? (child.agent.runtime.kind !== 'native' ? child.agent.runtime.projectDirectory : undefined);
              const childTools = child.agent.collaboration?.builtinToolNames ?? [];
              if (childTools.length && !childDirectory) throw new BadRequestException('An existing projectDirectory is required for specialist built-in tools.');
              if (input.arguments !== undefined && (!Array.isArray(input.arguments) || !input.arguments.every((value) => typeof value === 'string'))) throw new BadRequestException('arguments must be a string array.');
              output = await this.invocations.executeAssignedTool({
                workspaceId, publicModelId: [], systemPrompt: '', context: null, skills: child.skills,
                mcpRuntimes: await runtimes(child, child.serverIds),
                builtinToolNames: childTools, projectDirectory: childDirectory, signal,
                onSkillScript: (activity) => {
                  skillCalls.push(activity);
                  this.db.update(agentToolCalls).set({ commandExecutionId: activity.commandExecutionId, exitCode: activity.exitCode }).where(eq(agentToolCalls.id, callId)).run();
                },
                onBuiltinTool: (activity) => { this.db.update(agentToolCalls).set({ commandExecutionId: activity.commandExecutionId, exitCode: activity.exitCode }).where(eq(agentToolCalls.id, callId)).run(); },
              }, input.toolName === undefined ? undefined : { toolCallId: callId, toolName: required(input.toolName, 'toolName'), input: resolve(input.input), skillId: input.skillId as string | undefined, scriptPath: input.scriptPath as string | undefined, arguments: input.arguments as string[] | undefined });
            } else if (privateHandler?.kind === 'command') {
              if (!this.builtinTools) throw new BadRequestException('Private command tools are unavailable.');
              const command = await this.builtinTools.start('bash', { command: privateToolCommand(privateHandler.command, resolve(input)) }, { cwd: privateHandler.workingDirectory });
              this.db.update(agentToolCalls).set({ commandExecutionId: command.id, workingDirectory: privateHandler.workingDirectory }).where(eq(agentToolCalls.id, callId)).run();
              const cancel = () => { void this.builtinTools!.cancel(command.id).catch(() => {}); };
              signal.addEventListener('abort', cancel, { once: true });
              try {
                if (signal.aborted) cancel();
                const completed = await this.builtinTools.wait(command.id);
                signal.throwIfAborted();
                this.db.update(agentToolCalls).set({ exitCode: completed.execution.exitCode }).where(eq(agentToolCalls.id, callId)).run();
                if (completed.execution.exitCode !== 0) throw new Error(`Private tool exited with code ${completed.execution.exitCode}: ${completed.output}`);
                output = completed.output;
              } finally { signal.removeEventListener('abort', cancel); }
            } else if (call.toolName === 'pause_sub_agent' || call.toolName === 'resume_sub_agent' || call.toolName === 'cancel_sub_agent') {
              const controlledRunId = required(input.runId, 'runId');
              // After the lead is resumed its local work map is empty and its root runId may differ; the execution-scoped checks still bind the child to this execution.
              output = await this.controlInstance(workspaceId, executionId, controlledRunId, call.toolName === 'pause_sub_agent' ? 'pause' : call.toolName === 'resume_sub_agent' ? 'resume' : 'cancel', backgroundWork.has(controlledRunId) ? runId : undefined);
            } else if (call.toolName === 'wait_sub_agent') {
              const childRunId = required(input.runId, 'runId');
              const child = backgroundWork.get(childRunId);
              if (child && child.parentRunId !== runId) throw new NotFoundException('Directly owned sub-Agent invocation not found.');
              if (!child) {
                // The lead was resumed after an interruption, so its in-memory work map is gone. Recover from the persisted invocation.
                const recorded = () => this.db.select().from(auditLogs).where(and(eq(auditLogs.id, childRunId), eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, executionId), eq(auditLogs.action, 'agent.invocation'))).get()?.metadata as AgentRunView | undefined;
                const first = recorded();
                if (!first?.parentRunId) throw new NotFoundException('Directly owned sub-Agent invocation not found.');
                const live = this.activeInvocations.get(childRunId);
                const settled = live ? await waitForWork(live.done) : { interrupted: false as const };
                if (settled.interrupted) {
                  output = { runId: childRunId, status: 'waiting', message: 'New instructions from Chat; the child continues unchanged. Handle the instructions, then wait again.' };
                } else {
                  const saved = recorded() ?? first;
                  output = saved.status === 'completed' ? { runId: childRunId, agentId: saved.agentId, status: 'completed', result: saved.output }
                    : saved.status === 'failed' || saved.status === 'cancelled' ? { runId: childRunId, agentId: saved.agentId, status: saved.status, error: saved.error ?? 'Sub-Agent did not complete.', ...(saved.output ? { rawOutput: saved.output } : {}) }
                    : { runId: childRunId, agentId: saved.agentId, status: saved.status, recovered: true, message: 'The sub-Agent is not live in this process. Call run_sub_agent with this runId to continue its saved session.' };
                }
              } else {
                const settled = ancestors.length === 0 ? await waitForWork(child.work) : { interrupted: false as const, result: await child.work };
                output = settled.interrupted ? { runId: childRunId, status: 'waiting', message: 'New instructions from Chat; the child continues unchanged. Handle the instructions, then wait again.' } : { runId: childRunId, agentId: child.agentId, status: 'completed', result: settled.result };
              }
            } else if (call.toolName === 'run_sub_agent' || call.toolName === 'run_sub_agents') {
              // The user's images reach every sub-Agent through the paths listed in this Agent's own task.
              const inheritedImages = attachmentImagesInTask(context);
              const tasks = call.toolName === 'run_sub_agent' ? [input] : input.tasks;
              if (!Array.isArray(tasks) || !tasks.length || tasks.length > 4) throw new BadRequestException('Provide one to four sub-Agent tasks.');
              const values = await Promise.all(tasks.map(async (item: unknown) => {
                const request = object(item);
                const child = typeof request.agentId === 'string' ? request.agentId : '';
                let childRunId: string | undefined;
                try {
                  required(child, 'agentId');
                  if (!children.includes(child)) throw new BadRequestException(`This sub-Agent is not assigned to its parent. Use an exact assigned agentId, not a name. Available ids: ${JSON.stringify(children)}.`);
                  if (request.background !== undefined && typeof request.background !== 'boolean') throw new BadRequestException('background must be a boolean.');
                  const followUpRunId = request.runId === undefined ? undefined : required(request.runId, 'runId');
                  childRunId = followUpRunId ?? `air_${randomUUID()}`;
                  const previousInvocation = this.activeInvocations.get(childRunId);
                  const childDirectory = request.projectDirectory === undefined ? undefined : required(request.projectDirectory, 'projectDirectory');
                  const work = invoke(child, typeof request.task === 'string' ? appendAttachmentBlock(request.task, inheritedImages) : request.task, [...ancestors, id], runId, delegationOverrides(request.overrides), signal, childRunId, followUpRunId, { requested: childDirectory, inherited: taskDirectory });
                  // Rejected continuations must not replace the original live child's work.
                  if (this.activeInvocations.get(childRunId) === previousInvocation) await work;
                  backgroundWork.set(childRunId, { parentRunId: runId, agentId: child, work });
                  void work.catch(() => {});
                  if (request.background === true) {
                    return { agentId: child, runId: childRunId, status: 'running', background: true };
                  }
                  const settled = ancestors.length === 0 ? await waitForWork(work) : { interrupted: false as const, result: await work };
                  return settled.interrupted ? { agentId: child, runId: childRunId, status: 'running', background: true } : { agentId: child, runId: childRunId, status: 'completed', result: settled.result }; }
                catch (error) {
                  if (signal.aborted) throw error;
                  const cancelled = childRunId && this.db.select().from(auditLogs).where(eq(auditLogs.id, childRunId)).get()?.metadata?.status === 'cancelled';
                  return { agentId: child, ...(childRunId ? { runId: childRunId } : {}), status: cancelled ? 'cancelled' : 'failed', error: error instanceof Error ? error.message : 'Sub-Agent failed.', ...(error instanceof DelegationFailure ? error.details : { kind: 'execution' }), recovery: cancelled ? 'The user stopped this invocation. Retain its evidence and do not restart it unless the user explicitly asks.' : 'Reuse available output and evidence; repair, adjust this invocation or take over. Do not repeat uncertain external operations.' };
                }
              }));
              output = call.toolName === 'run_sub_agent' ? values[0] : values;
            } else if (call.toolName === 'use_capability' || privateHandler?.kind === 'capability') {
              const capability = capabilityList.find((item) => item.id === input.capabilityId);
              if (!capability) throw new BadRequestException('This capability is not assigned to the Agent.');
              let operationId = callId;
              let args = resolve(input.input);
              if (input.resumeCallId !== undefined) {
                const previous = this.db.select().from(agentToolCalls).where(and(eq(agentToolCalls.id, required(input.resumeCallId, 'resumeCallId')), eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.mcpToolName, call.toolName), eq(agentToolCalls.status, 'completed'))).get();
                if (!previous || object(previous.input).capabilityId !== capability.id || (privateTool && object(previous.input).__toolAgentId !== id)) throw new BadRequestException('The capability operation cannot be resumed.');
                const action = this.db.select().from(agentPendingActions).where(and(eq(agentPendingActions.runId, executionId), eq(agentPendingActions.nodeRunId, previous.id))).get();
                if (!action || action.status === 'cancelled') throw new BadRequestException('This capability has no resumable user action.');
                operationId = previous.id;
                args = resolve(object(previous.input).input);
              }
              const operationKey = `${executionId}:${operationId}`;
              if (this.activeCapabilities.has(operationKey)) throw new BadRequestException('This capability operation is already running.');
              this.activeCapabilities.add(operationKey);
              try { output = await this.capabilities.execute(workspaceId, executionId, operationId, capability, args, signal); }
              finally { this.activeCapabilities.delete(operationKey); }
              if (object(output).status === 'waiting_for_input') {
                const action = object(object(output).pendingAction);
                if (!this.actions) throw new Error('Agent action delivery is unavailable.');
                const delivery = await this.actions.save(workspaceId, executionId, operationId, action as unknown as Parameters<AgentActionsService['save']>[3]);
                output = { status: 'waiting_for_input', callId: operationId, actionId: action.id, title: action.title, description: action.description, expiresAt: delivery.expiresAt, qrCode: delivery.qrCode, qrImage: delivery.qrImage, channelDelivery: delivery.channelDelivery, scanUrl: delivery.scanUrl, markdown: delivery.markdown };
              }
            } else throw new BadRequestException('Unavailable Agent tool.');
            signal.throwIfAborted();
            const resultRef = `acr_${randomUUID()}`;
            const safe = JSON.stringify({ ...(ancestors.length === 0 && inbox.messages.length ? { instructionsFromChat: takeMessages() } : {}), ...(object(output).status === 'failed' ? { status: 'failed' } : {}), callId, resultRef, result: preview(output), budget: { remainingCalls, finishReserve, delegationAvailable: remainingCalls > finishReserve } });
            this.db.transaction((tx) => {
              tx.insert(agentCapabilityResults).values({ id: resultRef, executionId, value: output ?? null }).run();
              tx.update(agentToolCalls).set({ status: 'completed', output: safe, finishedAt: new Date() }).where(eq(agentToolCalls.id, callId)).run();
            });
            return safe;
          } catch (error) {
            const saved = signal.aborted ? this.db.select({ output: agentToolCalls.output }).from(agentToolCalls).where(eq(agentToolCalls.id, callId)).get()?.output : undefined;
            this.db.update(agentToolCalls).set({ status: signal.aborted ? 'cancelled' : 'failed', output: saved || (error instanceof Error ? error.message : 'Agent tool failed.'), finishedAt: new Date() }).where(eq(agentToolCalls.id, callId)).run();
            if (signal.aborted) throw error;
            return JSON.stringify({ status: 'failed', callId, error: error instanceof Error ? error.message : 'Agent tool failed.' });
          } finally { thinking(); }
      };
      const systemPrompt = [instructions, chatDeliveryPolicy(invocationSkills), TASK_OWNERSHIP_PROMPT, children.length ? SUB_AGENT_DIRECTORY_POLICY : '', `Effective output requirements: ${JSON.stringify({ outputFormat: config.outputFormat ?? 'text', outputContract: config.outputContract ?? [], allowEmptyOutputKeys: config.allowEmptyOutputKeys ?? [], requiredSkillIds: requiredSkills })}. These are the authoritative requirements for this invocation.`, privateTools.length ? 'Private tools belong only to this Agent. Capability tools accept {input: <capability arguments>, resumeCallId?: <previous callId>}; command tools receive their arguments as base64 JSON in WORKLITE_TOOL_INPUT_BASE64. Use actual tool results as evidence.' : '', children.length ? `Assigned sub-Agents: ${JSON.stringify(children.map((child) => ({ id: child, name: directory.get(child)!.agent.name, responsibility: directory.get(child)!.agent.responsibility, instructions: directory.get(child)!.agent.systemPrompt, outputFormat: directory.get(child)!.agent.collaboration?.outputFormat ?? 'text', outputContract: directory.get(child)!.agent.collaboration?.outputContract ?? [], allowEmptyOutputKeys: directory.get(child)!.agent.collaboration?.allowEmptyOutputKeys ?? [], requiredSkillIds: directory.get(child)!.agent.collaboration?.requiredSkillIds ?? [], models: directory.get(child)!.agent.collaboration?.publicModels ?? [], limits: directory.get(child)!.agent.collaboration?.limits, skills: directory.get(child)!.skills.map((skill) => ({ id: skill.id, name: skill.name })), mcpServerIds: directory.get(child)!.serverIds, builtinToolNames: directory.get(child)!.agent.collaboration?.builtinToolNames ?? [] })))}` : '', capabilityList.length ? `Available capabilities (input ports describe the tool input; saved config is applied automatically; WeChat publishing capabilities also accept input.operation list, inspect, render_image, revise, verify or publish with runId/draftId and operation-specific fields, independently of any pipeline): ${JSON.stringify(capabilityList.map((item) => ({ ...item, inputPorts: resolveWorkflowNodeCapability(item.type, item.typeVersion)?.inputs })))}` : '', 'Select each next action from actual results. A waiting_for_input result is not success: if channelDelivery is queued, the QR image and scanUrl are already queued to the originating conversation; otherwise deliver its markdown (QR attachment and scanUrl) verbatim and state expiresAt. Do not wait for the user inside a model loop or resend a queued QR. Keep its callId, and resume that exact operation after the user completes it. Do not repeat a failed or uncertain publication automatically.'].filter(Boolean).join('\n\n');
      if (agent.runtime.kind !== 'native') {
        if (!workingDirectory) throw new BadRequestException(`An existing projectDirectory is required for Agent ${agent.name}.`);
        if (!this.executors) throw new BadRequestException('The execution engine is unavailable.');
        const model = models[0] || selection.model || null;
        const previousModel = state.engineModel === undefined ? (agent.providerId || agent.collaboration?.publicModels?.[0] || agent.model) : state.engineModel;
        if (state.resumeId && previousModel && !model) throw new BadRequestException('Configure an explicit model to continue this engine session.');
        if (models.length && !isGatewayPublicModel(models[0])) throw new BadRequestException('The selected Gateway model must use the provider/model format.');
        if (model && isGatewayPublicModel(model)) await this.executors.requireModel(workspaceId, agent.runtime.kind, model);
        const launch = await this.executors.captureLaunch(agent.runtime.kind, model);
        const instance = this.instances.get(runId);
        const resumeId = instance?.resumeId ?? state.resumeId;
        const bridge = tools.length ? await openChatRuntimeMcp({ definitions: tools, execute: async (name, input) => {
          const definition = tools.find((tool) => tool.name === name);
          if (!definition || platformInputIssues(input, definition.inputSchema).length) throw new BadRequestException('Invalid assigned Agent tool input.');
          if (remainingCalls <= (ancestors.length ? finishReserve : 0)) throw new BadRequestException('Shared Agent task budget reached.');
          remainingCalls -= 1;
          return executeManagedTool({ toolName: name, input });
        } }, async () => { throw new BadRequestException('Return missing information to the owning Chat conversation.'); }) : undefined;
        try {
        signal.throwIfAborted();
        const input = instance?.resumeId
          ? 'Continue the interrupted task from the saved session. Inspect the current files and tool evidence before retrying any interrupted action; do not repeat uncertain external effects.'
          : JSON.stringify(resolve(context));
        const direction = resumeId && ancestors.length === 0
          ? `Continue the saved session. Treat prior exchanges as context only, follow the latest direction, and inspect saved effects before repeating any action.\n${input}`
          : input;
        const acceptsDeliveredResult = config.outputFormat !== 'json';
        const result = await this.executors.execute({ owner: 'agent', workspaceId, hasDeliveredResult: acceptsDeliveredResult ? delivery.hasDeliveredResult : undefined,
          onQuestion: ancestors.length === 0 && deliverEngineQuestions ? delivery.ask : undefined, model, modelParameters: selection.modelParametersByModel?.[model ?? ''] ?? selection.modelParameters, launch,
          runtimeSession: { resumeId, onSession: async (sessionId: string) => {
            if (resumeId && resumeId !== sessionId) throw new BadRequestException('The backend returned a different session. Continuation stopped.');
            state.resumeId = sessionId;
            state.engineModel = model;
            saveState();
            if (instance) instance.resumeId = sessionId;
            if (model) onUsage(null, false, undefined, model);
          } }, projectDirectory: workingDirectory, systemPrompt: `${systemPrompt}\n\nUse the worklite_agent_tools MCP server for assigned sub-Agents and capabilities. Native sub-Agent tools do not grant access to other WorkLite Agents.`, input: direction, skills: invocationSkills, mcpServers: [...await runtimes(snapshot, serverIds), ...(bridge ? [{ ...bridge.runtime, id: 'agent_tools', name: 'Assigned Agent tools' }] : [])], signal, correlation: { surface: 'agent', agentRunId: runId, agentExecutionId: executionId }, approvalPolicy: agent.runtime.approvalPolicy ?? 'auto', onTextDelta: ancestors.length === 0 ? onTextDelta : undefined,
          // Bind the command as soon as Codex starts, including failures before any
          // usage arrives. Later cumulative snapshots replace this invocation's usage.
          onEvent: (event) => {
            if (event.usage || event.commandExecutionId) onUsage(event.usage ?? null, agent.runtime.kind !== 'antigravity', event.commandExecutionId);
            if (!event.usage) report(undefined, undefined, event);
          } });
        signal.throwIfAborted();
        return validateOutput(acceptsDeliveredResult && !result.trim() ? delivery.deliveredResultText() : result);
        } finally {
          bridgeLifetime.abort(new Error('Owning Agent runtime turn ended.'));
          await bridge?.close();
        }
      }
      if (builtinToolNames.length > 0 && !workingDirectory) throw new BadRequestException(`An existing projectDirectory is required for Agent ${agent.name}.`);
      if (!models.length) throw new BadRequestException(`Configure a model for Agent ${agent.name}.`);
      signal.throwIfAborted();
      try { text = await this.invocations.execute({
        onContextCheckpoint: async (checkpoint) => {
          signal.throwIfAborted();
          const resultRef = `acr_${randomUUID()}`;
          this.db.insert(agentCapabilityResults).values({ id: resultRef, executionId, value: { kind: 'task-checkpoint', runId, ...checkpoint } }).run();
          return resultRef;
        },
        initialMessages: ancestors.length === 0 && owner.agentId === id ? leadMessages ?? (owner.modelMessages.length ? owner.modelMessages as GatewayAgentMessage[] : state.messages) : state.messages,
        onMessages: (messages) => {
          signal.throwIfAborted();
          checkpoint = messages;
          state.messages = messages;
          saveState();
          if (ancestors.length === 0 && owner.agentId === id) {
            const patch = patchExecutionMessages(persistedOwnerState, messages);
            if (patch.changed) {
              const updated = this.db.update(agentExecutions).set({ modelMessages: patch.value, updatedAt: new Date() }).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.status, 'running'))).run();
              if (updated.changes) persistedOwnerState = patch.encoded;
            }
          }
        },
        beforeToolCall: (call) => {
          if (remainingCalls <= (ancestors.length ? finishReserve : 0)) return 'Shared task budget reserve reached. Do not start more work. Return existing results and missing evidence to the lead, who can take over and finish delivery.';
          remainingCalls -= 1;
          report({ phase: 'tool', toolName: call.toolName });
          return undefined;
        },
        workspaceId, publicModelId: models, modelParameters: selection.modelParameters, modelParametersByModel: selection.modelParametersByModel, context: workingDirectory ? { task: resolve(context), projectDirectory: workingDirectory } : resolve(context), skills: invocationSkills,
        mcpRuntimes: await runtimes(snapshot, serverIds), builtinToolNames, projectDirectory: workingDirectory, signal,
        systemPrompt,
        managedTools: tools, jsonOutput: config?.outputFormat === 'json', limits: { maxToolRounds: ancestors.length ? 20 : 40, maxToolCalls: ancestors.length ? 32 : 64, ...config.limits, budgetReminderAtRound: Math.max(1, Math.floor((config.limits.maxToolRounds ?? (ancestors.length ? 20 : 40)) * 0.7)) }, correlation: { surface: 'agent', agentRunId: runId, agentExecutionId: executionId },
        onTextDelta: async (delta) => {
          rawOutput += delta;
          if (Date.now() - lastOutputAt >= 1000) { report({ phase: 'model' }, rawOutput); lastOutputAt = Date.now(); }
          if (ancestors.length === 0) await onTextDelta?.(delta);
        },
        onModelRound: (round) => { thinking(); onUsage(round.usage ?? null, false, undefined, round.model); },
        onSkillScript: (call) => { skillCalls.push(call); thinking(); },
        onMcpCall: (activity) => { toolActivities.push(activity); thinking(); },
        onBuiltinTool: (activity) => { toolActivities.push(activity); thinking(); },
        executeManagedTool,
      }); } catch (error) {
        report(undefined, rawOutput);
        if (parentSignal.aborted) throw error;
        const output = typeof object(error).output === 'string' ? object(error).output as string : rawOutput;
        throw new DelegationFailure({ kind: 'execution', rawOutput: output, partialResult: { messages: checkpoint }, skillCalls, toolCalls: evidence() }, workflowAgentFailure(error));
      }
      signal.throwIfAborted();
      try {
        assertRequiredSkillScriptCalls(requiredSkills, skillCalls);
        return validateOutput(text);
      } catch (error) {
        if (error instanceof DelegationFailure) throw new DelegationFailure({ ...error.details, skillCalls, toolCalls: evidence() }, error);
        throw new DelegationFailure({ kind: 'execution', rawOutput: text, skillCalls, toolCalls: evidence() }, error);
      }
    };
    const lifetime = new AbortController();
    const executionSignal = AbortSignal.any([signal, lifetime.signal]);
    this.leadInboxes.set(executionId, inbox);
    try {
      const result = await invoke(agentId, task, [], null, {}, executionSignal, undefined, undefined, { requested: projectDirectory, inherited: owner.projectDirectory ?? undefined });
      // A launch receipt cannot finish a task while its background specialists are active.
      await Promise.allSettled([...backgroundWork.values()].map((entry) => entry.work));
      return typeof result === 'string' ? result : JSON.stringify(result);
    } finally {
      if (this.leadInboxes.get(executionId) === inbox) this.leadInboxes.delete(executionId);
      lifetime.abort(new Error('Owning Agent execution ended.'));
      await Promise.allSettled([...backgroundWork.values()].map((entry) => entry.work));
      const owned = [...this.instances.values()].filter((instance) => instance.executionId === executionId && instance.workspaceId === workspaceId);
      await Promise.allSettled(owned.map((instance) => instance.done));
      for (const instance of owned) this.instances.delete(instance.runId);
    }
  }
}

function preview(value: unknown): unknown {
  if (typeof value === 'string' && value.length > 12000) return `${value.slice(0, 12000)}… [Use read_result with path, offset and maxChars for the complete value.]`;
  if (Array.isArray(value)) return value.map(preview);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === 'b64Json' || key === 'qrCode' ? '[stored in resultRef]' : preview(item)]));
}

function sumUsage(a: number | null, b: number | null): number | null { return a === null || b === null ? null : a + b; }

function invocationTask(context: unknown): string {
  if (typeof context === 'string') return context;
  const value = object(context);
  if (Array.isArray(value.conversation)) {
    const message = [...value.conversation].reverse().find((item) => object(item).role === 'user');
    if (typeof object(message).content === 'string') return object(message).content as string;
  }
  return JSON.stringify(context) ?? '';
}
