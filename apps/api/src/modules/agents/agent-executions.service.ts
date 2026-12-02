import { ANSWER_BACKGROUND_QUESTION, ChatInvestigationService, INVESTIGATE_CHAT, READ_BACKGROUND_PROGRESS, SET_BACKGROUND_REPORTING } from './chat-investigation.service';
import { backgroundChatQuestions, compactChatBackgroundProgress, readChatBackgroundProgress, readPreviousAgentProgress, findChatBackgroundTask, restartedChatAgentBackgroundExecutions, transferredChatAgentFailures } from './chat-background-tasks';
import { listChatCoders, transferChatCoder } from './chat-coders';
import type { ChatBackgroundTask, TransferChatCoderRequest } from '@worklite/contracts';
import { chatChannelManager } from '../connections/chat-channel-manager';
import { assertConversationActive, conversationState } from './chat-conversation-lifecycle';
import { deliverChatTaskResult, queueChatTaskNotice, setBackgroundReporting } from './chat-task-notice';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { chatReplyPolicy, chatDeliveryPolicy } from './chat-delivery-policy';
import { taskProgressLine, type ChatProgressReport, ASK_QUESTION_TOOL, REPORT_BACKGROUND_TASK_TOOL, chatAttachmentImagePattern } from '@worklite/contracts';
import { openChatRuntimeMcp } from './chat-runtime-mcp';
import type { ModelParameters } from '@worklite/contracts';
import { LOAD_CHAT_TOOL, READ_CHAT_SKILL, chatPlatformToolModules, chatToolHistory, chatToolLoader, chatToolLoadName, chatToolLoadResult, chatWorkspaceSkillTool } from './native-chat-tools';
import { WEB_SEARCH_TOOL, searchWeb } from '../web-search/tavily-search';
import { EXEC_COMMAND_TOOL, runChatExec } from './chat-exec';
import { encodeMessageState, patchExecutionMessages, appendExecutionMessages, executionUpdates, agentExecutionColumns, displayMessagesColumn, platformArgumentsHash, agentCapabilityResults, agentExecutionEvents, agentExecutions, chatConversationSessions, chatConfigurations, workspaces, agents, agentSkills, agentMcpServers, mcpServers, agentRuntimeSessions, agentRuntimeRuns, agentRuntimeEvents, agentSubSessions, agentToolCalls, auditLogs, chatSubmissions, chatTaskProgress, scheduledAgentTasks, skillFiles, skills, type Database, type AgentDispatchReceipt, type StoredAgentDisplayMessage, type StoredAgentModelMessage, insertAgentToolResults, normalizeAgentModelMessages } from '@worklite/db';

import { StreamBatch } from '../../infrastructure/stream-batch';

import { localImageToolOutput } from './local-image-tool-result';
import { agentFiles } from './agent-file-store';

import { platformFailure, platformInputIssues, platformContractHash, scriptFailure, type PlatformFailure } from './platform-failure';
import { NativeAgentLoop } from './native-agent-loop';
import { nativeToolPolicy } from './native-tool-policy';
import { appendRuntimeActivity, runtimeCurrentActivity } from './agent-runtime-activity';
import { agentInvocationDisplays } from './agent-invocation-display';
import { prepareBgTaskDirectory } from './bg-task-directory';
import { StatusPanelsService } from '../status-panels/status-panels.service';
import { resolveBgTaskKind, runNonAgentBgTask } from './bg-task-kinds';
import { nextCronRun, normalizeScheduleRule, type CronRule } from './schedule-rule';
import { activeChatBackgroundExecutionIds, chatConversationStatus } from './chat-conversation-status';
import { AgentCollaborationService, CHAT_AGENT_TOOLS } from './agent-collaboration.service';
import { assertRuntimeAdmission } from '../../infrastructure/runtime-upgrade-state';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, lt, ne, or, sql } from 'drizzle-orm';
import type { Request } from 'express';
import type { AgentExecutionEvent, AgentExecutionEventData, AgentExecutionPhase, AgentRunActivityView, AgentExecutionView, AgentToolCallView, AnswerAgentQuestionRequest, ContinueAgentExecutionRequest, CreateAgentExecutionRequest, ModelProviderProtocol, WorkflowNodeActivityDetail, WorkliteScriptResult } from '@worklite/contracts';
import { agentTaskDisplayText, CHAT_TURN_NOTIFICATION_DEFAULT_SOUND, LOCAL_CLAUDE_PROXY_TOOLS, WORKLITE_PROTECTED_SKILL_NAMES } from '@worklite/contracts';

import { createModelGateway, dispatchedToolCall, estimateModelCost, ModelGatewayError, type GatewayAgentMessage, type GatewayToolDefinition, type GatewayToolResultOutput, type ModelUsage } from '@worklite/model-gateway';
import type { AgentExecutionUsage } from '@worklite/contracts';
import type { StoredAgentExecutionUsage } from '@worklite/db';
import { DATABASE } from '../../infrastructure/database.module';
import { SkillScriptRunnerService } from '../skills/skill-script-runner.service';
import { localSkillId, skillDirectoryName } from '../skills/local-skill-source';
import { WorkspaceResourcesService } from '../teams/team-resources.service';
import { isWorkliteNavigationTarget, resolveWorkliteNavigationRoute } from '../teams/worklite-navigation';
import { WorkspaceService } from '../teams/teams.service';
import { McpRuntimeService } from './mcp-runtime.service';
import { BuiltinAgentToolsService } from './builtin-agent-tools.service';
import { IsolatedAgentInvocationService } from './isolated-agent-invocation.service';
import { decryptSecret } from '../connections/connection-secrets';
import { ChatAttachmentsService } from './chat-attachments.service';
import { appendAttachmentBlock } from './chat-attachment-paths';
import { inlineUserAttachmentImages } from './chat-model-images';
import { AgentRuntimeService } from './agent-runtime.service';
import { requireAntigravityModel, validateAgentRuntime } from './agent-runtime.configuration';
import { agentModelSelection, currentAgentModelSelection } from './agent-model-selection';
import { isGatewayPublicModel } from './project-executor.types';
import { CommandsService } from '../commands/commands.service';
import { executionFailure, executionFailureSource, type ExecutionFailure } from './agent-execution-failure';
import { HostNotificationsService } from '../notifications/host-notifications.service';
import { LocalClaudeProxyService } from '../model-providers/local-claude-proxy.service';
import { isLocalChatRequest } from '../model-providers/local-gateway-request';

const CHAT_AGENT_ID = 'agt_system_helper_chat';
const LOCAL_CLAUDE_PROXY_TOOL_NAMES = new Set<string>(Object.values(LOCAL_CLAUDE_PROXY_TOOLS));

// A settled Chat turn posts one macOS host notification so the user knows to come back. The subtitle
// names the terminal state; the body carries the short context that tells them what it is about.
const CHAT_TURN_NOTIFICATION_TITLE = 'WorkLite';
const CHAT_TURN_NOTIFICATION_SUBTITLES = { completed: '对话完成', failed: '对话失败', waiting_for_input: '需要你的输入' } as const;
const MAX_TRACKED_NOTIFIED_TURNS = 500;

const MAX_HELPER_TOOL_ROUNDS = 24;
// A research node batches several retrieval calls per turn and still needs turns left to compose its
// output. Eight rounds exhausted before collection finished; the retrieval allowance is enforced by the
// Skill scripts themselves, so a higher ceiling here bounds runaway looping without capping real work.

type WorkflowAgentActivityReporter = (detail: Extract<WorkflowNodeActivityDetail, { phase: 'model.round' | 'skill.script' | 'mcp.call' }>) => void | Promise<void>;
// A model response may legitimately batch independent calls: changing every role of a Coder to
// one model is one call per role, so an ordinary request arrives as eight calls in one step.
// The runtime treats anything past this per-step ceiling as a deferred
// call with an explanatory tool result. Reaching the ceiling is a model mistake the next step can
// correct; it must never fail the whole turn and strand the conversation.
const MAX_TOOL_CALLS_PER_STEP = 16;
// Sent for this one request only, never stored: the turn's history keeps its real messages.
const TOOL_BUDGET_EXHAUSTED_MESSAGE = 'The tool budget for this turn is exhausted, so no tools are available now. Reply to the user with what you found so far, say plainly what is still unverified, and explain the likely blocking cause supported by the evidence. Distinguish facts from hypotheses; do not keep repeating searches, retry automatically or claim success.';
const DEFERRED_TOOL_CALL_OUTPUT = 'This tool call was not executed: the model response contained more tool calls than one step allows. Reissue this call in a later step.';
export type ToolCallAdmission = {
  index: number;
  total: number;
  toolName: string;
  chatOnly: boolean;
  hasBuiltinTool: boolean;
  hasSkill: boolean;
  hasScript: boolean;
  hasMcpTool: boolean;
};

// Returns the model-facing reason a requested call is not executed, or null to run it. A reason
// is a normal tool result the model can act on, never an execution failure.
export function toolCallRejection(input: ToolCallAdmission): string | null {
  if (input.index >= MAX_TOOL_CALLS_PER_STEP) return DEFERRED_TOOL_CALL_OUTPUT;
  if (input.chatOnly && input.toolName !== 'skill_script' && !input.hasBuiltinTool) return 'Chat may only dispatch tasks and use protected platform operations.';
  if (input.toolName === 'skill_script' && (!input.hasSkill || !input.hasScript)) return 'The model requested a Skill script that is not assigned or executable.';
  if (input.toolName.startsWith('mcp_') && !input.hasMcpTool) return 'The model requested an MCP tool that is not assigned or available.';
  return null;
}


const HISTORY_ARCHIVE_TOOL: GatewayToolDefinition = {
  name: 'read_history_archive', executionMode: 'parallel',
  description: 'Read a bounded page of original conversation history archived before automatic context compaction. Use the exact archiveId from a checkpoint when original tool evidence or instructions are needed.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['archiveId'], properties: { archiveId: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, maxChars: { type: 'integer', minimum: 1, maximum: 12000 } } },
};

type AcceptanceTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type ConversationAcceptance = (transaction: AcceptanceTransaction, executionId: string, previous?: AgentExecutionView, backgroundAnswer?: true) => void;

// The columns toView reads. modelMessages and capabilitySnapshot carry the largest JSON payloads
// on the row and are excluded so view loads never parse them.
const agentExecutionViewColumns = {
  queuedMessages: agentExecutions.queuedMessages,
  workspaceId: agentExecutions.workspaceId,
  id: agentExecutions.id,
  agentId: agentExecutions.agentId,
  conversationId: agentExecutions.conversationId,
  status: agentExecutions.status,
  phase: agentExecutions.phase,
  errorCode: agentExecutions.errorCode,
  displayMessages: displayMessagesColumn,
  pendingQuestion: agentExecutions.pendingQuestion,
  contextDropped: agentExecutions.contextDropped,
  usage: agentExecutions.usage,
  error: agentExecutions.error,
  createdAt: agentExecutions.createdAt,
  updatedAt: agentExecutions.updatedAt,
} as const;
type AgentExecutionViewRow = Pick<typeof agentExecutions.$inferSelect, keyof typeof agentExecutionViewColumns>;

function executionUsageView(usage: StoredAgentExecutionUsage | undefined): AgentExecutionUsage | undefined {
  if (!usage || !usage.requests) return undefined;
  return {
    requests: usage.requests, inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0,
    reasoningTokens: usage.reasoningTokens ?? 0, cacheReadTokens: usage.cacheReadTokens ?? 0, cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    costUsd: usage.costUsd ?? null,
  };
}

function accumulateExecutionUsage(previous: StoredAgentExecutionUsage, usage: ModelUsage, model: string): StoredAgentExecutionUsage {
  const cost = estimateModelCost(model, usage);
  const previousCost = previous.requests ? previous.costUsd ?? null : 0;
  return {
    requests: (previous.requests ?? 0) + 1,
    inputTokens: (previous.inputTokens ?? 0) + (usage.inputTokens ?? 0),
    outputTokens: (previous.outputTokens ?? 0) + (usage.outputTokens ?? 0),
    reasoningTokens: (previous.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0),
    cacheReadTokens: (previous.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0),
    cacheWriteTokens: (previous.cacheWriteTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
    costUsd: previousCost === null || cost === null ? null : previousCost + cost,
    lastInputTokens: usage.inputTokens ?? previous.lastInputTokens,
    model,
  };
}

@Injectable()
export class AgentExecutionsService implements OnModuleInit {
  private readonly nativeLoop = new NativeAgentLoop();
  private readonly nativeToolProgress = new Map<string, (text: string) => Promise<void>>();
  private readonly activeNativeBatches = new Map<string, AbortController>();
  private readonly logger = new Logger(AgentExecutionsService.name);
  private readonly activeModelRequests = new Map<string, AbortController>();
  private readonly activeMcpRequests = new Map<string, AbortController>();
  private readonly scheduledExecutions = new Map<string, Promise<void>>();
  private readonly pendingChatCancellations = new Map<string, Promise<AgentExecutionView>>();
  private readonly continuationQueues = new Map<string, Promise<AgentExecutionView>>();
  private readonly pendingContinuations = new Map<string, Set<AbortController>>();
  private readonly listeners = new Set<(event: AgentExecutionEvent) => void>();
  private readonly textBatches = new Map<string, StreamBatch<Extract<AgentExecutionEventData, { kind: 'message_delta' }>>>();
  private readonly eventQueues = new Map<string, Promise<void>>();
  // Terminal state already notified per conversation, so one settled turn posts exactly one
  // notification however many snapshots that turn publishes. A new turn clears its entry.
  private readonly notifiedTurnStates = new Map<string, string>();

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly workspaces: WorkspaceService,
    private readonly resources: WorkspaceResourcesService,
    private readonly skillScripts: SkillScriptRunnerService,
    private readonly mcpRuntime: McpRuntimeService,
    private readonly builtinTools: BuiltinAgentToolsService,
    private readonly commands: CommandsService,
    private readonly invocations: IsolatedAgentInvocationService,
    private readonly attachments: ChatAttachmentsService,
    private readonly hostNotifications: HostNotificationsService,
    private readonly agentRuntime: AgentRuntimeService,
    private readonly collaboration?: AgentCollaborationService,
    private readonly messageChannel?: ChatMessageChannelService,
    private readonly investigation?: ChatInvestigationService,
    private readonly localClaudeProxy?: LocalClaudeProxyService,
    private readonly statusPanels?: StatusPanelsService,
  ) {}

  private fallbackMessageChannel?: ChatMessageChannelService;
  private get chatMessages() { return this.messageChannel ?? (this.fallbackMessageChannel ??= new ChatMessageChannelService(this.db)); }

  async onModuleInit(): Promise<void> {
    for (const session of this.db.select().from(chatConversationSessions).where(eq(chatConversationSessions.state, 'terminating')).all()) {
      await this.closeConversation({} as Request, 'personal', session.workspaceId, session.id);
    }
    this.chatMessages.subscribe((event) => {
      for (const listener of this.listeners) { try { listener(event); } catch (error) { this.logger.warn(`Chat subscriber failed: ${String(error)}`); } }
      if (event.data.kind !== 'agent_message' || !(event.data.format === 'question' || (event.data.format === 'progress' && !event.data.late))) return;
      const executionId = event.executionId;
      const owner = this.db.select({ workspaceId: agentExecutions.workspaceId }).from(agentExecutions).where(eq(agentExecutions.id, executionId)).get();
      if (owner) void this.publishSnapshotForExecution(owner.workspaceId, executionId).catch((error) => this.logger.warn(String(error)));
    });
    const interrupted = this.db.select({ executionId: agentRuntimeSessions.id, workspaceId: agentRuntimeSessions.workspaceId }).from(agentRuntimeSessions).where(eq(agentRuntimeSessions.status, 'interrupted')).all();
    const restartedChats = this.db.select({ executionId: agentExecutions.id, workspaceId: agentExecutions.workspaceId }).from(agentExecutions)
      .where(and(eq(agentExecutions.agentId, CHAT_AGENT_ID), eq(agentExecutions.errorCode, 'restarted'))).all();
    // Recovery settles executions in the database without replaying model/tool operations.
    // Publish their saved state so reconnecting clients observe the recovered outcome.
    for (const entry of [...interrupted, ...restartedChats, ...restartedChatAgentBackgroundExecutions(this.db)]) {
      const [execution] = await this.db.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.id, entry.executionId), eq(agentExecutions.workspaceId, entry.workspaceId))).limit(1);
      if (!execution) continue;
      const [latest] = await this.db.select({ data: agentExecutionEvents.data }).from(agentExecutionEvents)
        .where(and(eq(agentExecutionEvents.executionId, execution.id), eq(agentExecutionEvents.kind, 'snapshot'))).orderBy(desc(agentExecutionEvents.sequence)).limit(1);
      const snapshot = latest?.data as AgentExecutionEventData | undefined;
      if (snapshot?.kind === 'snapshot' && snapshot.execution.status === execution.status && snapshot.execution.updatedAt === execution.updatedAt.toISOString()) continue;
      await this.publishSnapshotForExecution(entry.workspaceId, execution.id);
    }
    // A result or follow-up can be committed just before shutdown, before its runner starts.
    const queuedChats = this.db.select({ id: agentExecutions.id, slug: workspaces.slug }).from(agentExecutions)
      .innerJoin(workspaces, eq(workspaces.id, agentExecutions.workspaceId))
      .innerJoin(chatConversationSessions, eq(chatConversationSessions.id, agentExecutions.id))
      .where(and(eq(agentExecutions.agentId, CHAT_AGENT_ID), eq(agentExecutions.status, 'completed'),
        eq(chatConversationSessions.state, 'active'), sql`json_array_length(${agentExecutions.queuedMessages}) > 0`,
        sql`not exists (select 1 from ${agentToolCalls} where ${agentToolCalls.executionId} = ${agentExecutions.id} and ${agentToolCalls.resultAppended} = 0)`)).all();
    for (const chat of queuedChats) this.schedule({ headers: {} } as Request, chat.slug, chat.id);
  }

  async create(request: Request, workspaceSlug: string, agentId: string, input: CreateAgentExecutionRequest, accept?: ConversationAcceptance): Promise<AgentExecutionView> {
    assertRuntimeAdmission();
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    await this.resources.reconcileWorkspaceSkills(workspace.id);
    const { agent } = await this.requireExecutableAgent(workspace.id, agentId);
    const projectDirectory = agentId === CHAT_AGENT_ID ? null : input?.projectDirectory?.trim() || null;
    if (agentId !== CHAT_AGENT_ID && projectDirectory) await validateAgentRuntime({ kind: 'claude', projectDirectory });
    if (agentId !== CHAT_AGENT_ID && agent.runtime.kind !== 'native') {
      const runtime = await validateAgentRuntime({ ...agent.runtime, projectDirectory: projectDirectory || agent.runtime.projectDirectory });
      if (runtime.kind !== 'native' && !runtime.projectDirectory) throw new BadRequestException('runtime.projectDirectory is required for this Agent; configure it or pass projectDirectory to run_bg_task.');
    }
    const content = normalizeUserMessage(input?.message);
    const id = `aex_${randomUUID()}`;
    const now = new Date().toISOString();
    const messageId = `msg_${randomUUID()}`;
    const displayMessages: StoredAgentDisplayMessage[] = [{ id: messageId, role: 'user', content: agentTaskDisplayText(content), createdAt: now }];
    const modelMessages: StoredAgentModelMessage[] = [{ role: 'user', content, ...(agentId === CHAT_AGENT_ID ? { displayMessageId: messageId } : {}) }];
    this.db.transaction((transaction) => {
      if (agentId === CHAT_AGENT_ID) transaction.insert(chatConversationSessions).values({ id, workspaceId: workspace.id }).run();
      transaction.insert(agentExecutions).values({ id, workspaceId: workspace.id, agentId, conversationId: agentId === CHAT_AGENT_ID ? id : null, turnUserMessageId: messageId, definitionSnapshot: agentId !== CHAT_AGENT_ID ? this.collaboration?.captureDefinitions?.(workspace.id, agentId) : null, projectDirectory, capabilitySnapshot: this.captureCapabilities(transaction, workspace.id, agentId), status: 'running', phase: 'model', modelMessages, displayMessages }).run();
      accept?.(transaction, id);
    });
    await this.publishSnapshotForExecution(workspace.id, id);
    this.schedule(request, workspaceSlug, id);
    return this.toView(await this.loadExecution(workspace.id, agentId, id));
  }

  async createConversation(request: Request, workspaceSlug: string, instanceId = 'web'): Promise<AgentExecutionView> {
    assertRuntimeAdmission();
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    const id = `aex_${randomUUID()}`;
    this.db.transaction((tx) => {
      tx.insert(chatConversationSessions).values({ id, workspaceId: workspace.id, instanceId }).run();
      tx.insert(agentExecutions).values({ id, workspaceId: workspace.id, agentId: CHAT_AGENT_ID, conversationId: id, status: 'completed' }).run();
    });
    return this.toView(await this.loadExecution(workspace.id, CHAT_AGENT_ID, id));
  }

  private readonly terminatingConversations = new Map<string, Promise<{ conversationId: string; state: 'terminated' }>>();

  /** Close the Chat turn and its delivery windows. Background executions own their lifecycle. */
  async terminateConversation(request: Request, workspaceSlug: string, conversationId: string): Promise<{ conversationId: string; state: 'terminated' }> {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    await this.loadExecution(workspace.id, CHAT_AGENT_ID, conversationId);
    const key = `${workspace.id}:${conversationId}`;
    const pending = this.terminatingConversations.get(key);
    if (pending) return pending;
    const shutdown = this.closeConversation(request, workspaceSlug, workspace.id, conversationId)
      .finally(() => this.terminatingConversations.delete(key));
    this.terminatingConversations.set(key, shutdown);
    return shutdown;
  }

  private async closeConversation(request: Request, workspaceSlug: string, workspaceId: string, conversationId: string): Promise<{ conversationId: string; state: 'terminated' }> {
    if (conversationState(this.db, workspaceId, conversationId) === 'terminated') return { conversationId, state: 'terminated' };
    const chatStatus = this.db.transaction((tx) => {
      const chat = tx.select({ status: agentExecutions.status }).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, conversationId), eq(agentExecutions.agentId, CHAT_AGENT_ID))).get();
      if (!chat) throw new NotFoundException('Chat conversation not found.');
      tx.insert(chatConversationSessions).values({ id: conversationId, workspaceId, instanceId: chatChannelManager.source(tx, workspaceId, conversationId) }).onConflictDoNothing().run();
      tx.update(chatConversationSessions).set({ state: 'terminating' }).where(eq(chatConversationSessions.id, conversationId)).run();
      tx.update(agentExecutions).set({ status: 'cancelled' }).where(and(eq(agentExecutions.id, conversationId), inArray(agentExecutions.status, ['running', 'waiting_for_input']))).run();
      // No channel may deliver a previously queued window once shutdown has begun.
      tx.update(chatSubmissions).set({ settled: true, updatedAt: new Date() }).where(and(eq(chatSubmissions.workspaceId, workspaceId), eq(chatSubmissions.executionId, conversationId))).run();
      return chat.status;
    }, { behavior: 'immediate' });
    this.activeNativeBatches.get(conversationId)?.abort();
    this.activeModelRequests.get(conversationId)?.abort();
    for (const pending of this.pendingContinuations.get(conversationId) ?? []) pending.abort(new ConflictException('The Chat conversation was terminated.'));
    await this.cancelTurn(request, workspaceSlug, CHAT_AGENT_ID, conversationId, false, ['running', 'waiting_for_input', 'cancelled'].includes(chatStatus));
    this.db.transaction((tx) => {
      tx.update(agentExecutions).set({ pendingQuestion: null, queuedMessages: [] }).where(eq(agentExecutions.id, conversationId)).run();
      tx.update(chatConversationSessions).set({ state: 'terminated', terminatedAt: new Date() }).where(eq(chatConversationSessions.id, conversationId)).run();
    }, { behavior: 'immediate' });
    return { conversationId, state: 'terminated' };
  }

  async assertPublicAgentModel(publicModelId: string): Promise<void> {
    return this.resources.assertPublicAgentModel(publicModelId);
  }

  async executeWorkflowAgent(
    workspaceId: string,
    // One declared public model id, or an ordered list of fallback candidates.
    model: string | readonly string[],
    context: unknown,
    systemPrompt: string,
    requestedSkillIds: string[],
    requestedMcpServerIds: string[],
    signal: AbortSignal,
    onTextDelta?: (delta: string) => void | Promise<void>,
    jsonOutput = false,
    activity?: WorkflowAgentActivityReporter,
    correlation?: { workflowId: string; workflowRunId: string; nodeRunId: string },
    limits?: { maxToolCalls?: number; maxToolRounds?: number; maxToolResultChars?: number; maxOutputTokens?: number },
    modelParameters?: ModelParameters,
  ): Promise<string> {
    const selectedSkillIds = [...new Set(requestedSkillIds)];
    const skillRows = selectedSkillIds.length === 0
      ? []
      : await this.db.select({ id: skills.id, name: skills.name, root: skills.root, instructions: skills.instructions, validation: skills.validation, validationReason: skills.validationReason }).from(skills).where(and(eq(skills.workspaceId, workspaceId), inArray(skills.id, selectedSkillIds)));
    if (skillRows.length !== selectedSkillIds.length) throw new NotFoundException('A Workflow Agent Skill is no longer available.');
    const nonPlatformSkill = skillRows.find((skill) => skill.root !== 'platform');
    if (nonPlatformSkill) throw new BadRequestException(`Workflow Agent Skill ${nonPlatformSkill.name} is not a WorkLite platform Skill.`);
    const invalidSkill = skillRows.find((skill) => skill.validation !== 'valid');
    if (invalidSkill) throw new BadRequestException(invalidSkill.validationReason ?? `Workflow Agent Skill ${invalidSkill.name} is invalid.`);
    const files = selectedSkillIds.length === 0 ? [] : await this.db.select().from(skillFiles).where(inArray(skillFiles.skillId, selectedSkillIds));
    const assignedSkills = skillRows.map((skill) => ({
      id: skill.id,
      name: skill.name,
      instructions: skill.instructions,
      files: files.filter((file) => file.skillId === skill.id).map(({ path, content }) => ({ path, content })),
    }));
    const mcpRuntimes = await this.resources.workflowMcpRuntimes(workspaceId, requestedMcpServerIds);
    return this.invocations.execute({
      workspaceId,
      publicModelId: model,
      modelParameters,
      systemPrompt,
      context,
      skills: assignedSkills,
      mcpRuntimes,
      builtinToolNames: [],
      signal,
      onTextDelta,
      onModelRound: activity ? async (round) => activity({ phase: 'model.round', ...round }) : undefined,
      onSkillScript: activity ? async (detail) => activity({ phase: 'skill.script', ...detail }) : undefined,
      onMcpCall: activity ? async (detail) => activity({ phase: 'mcp.call', ...detail }) : undefined,
      jsonOutput,
      correlation: correlation ? { surface: 'workflow', ...correlation } : undefined,
      limits,
    });
  }

  async listCoders(request: Request, workspaceSlug: string) {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    return { items: listChatCoders(this.db, workspace.id) };
  }

  async transferCoder(request: Request, workspaceSlug: string, id: string, input: TransferChatCoderRequest) {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    const receipt = transferChatCoder(this.db, workspace.id, id, input);
    if (receipt.kind === 'execution') {
      const task = findChatBackgroundTask(this.db, workspace.id, id);
      if (task) await this.persistEvent(task.conversationId, { kind: 'background_task', task });
    }
    for (const conversationId of new Set([receipt.previousConversationId, receipt.conversationId])) {
      if (conversationId) await this.publishSnapshotForExecution(workspace.id, conversationId);
    }
    return receipt;
  }

  async get(request: Request, workspaceSlug: string, agentId: string, executionId: string): Promise<AgentExecutionView> {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    return this.toView(await this.loadExecutionView(workspace.id, agentId, executionId));
  }


  async readHistoryArchive(request: Request, workspaceSlug: string, agentId: string, executionId: string, resultRef: string, offset = 0, maxChars = 12000) {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    await this.loadExecutionView(workspace.id, agentId, executionId);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > 12000) throw new BadRequestException('Invalid history page.');
    const row = this.db.select().from(agentCapabilityResults).where(and(eq(agentCapabilityResults.id, resultRef), eq(agentCapabilityResults.executionId, executionId))).get();
    if (!row || !['task-checkpoint', 'conversation-history', 'native-context'].includes(String(asRecord(row.value)?.kind))) throw new NotFoundException('History archive not found.');
    const text = JSON.stringify(row.value);
    return { text: text.slice(offset, offset + maxChars), totalChars: text.length, nextOffset: offset + maxChars < text.length ? offset + maxChars : null };
  }

  async historyArchive(request: Request, workspaceSlug: string, agentId: string, executionId: string, archiveId: string, offset = 0, maxChars = 12000) {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    return this.readNativeHistoryArchive(workspace.id, agentId, executionId, archiveId, offset, maxChars);
  }

  private readNativeHistoryArchive(workspaceId: string, agentId: string, executionId: string, archiveId: string, offset: number, maxChars: number) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > 12000) throw new BadRequestException('Invalid archive page.');
    const owner = this.db.select({ id: agentExecutions.id }).from(agentExecutions).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.agentId, agentId), eq(agentExecutions.workspaceId, workspaceId))).get();
    if (!owner) throw new NotFoundException('Agent execution not found');
    const archive = this.db.select().from(agentCapabilityResults).where(and(eq(agentCapabilityResults.id, archiveId), eq(agentCapabilityResults.executionId, executionId))).get();
    const value = asRecord(archive?.value);
    if (!value || value.kind !== 'native-context') throw new NotFoundException('History archive not found');
    const source = JSON.stringify(value.messages);
    return { archiveId, offset, totalChars: source.length, nextOffset: offset + maxChars < source.length ? offset + maxChars : null, content: source.slice(offset, offset + maxChars) };
  }

  async controlSubAgent(request: Request, workspaceSlug: string, agentId: string, executionId: string, runId: string, action: 'pause' | 'resume' | 'cancel') {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    assertConversationActive(this.db, workspace.id, executionId);
    await this.loadExecution(workspace.id, agentId, executionId);
    if (!this.collaboration) throw new BadRequestException('Agent collaboration is unavailable.');
    return this.collaboration.controlInstance(workspace.id, executionId, runId, action);
  }

  async events(request: Request, workspaceSlug: string, agentId: string, executionId: string, afterSequence = 0, pageSize?: number): Promise<AgentExecutionEvent[]> {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    const owner = this.db.select({ id: agentExecutions.id }).from(agentExecutions)
      .where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.agentId, agentId), eq(agentExecutions.workspaceId, workspace.id))).get();
    if (!owner) throw new NotFoundException('Agent execution not found');
    // Fresh SSE observers can start at the canonical snapshot, without loading older turns.
    const latestSnapshot = pageSize && afterSequence === 0
      ? this.db.select({ sequence: agentExecutionEvents.sequence }).from(agentExecutionEvents)
        .where(and(eq(agentExecutionEvents.executionId, executionId), eq(agentExecutionEvents.kind, 'snapshot')))
        .orderBy(desc(agentExecutionEvents.sequence)).get()
      : undefined;
    const query = this.db.select().from(agentExecutionEvents)
      .where(and(eq(agentExecutionEvents.executionId, executionId), gt(agentExecutionEvents.sequence, latestSnapshot ? latestSnapshot.sequence - 1 : afterSequence)))
      .orderBy(asc(agentExecutionEvents.sequence));
    const rows = await (pageSize ? query.limit(pageSize) : query);
    return rows.map(toExecutionEvent);
  }

  async recordsEvents(request: Request, workspaceSlug: string, agentId: string, executionId: string): Promise<AgentExecutionEvent[]> {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    await this.loadExecution(workspace.id, agentId, executionId);
    const [latestSnapshot] = await this.db.select({ sequence: agentExecutionEvents.sequence }).from(agentExecutionEvents)
      .where(and(eq(agentExecutionEvents.executionId, executionId), eq(agentExecutionEvents.kind, 'snapshot')))
      .orderBy(desc(agentExecutionEvents.sequence)).limit(1);
    const rows = await this.db.select().from(agentExecutionEvents)
      .where(and(
        eq(agentExecutionEvents.executionId, executionId),
        or(sql`${agentExecutionEvents.kind} <> 'snapshot'`, eq(agentExecutionEvents.sequence, latestSnapshot?.sequence ?? -1)),
      ))
      .orderBy(asc(agentExecutionEvents.sequence));
    return rows.map(toExecutionEvent);
  }

  subscribe(listener: (event: AgentExecutionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  continue(request: Request, workspaceSlug: string, agentId: string, executionId: string, input: ContinueAgentExecutionRequest, accept?: ConversationAcceptance): Promise<AgentExecutionView> {
    const cancellation = this.pendingChatCancellations.get(executionId);
    if (agentId === CHAT_AGENT_ID && cancellation) return cancellation.then(() => this.continue(request, workspaceSlug, agentId, executionId, input, accept));
    // Serialize replacement messages through interruption, persistence and scheduling. The next
    // message may interrupt the newly started turn, but never races its predecessor's cleanup.
    const controller = new AbortController();
    const pending = this.pendingContinuations.get(executionId) ?? new Set<AbortController>();
    pending.add(controller);
    this.pendingContinuations.set(executionId, pending);
    const previous = this.continuationQueues.get(executionId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.continueTurn(request, workspaceSlug, agentId, executionId, input, controller.signal, accept));
    this.continuationQueues.set(executionId, next);
    return next.finally(() => {
      pending.delete(controller);
      if (!pending.size) this.pendingContinuations.delete(executionId);
      if (this.continuationQueues.get(executionId) === next) this.continuationQueues.delete(executionId);
    });
  }

  private async continueTurn(request: Request, workspaceSlug: string, agentId: string, executionId: string, input: ContinueAgentExecutionRequest, signal: AbortSignal, accept?: ConversationAcceptance): Promise<AgentExecutionView> {
    signal.throwIfAborted();
    assertRuntimeAdmission();
    if (input?.mode !== undefined) return this.queueMessage(request, workspaceSlug, agentId, executionId, input);
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    assertConversationActive(this.db, workspace.id, executionId);
    this.requireTopLevelAgent(workspace.id, agentId);
    let execution = await this.loadExecution(workspace.id, agentId, executionId);
    const content = normalizeUserMessage(input?.message);
    if (agentId === CHAT_AGENT_ID || (!execution.definitionSnapshot && !execution.capabilitySnapshot)) await this.requireExecutableAgent(workspace.id, agentId);
    if (execution.status === 'running') {
      await this.cancelTurn(request, workspaceSlug, agentId, executionId, true);
      await this.scheduledExecutions.get(executionId);
      execution = await this.loadExecution(workspace.id, agentId, executionId);
    }
    signal.throwIfAborted();
    if (this.scheduledExecutions.has(executionId)) throw new ConflictException('The previous Agent turn is still settling. Try again when it has stopped.');
    if (agentId !== CHAT_AGENT_ID && this.db.select({ status: agentRuntimeSessions.status }).from(agentRuntimeSessions).where(eq(agentRuntimeSessions.id, executionId)).get()?.status === 'closed') throw new ConflictException('This Agent session is closed. Start a new conversation.');
    if (execution.status === 'running' || execution.status === 'waiting_for_input') throw new ConflictException(execution.status === 'waiting_for_input' ? 'Answer the pending Agent question before sending another message.' : 'This Agent execution is already running.');
    const unresolvedToolCall = (await this.db.select({ id: agentToolCalls.id }).from(agentToolCalls).where(and(eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.resultAppended, false))).limit(1))[0];
    if (unresolvedToolCall) throw new ConflictException('请先重试本轮对话，处理尚未结束的工具调用；外部效果不会自动重跑。');
    const previousView = await this.toView(execution);
    const priorCalls = agentId !== CHAT_AGENT_ID && (execution.capabilitySnapshot?.agent.runtime?.kind ?? 'native') === 'native'
      ? this.db.select().from(agentToolCalls).where(eq(agentToolCalls.executionId, executionId)).all() : [];
    const history = normalizeAgentModelMessages(execution.modelMessages);
    const modelSelection = agentId === CHAT_AGENT_ID ? undefined : currentAgentModelSelection(this.db, workspace.id, agentId);
    const messageId = `msg_${randomUUID()}`;
    signal.throwIfAborted();
    let accepted = false;
    this.db.transaction((transaction) => {
      assertConversationActive(transaction, workspace.id, executionId);
      const snapshot = agentId === CHAT_AGENT_ID
        ? this.captureCapabilities(transaction, workspace.id, agentId)
        : execution.capabilitySnapshot ?? this.captureCapabilities(transaction, workspace.id, agentId);
      const updated = transaction.update(agentExecutions).set(executionUpdates(executionId, {
        capabilitySnapshot: snapshot && modelSelection ? { ...snapshot, modelSelection } : snapshot,
        status: 'running',
        phase: 'model',
        errorCode: null,
        turnUserMessageId: messageId,
        modelMessages: [...history, { role: 'user', content, ...(agentId === CHAT_AGENT_ID ? { displayMessageId: messageId } : {}) }],
        displayMessages: appendExecutionMessages(executionId, 'display', [{ id: messageId, role: 'user', content: agentTaskDisplayText(content), createdAt: new Date().toISOString() }]),
        error: null,
        updatedAt: new Date(),
      })).where(and(eq(agentExecutions.id, executionId), or(eq(agentExecutions.status, 'completed'), eq(agentExecutions.status, 'cancelled'), eq(agentExecutions.status, 'failed')))).run();
      accepted = updated.changes > 0;
      if (accepted) {
        if (agentId !== CHAT_AGENT_ID) transaction.delete(chatTaskProgress).where(eq(chatTaskProgress.executionId, executionId)).run();
        for (const call of priorCalls.filter((call) => call.status === 'running')) {
          const failure = platformFailure('execution', 'PLATFORM_EXECUTION_INTERRUPTED', 'unknown');
          const platform = isProtectedPlatformSkillId(workspace.id, call.skillId);
          transaction.update(agentToolCalls).set({ status: 'failed', output: platform ? JSON.stringify({ failure }) : call.output || 'Interrupted before a result was recorded. The external outcome is unknown; inspect effects before retrying.', finishedAt: new Date() }).where(and(eq(agentToolCalls.id, call.id), eq(agentToolCalls.status, 'running'))).run();
          if (platform) transaction.insert(auditLogs).values(platformFailureAudit(call, failure)).onConflictDoNothing().run();
        }
        const interruptedChildren = transaction.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspace.id), eq(auditLogs.resource, executionId), eq(auditLogs.action, 'agent.invocation'), sql`json_extract(${auditLogs.metadata}, '$.parentRunId') is not null`, sql`json_extract(${auditLogs.metadata}, '$.status') = 'running'`)).all();
        for (const child of interruptedChildren) transaction.update(auditLogs).set({ metadata: { ...child.metadata, status: 'failed', error: 'Interrupted before a result was recorded.', finishedAt: new Date().toISOString() } }).where(eq(auditLogs.id, child.id)).run();
        accept?.(transaction, executionId, previousView);
      }
    });
    if (!accepted) throw new ConflictException('This Agent execution is no longer ready for another message.');
    await this.publishSnapshotForExecution(workspace.id, executionId);
    this.schedule(request, workspaceSlug, executionId);
    return this.toView(await this.loadExecution(workspace.id, agentId, executionId));
  }

  /**
   * Edits the given user message (replacing its text) or regenerates the reply after it
   * (message omitted), discarding everything from that point on and re-running the turn.
   * Native Chat only: other Agents' model/display histories do not correspond 1:1, and a
   * runtime-backed Agent's engine session has no equivalent rewind.
   */
  rewind(request: Request, workspaceSlug: string, agentId: string, executionId: string, input: { messageId: string; message?: string }): Promise<AgentExecutionView> {
    if (agentId !== CHAT_AGENT_ID) return Promise.reject(new BadRequestException('Rewind is available for native Chat conversations only.'));
    const controller = new AbortController();
    const pending = this.pendingContinuations.get(executionId) ?? new Set<AbortController>();
    pending.add(controller);
    this.pendingContinuations.set(executionId, pending);
    const previous = this.continuationQueues.get(executionId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.rewindTurn(request, workspaceSlug, agentId, executionId, input, controller.signal));
    this.continuationQueues.set(executionId, next);
    return next.finally(() => {
      pending.delete(controller);
      if (!pending.size) this.pendingContinuations.delete(executionId);
      if (this.continuationQueues.get(executionId) === next) this.continuationQueues.delete(executionId);
    });
  }

  private async rewindTurn(request: Request, workspaceSlug: string, agentId: string, executionId: string, input: { messageId: string; message?: string }, signal: AbortSignal): Promise<AgentExecutionView> {
    signal.throwIfAborted();
    assertRuntimeAdmission();
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    assertConversationActive(this.db, workspace.id, executionId);
    this.requireTopLevelAgent(workspace.id, agentId);
    let execution = await this.loadExecution(workspace.id, agentId, executionId);
    if (execution.status === 'running') {
      await this.cancelTurn(request, workspaceSlug, agentId, executionId, true);
      await this.scheduledExecutions.get(executionId);
      execution = await this.loadExecution(workspace.id, agentId, executionId);
    }
    signal.throwIfAborted();
    if (this.scheduledExecutions.has(executionId)) throw new ConflictException('The previous Agent turn is still settling. Try again when it has stopped.');
    if (!['completed', 'failed', 'cancelled'].includes(execution.status)) throw new ConflictException(execution.status === 'waiting_for_input' ? 'Answer the pending question before editing an earlier message.' : 'This conversation is already running.');
    const unresolvedToolCall = (await this.db.select({ id: agentToolCalls.id }).from(agentToolCalls).where(and(eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.resultAppended, false))).limit(1))[0];
    if (unresolvedToolCall) throw new ConflictException('请先重试本轮对话，处理尚未结束的工具调用；外部效果不会自动重跑。');

    const displayIndex = execution.displayMessages.findIndex((message) => message.id === input.messageId);
    if (displayIndex < 0) throw new NotFoundException('This message is no longer part of the conversation.');
    const target = execution.displayMessages[displayIndex]!;
    const editing = input.message !== undefined;
    if (editing && target.role !== 'user') throw new BadRequestException('Only a user message can be edited.');
    if (!editing && target.role !== 'assistant') throw new BadRequestException('Only an assistant reply can be regenerated; edit the user message above it instead.');
    // Regenerating finds the user message this reply answers; editing acts on the message itself.
    const userDisplayIndex = editing ? displayIndex : execution.displayMessages.slice(0, displayIndex).map((message) => message.role).lastIndexOf('user');
    if (userDisplayIndex < 0) throw new ConflictException('No user message precedes this reply.');
    const userMessage = execution.displayMessages[userDisplayIndex]!;
    const content = editing ? normalizeUserMessage(input.message) : userMessage.content;

    const history = normalizeAgentModelMessages(execution.modelMessages);
    const cancelled = this.db.select({ metadata: auditLogs.metadata }).from(auditLogs).where(and(
      eq(auditLogs.workspaceId, workspace.id), eq(auditLogs.resource, executionId), eq(auditLogs.action, 'agent_execution.cancelled'),
    )).all();
    const excludedUserIds = new Set(cancelled.flatMap(({ metadata }) => Array.isArray(metadata?.discardedUserMessageIds) ? metadata.discardedUserMessageIds : []));
    // Editing a cancelled message inserts it where it originally appeared, before the next
    // retained user message. Later removed messages have no model-history position of their own.
    const anchor = excludedUserIds.has(userMessage.id)
      ? execution.displayMessages.slice(userDisplayIndex + 1).find((message) => message.role === 'user' && !excludedUserIds.has(message.id))
      : userMessage;
    const modelCut = anchor ? chatModelUserIndex(history, anchor.id) : history.length;
    if (modelCut < 0) throw new ConflictException('This message could not be matched to the conversation\'s model history; retry after the conversation state refreshes.');
    const retainedModelMessages = history.slice(0, modelCut);
    const retainedDisplayMessages = execution.displayMessages.slice(0, userDisplayIndex);
    const discardedToolCallIds = new Set(history.slice(modelCut).flatMap((message) => message.role === 'assistant' ? message.content.flatMap((part) => part.type === 'tool-call' ? [part.toolCallId] : []) : []));
    const discardedCallIds = discardedToolCallIds.size ? this.db.select({ id: agentToolCalls.id }).from(agentToolCalls)
      .where(and(eq(agentToolCalls.executionId, executionId), inArray(agentToolCalls.toolCallId, [...discardedToolCallIds]))).all() : [];

    const archiveRef = `acr_${randomUUID()}`;
    const messageId = `msg_${randomUUID()}`;
    let accepted = false;
    this.db.transaction((transaction) => {
      const chatSnapshot = this.captureCapabilities(transaction, workspace.id, agentId)!;
      const updated = transaction.update(agentExecutions).set(executionUpdates(executionId, {
        capabilitySnapshot: chatSnapshot,
        status: 'running',
        phase: 'model',
        errorCode: null,
        turnUserMessageId: messageId,
        modelMessages: [...retainedModelMessages, { role: 'user' as const, content, displayMessageId: messageId }],
        displayMessages: [...retainedDisplayMessages, { id: messageId, role: 'user', content: agentTaskDisplayText(content), createdAt: new Date().toISOString() }],
        error: null,
        updatedAt: new Date(),
      })).where(and(eq(agentExecutions.id, executionId), or(eq(agentExecutions.status, 'completed'), eq(agentExecutions.status, 'cancelled'), eq(agentExecutions.status, 'failed')))).run();
      accepted = updated.changes > 0;
      if (!accepted) return;
      // Discarded tool calls remain in the database as inert evidence (under their original
      // archive reference) rather than being deleted: their external effects, if any, already
      // happened and must stay inspectable.
      if (discardedCallIds.length) transaction.insert(agentCapabilityResults).values({ id: archiveRef, executionId, value: { kind: 'conversation-rewind', discardedCallIds: discardedCallIds.map((call) => call.id) } }).run();
      transaction.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId: workspace.id, action: 'agent_execution.rewound', resource: executionId, metadata: { agentId, executionId, messageId: input.messageId, editing, archiveRef } }).run();
    });
    if (!accepted) throw new ConflictException('This conversation changed before the edit could be applied.');
    await this.publishSnapshotForExecution(workspace.id, executionId);
    this.schedule(request, workspaceSlug, executionId);
    return this.toView(await this.loadExecution(workspace.id, agentId, executionId));
  }

  async queueMessage(request: Request, workspaceSlug: string, agentId: string, executionId: string, input: ContinueAgentExecutionRequest): Promise<AgentExecutionView> {
    assertRuntimeAdmission();
    if (input.mode !== 'steering' && input.mode !== 'follow_up') throw new BadRequestException('Choose steering or follow_up.');
    const message = normalizeUserMessage(input.message);
    if (input.messageId !== undefined && (typeof input.messageId !== 'string' || !input.messageId.trim() || input.messageId.length > 200)) throw new BadRequestException('Invalid messageId.');
    const id = `queued_${input.messageId ?? randomUUID()}`;
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    assertConversationActive(this.db, workspace.id, executionId);
    this.db.transaction((tx) => {
      const execution = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.agentId, agentId), eq(agentExecutions.workspaceId, workspace.id))).get();
      if (!execution) throw new NotFoundException('Agent execution not found');
      if (agentId !== CHAT_AGENT_ID) throw new BadRequestException('Message queues are available for native Chat only.');
      const channel = request.headers?.['x-chat-channel'];
      chatChannelManager.assertInput(tx, workspace.id, executionId, typeof channel === 'string' ? channel.trim() || 'web' : 'web');
      const duplicate = execution.queuedMessages.find((entry) => entry.id === id);
      if (duplicate) {
        if (duplicate.message !== message || duplicate.mode !== input.mode) throw new ConflictException('This messageId belongs to a different message.');
        return;
      }
      const consumed = execution.displayMessages.find((entry) => entry.id === id);
      if (consumed) {
        if (consumed.content !== agentTaskDisplayText(message)) throw new ConflictException('This messageId belongs to a different message.');
        return;
      }
      if (!['running', 'completed'].includes(execution.status)) throw new ConflictException('Answer the pending question or explicitly resume this conversation before queuing messages.');
      if (execution.status === 'completed' && tx.select({ id: agentToolCalls.id }).from(agentToolCalls).where(and(eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.resultAppended, false))).get()) throw new ConflictException('Resolve the unfinished tool calls before queuing another message.');
      const entry = { id, message, mode: input.mode!, createdAt: new Date().toISOString(), ...(isLocalChatRequest(request) ? { localChatClient: true as const } : {}) };
      tx.update(agentExecutions).set({ queuedMessages: [...execution.queuedMessages, entry], updatedAt: new Date() }).where(eq(agentExecutions.id, executionId)).run();
    });
    await this.publishSnapshotForExecution(workspace.id, executionId);
    const execution = await this.loadExecution(workspace.id, agentId, executionId);
    if (execution.status === 'completed') this.schedule(request, workspaceSlug, executionId);
    return this.toView(execution);
  }

  async removeQueuedMessage(request: Request, workspaceSlug: string, agentId: string, executionId: string, messageId: string): Promise<AgentExecutionView> {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    assertConversationActive(this.db, workspace.id, executionId);
    this.db.transaction((tx) => {
      const execution = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.agentId, agentId), eq(agentExecutions.workspaceId, workspace.id))).get();
      if (!execution) throw new NotFoundException('Agent execution not found');
      if (!execution.queuedMessages.some((entry) => entry.id === messageId)) throw new ConflictException('This queued message has already started or was removed.');
      tx.update(agentExecutions).set({ queuedMessages: execution.queuedMessages.filter((entry) => entry.id !== messageId), updatedAt: new Date() }).where(eq(agentExecutions.id, executionId)).run();
    });
    await this.publishSnapshotForExecution(workspace.id, executionId);
    return this.toView(await this.loadExecution(workspace.id, agentId, executionId));
  }

  private consumeQueuedMessage(workspaceId: string, executionId: string): boolean {
    return this.db.transaction((tx) => {
      const execution = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.workspaceId, workspaceId))).get();
      if (!execution || execution.agentId !== CHAT_AGENT_ID || !['running', 'completed'].includes(execution.status)) return false;
      if (!execution.queuedMessages.length) return false;
      if (conversationState(tx, workspaceId, executionId) !== 'active') return false;
      if (tx.select({ id: agentToolCalls.id }).from(agentToolCalls).where(and(eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.resultAppended, false))).get()) return false;
      const next = execution.queuedMessages.find((entry) => entry.mode === 'steering')
        ?? (execution.status === 'completed' ? execution.queuedMessages[0] : undefined);
      if (!next) return false;
      if (next.taskNotice?.questionId) {
        const task = tx.select({ pending: agentExecutions.pendingQuestion }).from(agentExecutions)
          .where(and(eq(agentExecutions.id, next.taskNotice.taskId), eq(agentExecutions.workspaceId, workspaceId),
            eq(agentExecutions.conversationId, executionId), eq(agentExecutions.status, 'waiting_for_input'))).get();
        if (task?.pending?.id !== next.taskNotice.questionId) {
          tx.update(agentExecutions).set({ queuedMessages: execution.queuedMessages.filter((entry) => entry.id !== next.id) }).where(eq(agentExecutions.id, executionId)).run();
          return true;
        }
      }
      if (next.directResult) {
        deliverChatTaskResult(tx, workspaceId, executionId, execution.displayMessages, next.id, next.message, next.directResult);
        tx.update(agentExecutions).set({ queuedMessages: execution.queuedMessages.filter((entry) => entry.id !== next.id) }).where(eq(agentExecutions.id, executionId)).run();
        return true;
      }
      tx.update(agentExecutions).set(executionUpdates(executionId, {
        queuedMessages: execution.queuedMessages.filter((entry) => entry.id !== next.id),
        modelMessages: [...execution.modelMessages, { role: 'user', content: next.message, displayMessageId: next.id, ...(next.mode === 'steering' && execution.status === 'running' ? { steering: true as const } : {}), localChatClient: next.localChatClient === true }],
        ...(next.taskNotice ? {} : { displayMessages: appendExecutionMessages(executionId, 'display', [{ id: next.id, role: 'user', content: agentTaskDisplayText(next.message), createdAt: new Date().toISOString() }]) }),
        // Steering joins the running turn; a follow-up after completion starts a new one.
        ...(execution.status === 'running' ? {} : { turnUserMessageId: next.id }),
        status: 'running', phase: 'model', updatedAt: new Date(),
      })).where(eq(agentExecutions.id, executionId)).run();
      return true;
    });
  }

  async retry(request: Request, workspaceSlug: string, agentId: string, executionId: string): Promise<AgentExecutionView> {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    assertConversationActive(this.db, workspace.id, executionId);
    this.requireTopLevelAgent(workspace.id, agentId);
    const execution = await this.loadExecution(workspace.id, agentId, executionId);
    if (!execution.capabilitySnapshot) await this.requireExecutableAgent(workspace.id, agentId);
    if (execution.status !== 'failed') throw new ConflictException('Only a failed Agent execution can be retried.');
    if (agentId !== CHAT_AGENT_ID && execution.capabilitySnapshot?.agent.runtime && execution.capabilitySnapshot.agent.runtime.kind !== 'native') throw new ConflictException('Engine-backed work cannot be replayed. Send a new message to continue the saved session after inspecting prior effects.');
    const unresolvedCalls = await this.db.select().from(agentToolCalls).where(and(eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.resultAppended, false)));
    let accepted = false;
    const retryResults = unresolvedCalls.map((call) => ({ type: 'tool-result' as const, toolCallId: call.toolCallId, toolName: modelToolName(call, execution.modelMessages), output: toolCallOutput(call.status === 'running' ? { ...call, status: 'failed', output: JSON.stringify({ failure: platformFailure('execution', 'PLATFORM_EXECUTION_INTERRUPTED', 'unknown') }) } : call, workspace.id) }));
    const retryMessages = insertAgentToolResults(execution.modelMessages, retryResults);
    this.db.transaction((transaction) => {
      const updated = transaction.update(agentExecutions).set(executionUpdates(executionId, { status: 'running', phase: 'model', errorCode: null, error: null, pendingQuestion: null, modelMessages: retryMessages, updatedAt: new Date() })).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.status, 'failed'))).run();
      accepted = updated.changes > 0;
      if (accepted) {
        for (const call of unresolvedCalls) {
          const failure = platformFailure('execution', 'PLATFORM_EXECUTION_INTERRUPTED', 'unknown');
          transaction.update(agentToolCalls).set({ status: call.status === 'running' ? 'failed' : call.status, output: call.status === 'running' ? JSON.stringify({ failure }) : call.output, resultAppended: true, finishedAt: call.finishedAt ?? new Date() }).where(and(eq(agentToolCalls.id, call.id), eq(agentToolCalls.resultAppended, false))).run();
          if (call.status === 'running' && isProtectedPlatformSkillId(workspace.id, call.skillId)) transaction.insert(auditLogs).values(platformFailureAudit(call, failure)).onConflictDoNothing().run();
        }
      }
    });
    if (!accepted) throw new ConflictException('This Agent execution is no longer ready to retry.');
    await Promise.all(unresolvedCalls.flatMap((call) => call.commandExecutionId ? [this.skillScripts.cancel(call.commandExecutionId).catch(() => undefined)] : []));
    await this.publishSnapshotForExecution(workspace.id, executionId);
    this.schedule(request, workspaceSlug, executionId);
    return this.toView(await this.loadExecution(workspace.id, agentId, executionId));
  }

  async answer(request: Request, workspaceSlug: string, agentId: string, executionId: string, input: AnswerAgentQuestionRequest, accept?: ConversationAcceptance): Promise<AgentExecutionView> {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    assertConversationActive(this.db, workspace.id, executionId);
    const execution = await this.loadExecution(workspace.id, agentId, executionId);
    if (agentId === CHAT_AGENT_ID && execution.pendingQuestion?.id !== input?.questionId) {
      const background = backgroundChatQuestions(this.db, workspace.id, [executionId], true).find(({ question }) => question.id === input?.questionId);
      if (!background) throw new ConflictException('This question is no longer pending for this conversation.');
      const ownerId = background.executionId;
      const owner = this.db.select({ agentId: agentExecutions.agentId }).from(agentExecutions)
        .where(and(eq(agentExecutions.workspaceId, workspace.id), eq(agentExecutions.id, ownerId))).get();
      if (!owner) throw new ConflictException('The question owner is unavailable.');
      await this.answer(request, workspaceSlug, owner.agentId, ownerId, input, (tx) => {
        assertConversationActive(tx, workspace.id, executionId);
        const current = tx.select({ conversationId: agentExecutions.conversationId }).from(agentExecutions).where(eq(agentExecutions.id, ownerId)).get();
        if (current?.conversationId !== executionId) throw new ConflictException('The question owner changed conversations.');
        accept?.(tx, executionId, undefined, true);
      });
      return this.toView(await this.loadExecution(workspace.id, agentId, executionId));
    }
    if (execution.status !== 'waiting_for_input' || !execution.pendingQuestion || execution.pendingQuestion.id !== input?.questionId) throw new ConflictException('This Agent execution is not waiting for that question.');
    const answer = normalizeUserMessage(input?.answer);
    if (execution.pendingQuestion.chatMessageExecutionId) {
      this.chatMessages.answer(workspace.id, executionId, input.questionId, answer, (tx) => accept?.(tx, executionId));
      await this.publishSnapshotForExecution(workspace.id, execution.pendingQuestion.chatMessageExecutionId);
      return this.toView(await this.loadExecution(workspace.id, agentId, executionId));
    }
    if (execution.pendingQuestion.runtimeInteractionId) {
      await this.agentRuntime.answer(workspace.id, executionId, execution.pendingQuestion.runtimeInteractionId, answer, (transaction) => {
        const updated = transaction.update(agentExecutions).set(executionUpdates(executionId, { status: 'running', pendingQuestion: null, displayMessages: appendExecutionMessages(executionId, 'display', [{ id: `msg_${randomUUID()}`, role: 'user', content: agentTaskDisplayText(answer), createdAt: new Date().toISOString() }]), updatedAt: new Date() })).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.status, 'waiting_for_input'), sql`json_extract(${agentExecutions.pendingQuestion}, '$.id') = ${input.questionId}`)).run();
        if (!updated.changes) throw new ConflictException('This Agent question has already been answered.');
        accept?.(transaction, executionId);
      });
      await this.publishSnapshotForExecution(workspace.id, executionId);
      return this.toView(await this.loadExecution(workspace.id, agentId, executionId));
    }
    throw new ConflictException('This Agent question can no longer be answered.');
  }

  cancel(request: Request, workspaceSlug: string, agentId: string, executionId: string): Promise<AgentExecutionView> {
    if (agentId !== CHAT_AGENT_ID) return this.cancelTurn(request, workspaceSlug, agentId, executionId);
    const pending = this.pendingChatCancellations.get(executionId);
    if (pending) return pending.then(() => this.get(request, workspaceSlug, agentId, executionId));
    const cancellation = this.cancelTurn(request, workspaceSlug, agentId, executionId)
      .finally(() => this.pendingChatCancellations.delete(executionId));
    this.pendingChatCancellations.set(executionId, cancellation);
    return cancellation;
  }

  private async cancelTurn(request: Request, workspaceSlug: string, agentId: string, executionId: string, interrupt = false, terminating = false): Promise<AgentExecutionView> {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    const execution = await this.loadExecution(workspace.id, agentId, executionId);
    if (!terminating && agentId === CHAT_AGENT_ID && conversationState(this.db, workspace.id, executionId) === 'terminated') return this.toView(execution);
    await this.db.update(agentExecutions).set({ queuedMessages: [] }).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.workspaceId, workspace.id)));
    // A later explicit stop takes precedence over directions still waiting for native cleanup.
    if (!interrupt) for (const pending of this.pendingContinuations.get(executionId) ?? []) pending.abort(new ConflictException('The pending direction was cancelled by the user.'));
    if (!terminating && execution.status !== 'running' && execution.status !== 'waiting_for_input') {
      if (execution.status === 'cancelled') await this.scheduledExecutions.get(executionId);
      return this.toView(await this.loadExecution(workspace.id, agentId, executionId));
    }


    const cancelledAt = new Date();
    let cancelled = false;
    let runningCalls: (typeof agentToolCalls.$inferSelect)[] = [];

    this.db.transaction((transaction) => {
      const current = transaction.select(agentExecutionColumns).from(agentExecutions).where(eq(agentExecutions.id, executionId)).get()!;
      if (!terminating && current.status !== 'running' && current.status !== 'waiting_for_input') return;
      // Read tool calls in the same transaction as the status change so a call that just
      // reached persistence cannot leave an unresolved result on the cancelled turn.
      const calls = transaction.select().from(agentToolCalls).where(eq(agentToolCalls.executionId, executionId)).all();
      runningCalls = calls.filter((call) => call.status === 'running' && (!interrupt || !call.resultAppended));
      const discardTurn = agentId === CHAT_AGENT_ID && !interrupt && !terminating;
      const turnStart = discardTurn ? current.turnUserMessageId : null;
      const users = turnStart ? current.displayMessages.filter((message) => message.role === 'user') : [];
      const displayStart = users.findIndex((message) => message.id === turnStart);
      const turnUsers = displayStart < 0 ? [] : users.slice(displayStart);
      const modelCut = turnStart ? chatModelUserIndex(current.modelMessages, turnStart) : -1;
      const modelMessages = modelCut >= 0 ? current.modelMessages.slice(0, modelCut)
        : appendCancelledToolResults(current.modelMessages, calls, workspace.id);
      const result = transaction.update(agentExecutions).set(executionUpdates(executionId, { status: 'cancelled', queuedMessages: [], modelMessages, pendingQuestion: null, error: null, errorCode: null, updatedAt: cancelledAt })).where(and(eq(agentExecutions.id, executionId), terminating ? undefined : or(eq(agentExecutions.status, 'running'), eq(agentExecutions.status, 'waiting_for_input')))).run();
      if (result.changes === 0) return;
      cancelled = true;
      // Continuing/rewinding uses cancellation only to stop the previous model turn.
      // Retire its ordinary outbox windows in this same transaction: polling during
      // cleanup must not announce a user cancellation or freeze it for later delivery.
      // Agent messages and independent notices still own their delivery receipts.
      if (interrupt && agentId === CHAT_AGENT_ID) {
        const windows = transaction.select().from(chatSubmissions).where(and(eq(chatSubmissions.workspaceId, workspace.id), eq(chatSubmissions.executionId, executionId), eq(chatSubmissions.settled, false))).all();
        for (const window of windows) {
          const reference = window.reference;
          if (reference?.kind !== 'conversation' || reference.completionStatus || reference.agentMessageId || reference.taskProgress || reference.authorizationNotice) continue;
          transaction.update(chatSubmissions).set({ settled: true, updatedAt: cancelledAt,
            reference: { ...reference, untilMessageId: current.displayMessages.at(-1)?.id ?? null, completionStatus: 'cancelled', completionError: null },
          }).where(eq(chatSubmissions.id, window.id)).run();
        }
      }
      for (const call of calls.filter((item) => !item.resultAppended)) {
        transaction.update(agentToolCalls).set({ resultAppended: true }).where(eq(agentToolCalls.id, call.id)).run();
      }
      for (const call of runningCalls) {
        const failure = isProtectedPlatformSkillId(workspace.id, call.skillId) ? platformFailure('execution', 'PLATFORM_CANCELLED', 'unknown') : null;
        transaction.update(agentToolCalls).set({ status: 'cancelled', output: call.output || (failure ? JSON.stringify({ failure }) : 'Tool execution cancelled.'), resultAppended: true, finishedAt: cancelledAt }).where(and(eq(agentToolCalls.id, call.id), eq(agentToolCalls.status, 'running'))).run();
        if (failure) transaction.insert(auditLogs).values(platformFailureAudit(call, failure)).onConflictDoNothing().run();
      }
      transaction.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId: workspace.id, action: 'agent_execution.cancelled', resource: executionId, metadata: { agentId, interrupt, ...(modelCut >= 0 ? { discardedUserMessageIds: turnUsers.map((message) => message.id) } : {}), commandExecutionIds: runningCalls.flatMap((call) => call.commandExecutionId ? [call.commandExecutionId] : []) } }).run();
    });

    if (cancelled) {
      this.activeNativeBatches.get(executionId)?.abort();
      this.activeModelRequests.get(executionId)?.abort();
      for (const call of runningCalls) this.activeMcpRequests.get(call.id)?.abort();
      await Promise.all(runningCalls.flatMap((call) => call.commandExecutionId
        ? [this.skillScripts.cancel(call.commandExecutionId).catch(() => undefined)]
        : []));
      if (agentId !== CHAT_AGENT_ID && execution.capabilitySnapshot?.agent.runtime && execution.capabilitySnapshot.agent.runtime.kind !== 'native') await this.agentRuntime.waitForStop(executionId);
      await this.scheduledExecutions.get(executionId);
      // Also settle orphaned invocation records left by a previous process, preserving evidence.
      const interrupted = this.db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspace.id), eq(auditLogs.resource, executionId), eq(auditLogs.action, 'agent.invocation'))).all();
      for (const row of interrupted) {
        if (!['running', 'paused', 'waiting_for_input'].includes(String(row.metadata?.status))) continue;
        this.db.update(auditLogs).set({ metadata: { ...row.metadata, status: 'cancelled', currentActivity: null, finishedAt: cancelledAt.toISOString() } }).where(eq(auditLogs.id, row.id)).run();
      }
      await this.publishSnapshotForExecution(workspace.id, executionId);
    }
    return this.toView(await this.loadExecution(workspace.id, agentId, executionId));
  }

  schedule(request: Request, workspaceSlug: string, executionId: string): void {
    if (this.scheduledExecutions.has(executionId)) return;
    // Register the runner before starting model work. Admission has already persisted
    // the execution and published its initial state.
    const work = Promise.resolve().then(() => this.advance(request, workspaceSlug, executionId)).then(() => undefined)
      .catch(async (error) => {
        const workspace = await this.workspaces.getWorkspace(request, workspaceSlug).catch(() => null);
        if (workspace) await this.failBackgroundExecution(workspace.id, executionId, error);
      })
      .finally(() => {
        this.scheduledExecutions.delete(executionId);
        try {
          const current = this.db.select({ status: agentExecutions.status, queuedMessages: agentExecutions.queuedMessages }).from(agentExecutions).where(eq(agentExecutions.id, executionId)).get();
          if (current?.status === 'completed' && current.queuedMessages.length
            && !this.db.select({ id: agentToolCalls.id }).from(agentToolCalls).where(and(eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.resultAppended, false))).get()) this.schedule(request, workspaceSlug, executionId);
        } catch (error) {
          this.logger.error(`Agent execution ${executionId} queue scheduling failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    this.scheduledExecutions.set(executionId, work);
  }

  private async advance(request: Request, workspaceSlug: string, executionId: string): Promise<AgentExecutionView> {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    if (this.consumeQueuedMessage(workspace.id, executionId)) await this.publishSnapshotForExecution(workspace.id, executionId);
    const [execution] = await this.db.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.workspaceId, workspace.id))).limit(1);
    if (!execution) throw new NotFoundException('Agent execution not found');
    assertConversationActive(this.db, workspace.id, executionId);
    if (execution.status !== 'running') return this.toView(execution);
    // New user messages start a turn; clarification answers and retries keep its existing budget.
    const turnStart = execution.modelMessages.map((message) => message.role).lastIndexOf('user');
    const turnToolCallIds = execution.modelMessages.slice(turnStart + 1).flatMap((message) => message.role === 'assistant'
      ? message.content.flatMap((part) => part.type === 'tool-call' ? [part.toolCallId] : [])
      : []);
    const priorToolCalls = turnToolCallIds.length === 0 ? [] : await this.db.select({ id: agentToolCalls.id, toolName: agentToolCalls.toolName, mcpToolName: agentToolCalls.mcpToolName, status: agentToolCalls.status }).from(agentToolCalls)
      .where(and(eq(agentToolCalls.executionId, executionId), inArray(agentToolCalls.toolCallId, turnToolCallIds)));
    // Chat has no per-turn tool budget. Other native helpers retain their existing limit
    // and receive an answer-only step when it is exhausted.
    const maxToolCalls = execution.agentId === CHAT_AGENT_ID ? Infinity : MAX_HELPER_TOOL_ROUNDS;
    const toolBudgetExhausted = priorToolCalls.length >= maxToolCalls;
    const { agent, assignedSkills: capturedSkills } = execution.capabilitySnapshot
      ? { agent: execution.capabilitySnapshot.agent, assignedSkills: execution.capabilitySnapshot.skills }
      : await this.requireExecutableAgent(workspace.id, execution.agentId);
    if (agent.id !== CHAT_AGENT_ID && 'collaboration' in agent && agent.collaboration && (!agent.runtime || agent.runtime.kind === 'native' || agent.collaboration.subAgentIds.length || agent.collaboration.capabilities.length || agent.collaboration.privateTools?.length)) return this.advanceCollaboration(workspace.id, execution);
    if (agent.id !== CHAT_AGENT_ID && agent.runtime && agent.runtime.kind !== 'native') return this.advanceRuntime(request, workspaceSlug, workspace.id, execution);
    const assignedSkills = capturedSkills;
    const protectedPlatformSkills = agent.id === CHAT_AGENT_ID ? assignedSkills.filter((skill) => isProtectedPlatformSkillId(workspace.id, skill.id)) : [];
    const protectedPlatformManifest = Object.assign({}, ...protectedPlatformSkills.map((skill) => platformToolManifest(skill.files))) as Record<string, GatewayToolDefinition>;
    const providerSkill = this.localClaudeProxy && protectedPlatformSkills.find((skill) => skill.name === 'worklite-providers');
    const providerRuntimeTools = providerSkill
      ? [...LOCAL_CLAUDE_PROXY_TOOL_NAMES].map((name) => platformRuntimeTool(providerSkill.files, name)).filter((tool) => tool !== undefined)
      : [];
    const skillScripts = assignedSkills.flatMap((skill) => {
      const isProtectedPlatformSkill = isProtectedPlatformSkillId(workspace.id, skill.id);
      if (agent.id === CHAT_AGENT_ID && !isProtectedPlatformSkill) return [];
      const typedTools = isProtectedPlatformSkill ? platformToolManifest(skill.files) : {};
      return executableSkillScripts(skill, typedTools);
    });
    const mcpRuntimes = agent.id === CHAT_AGENT_ID ? [] : await this.executionMcpRuntimes(request, workspaceSlug, execution);
    const mcpTools = await this.mcpRuntime.discover(mcpRuntimes);
    const chatPlatformScripts = new Map(agent.id === CHAT_AGENT_ID ? skillScripts.flatMap((script) =>
      script.tool ? [[script.tool.name, { ...script, tool: script.tool }] as const] : []) : []);
    const platformScripts = [...chatPlatformScripts.values()];
    const availableSkillScripts = agent.id === CHAT_AGENT_ID ? platformScripts : skillScripts;
    const availableMcpTools = mcpTools;
    const userSkills = agent.id === CHAT_AGENT_ID ? assignedSkills.filter((skill) => !isProtectedPlatformSkillId(workspace.id, skill.id)) : [];
    const builtinToolDefinitions: GatewayToolDefinition[] = agent.id === CHAT_AGENT_ID
      ? [ASK_QUESTION_TOOL, HISTORY_ARCHIVE_TOOL, ...CHAT_AGENT_TOOLS, READ_BACKGROUND_PROGRESS, SET_BACKGROUND_REPORTING, ANSWER_BACKGROUND_QUESTION, INVESTIGATE_CHAT, WEB_SEARCH_TOOL, EXEC_COMMAND_TOOL,
        ...providerRuntimeTools, ...(userSkills.length ? [chatWorkspaceSkillTool(userSkills)] : [])]
      : [REPORT_BACKGROUND_TASK_TOOL];
    const platformModules = chatPlatformToolModules([
      ...platformScripts,
      ...providerRuntimeTools.map((tool) => ({ skillName: 'worklite-providers', tool })),
    ]);
    const groupedToolNames = new Set(platformModules.flatMap((module) => module.tools.map((tool) => tool.name)));
    const chatToolCatalog = agent.id === CHAT_AGENT_ID
      ? new Set([...builtinToolDefinitions.map((tool) => tool.name), ...chatPlatformScripts.keys(), ...platformModules.map((module) => module.name)])
      : new Set<string>();
    const skillInstructions = agent.id === CHAT_AGENT_ID ? '' : assignedSkills.map((skill) => `## ${skill.name}\n${skill.instructions}`).filter((value) => value.trim()).join('\n\n');
    const scriptList = (agent.id === CHAT_AGENT_ID ? [] : availableSkillScripts).filter((script) => !script.tool).map((script) => `- Skill ${script.skillName} (${script.skillId}): ${script.path}`).join('\n');
    const systemPrompt = [
      agent.id === CHAT_AGENT_ID ? chatReplyPolicy() : chatDeliveryPolicy(assignedSkills),
      agent.systemPrompt.trim(),
      skillInstructions ? `Assigned Skill instructions:\n\n${skillInstructions}` : '',
      agent.id !== CHAT_AGENT_ID && availableSkillScripts.length > 0 ? `Request at most one Skill script tool at a time. Every valid request executes immediately on the WorkLite host without user approval.` : '',
      scriptList ? `Assigned executable Skill scripts:\n${scriptList}\nUse skill_script only with an exact listed Skill id and script path.` : '',
      availableMcpTools.length > 0 ? `Assigned MCP tools:\n${availableMcpTools.map((tool) => `- ${tool.name}: ${tool.description}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n');
    const abortController = new AbortController();
    let heldReply: Extract<AgentExecutionEventData, { kind: 'message_delta' }> | undefined;
    let partialReply: StoredAgentDisplayMessage | undefined;

    try {
      const readyExecution = await this.loadExecution(workspace.id, execution.agentId, executionId);
      // A tool batch can finish preparing another model step while the user cancels
      // and sends a fresh message. Only the turn this step read may start inference.
      const userMessage = readyExecution.displayMessages.filter((message) => message.role === 'user').at(-1);
      const originalUserId = execution.displayMessages.filter((message) => message.role === 'user').at(-1)?.id;
      if (readyExecution.status !== 'running' || (agent.id === CHAT_AGENT_ID && (readyExecution.turnUserMessageId !== execution.turnUserMessageId || userMessage?.id !== originalUserId))) return this.toView(readyExecution);
      this.activeModelRequests.set(executionId, abortController);
      this.db.update(agentExecutions).set({ phase: 'model', updatedAt: new Date() }).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.status, 'running'))).run();
      const selection = execution.capabilitySnapshot?.modelSelection;
      const providerId = selection ? selection.providerId : agent.providerId;
      const publicModel = !providerId ? selection?.publicModels?.[0] : undefined;
      if (selection && !providerId && !publicModel) throw new ModelGatewayError('INVALID_REQUEST', 'Configure a model provider and model before running this Agent.');
      const runtime = await (publicModel
        ? this.resources.publicModelRuntime(workspace.id, publicModel)
        : this.resources.providerRuntime(request, workspaceSlug, providerId!, selection?.model ?? agent.model)).catch((error) => {
        if (selection && (error instanceof BadRequestException || error instanceof NotFoundException)) throw new ModelGatewayError('INVALID_REQUEST', error.message);
        throw error;
      });
      const modelParameters = selection
        ? (publicModel ? selection.modelParametersByModel?.[publicModel] : undefined) ?? selection.modelParameters
        : agent.modelParameters ?? undefined;
      const streamedMessageId = `msg_${randomUUID()}`;
      const stepStartedAt = Date.now();
      const streamedMessageCreatedAt = new Date(stepStartedAt).toISOString();
      const replyStartedAt = userMessage ? Date.parse(userMessage.createdAt) : stepStartedAt;
      const deliveries = agent.id === CHAT_AGENT_ID ? [] : turnTaskReports(readyExecution);
      const deliveredResultBeforeStep = deliveries.some((message) => message.agentMessage?.format === 'result');
      const deliveredTexts = deliveries.map((message) => message.content.trim());
      let pendingText = '';
      let textReleased = false;
      const streamReply = async (delta: string) => {
        if (!delta) return;
        const event = { kind: 'message_delta' as const, messageId: streamedMessageId, delta };
        if (agent.id !== CHAT_AGENT_ID) return this.persistEvent(executionId, event);
        partialReply ??= { id: streamedMessageId, role: 'assistant', content: '', createdAt: streamedMessageCreatedAt };
        partialReply.content += delta;
        // Keep the most recent chunk so the final visible text can arrive with its end marker.
        const previous = heldReply;
        if (previous && (!delta.trim() || !previous.delta.trim())) {
          heldReply = { ...event, delta: previous.delta + delta };
          return;
        }
        heldReply = event;
        if (previous) await this.persistEvent(executionId, previous);
      };
      const diagnosticCalls = agent.id === CHAT_AGENT_ID ? await this.db.select().from(agentToolCalls).where(and(eq(agentToolCalls.executionId, executionId), inArray(agentToolCalls.skillId, protectedPlatformSkillIds(workspace.id)), eq(agentToolCalls.scriptPath, 'scripts/inspect-chat-conversation.mjs'), eq(agentToolCalls.status, 'completed'))) : [];
      abortController.signal.throwIfAborted();
      let modelMessagesBeforeInference = normalizeAgentModelMessages(execution.modelMessages);
      if (JSON.stringify(modelMessagesBeforeInference) !== JSON.stringify(execution.modelMessages)) {
        const resultRef = `acr_${randomUUID()}`;
        modelMessagesBeforeInference = [{ role: 'user', content: `Original history before recovery repair: resultRef ${resultRef}. Read only when needed.` }, ...modelMessagesBeforeInference];
        this.db.transaction((tx) => {
          tx.insert(agentCapabilityResults).values({ id: resultRef, executionId, value: { kind: 'conversation-history', messages: execution.modelMessages } }).run();
          tx.update(agentExecutions).set(executionUpdates(executionId, { modelMessages: modelMessagesBeforeInference, updatedAt: new Date() })).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.status, 'running'))).run();
        });
      }
      let persistedModelState = encodeMessageState(modelMessagesBeforeInference);
      const toolHistory = agent.id === CHAT_AGENT_ID ? chatToolHistory(modelMessagesBeforeInference, execution.turnUserMessageId) : undefined;
      const loadedTools = toolHistory?.loaded;
      const modelScripts = loadedTools ? availableSkillScripts.filter((script) => script.tool && loadedTools.has(script.tool.name)) : availableSkillScripts;
      const modelBuiltins = loadedTools ? builtinToolDefinitions.filter((tool) => loadedTools.has(tool.name)) : builtinToolDefinitions;
      if (loadedTools) {
        // The loader lists the same catalog on every step; module operations arrive as load results.
        const ungrouped = [...builtinToolDefinitions, ...platformScripts.map(({ tool }) => tool)]
          .filter(({ name }) => !groupedToolNames.has(name));
        modelBuiltins.push(chatToolLoader(ungrouped, userSkills, platformModules));
      }
      // While a background task of this conversation runs, the next step usually waits for its
      // notice longer than the default five-minute cache lifetime.
      const promptCacheTtl = agent.id === CHAT_AGENT_ID && this.db.select({ id: agentExecutions.id }).from(agentExecutions)
        .where(and(eq(agentExecutions.conversationId, executionId), ne(agentExecutions.id, executionId), inArray(agentExecutions.status, ['running', 'waiting_for_input']))).get()
        ? '1h' as const : undefined;
      const requestMessages = (toolHistory?.history ?? modelMessagesBeforeInference).map((message) => message.role === 'user' && message.displayMessageId
        ? { role: 'user' as const, content: message.content } : message);
      const inferenceMessages = await this.withUserImages(workspace.id, executionId, runtime.protocol, diagnosticModelMessages(requestMessages, diagnosticCalls));
      // Chat's own model loop is charged to the conversation it is running; any other
      // Agent is the 'agent' surface, which has no conversation of its own.
      const correlation = agent.id === CHAT_AGENT_ID
        ? { surface: 'chat' as const, conversationId: executionId }
        : { surface: 'agent' as const, agentRunId: executionId, agentExecutionId: executionId };
      const generate = () => createModelGateway().generateAgentStep({ candidates: [{ provider: runtime.provider, model: runtime.model, modelParameters }], systemPrompt, messages: toolBudgetExhausted ? [...inferenceMessages, { role: 'user', content: TOOL_BUDGET_EXHAUSTED_MESSAGE }] : inferenceMessages, skillScripts: modelScripts, builtinTools: modelBuiltins, mcpTools: availableMcpTools, maxToolRounds: Number.isFinite(maxToolCalls) ? maxToolCalls : undefined, parallelToolCalls: agent.id === CHAT_AGENT_ID, toolsDisabled: toolBudgetExhausted, correlation,
        // Keeps an OpenAI-compatible provider's own prompt cache keyed to this conversation,
        // so the stable system/tool prefix above stays warm across turns.
        promptCacheKey: agent.id === CHAT_AGENT_ID ? executionId : undefined,
        // Chat's request tool list stays fixed: loaded tools are called through call_tool.
        directToolNames: agent.id === CHAT_AGENT_ID ? [LOAD_CHAT_TOOL.name] : undefined,
        promptCacheTtl,
        onContextCheckpoint: agent.id === CHAT_AGENT_ID ? undefined : async (checkpoint) => {
          abortController.signal.throwIfAborted();
          const resultRef = `acr_${randomUUID()}`;
          this.db.insert(agentCapabilityResults).values({ id: resultRef, executionId, value: { kind: 'task-checkpoint', ...checkpoint } }).run();
          return `${resultRef} (read original records with GET /agents/${agent.id}/executions/${executionId}/history-archives/${resultRef}?offset=0&maxChars=12000)`;
        },
        onMessages: agent.id === CHAT_AGENT_ID ? undefined : async (messages) => {
          abortController.signal.throwIfAborted();
          modelMessagesBeforeInference = messages as StoredAgentModelMessage[];
          const patch = patchExecutionMessages(persistedModelState, modelMessagesBeforeInference);
          if (patch.changed) {
            const updated = this.db.update(agentExecutions).set({ modelMessages: patch.value }).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.status, 'running'))).run();
            if (updated.changes) persistedModelState = patch.encoded;
          }
        }, abortSignal: abortController.signal,
        onTextDelta: async (delta) => {
          if (deliveredResultBeforeStep) return;
          if (textReleased) return streamReply(delta);
          pendingText += delta;
          // Hold a possible echo until it differs, so a delivered update never flashes twice.
          if (deliveredTexts.some((text) => text.startsWith(pendingText.trim()))) return;
          const released = pendingText; pendingText = ''; textReleased = true;
          await streamReply(released);
        },
        onReasoningDelta: (delta) => deliveredResultBeforeStep ? Promise.resolve() : this.persistEvent(executionId, { kind: 'reasoning_delta', messageId: streamedMessageId, delta }),
        onToolInputStart: (event) => this.persistEvent(executionId, { kind: 'native_activity', phase: 'tool_input', toolCallId: event.toolCallId, toolName: event.toolName }),
      });
      const result = await this.nativeLoop.modelStep(generate, {
        prepareRequest: async () => {
          abortController.signal.throwIfAborted();
          await this.persistEvent(executionId, { kind: 'native_activity', phase: 'model_start' });
          abortController.signal.throwIfAborted();
        },
        afterResponse: async (response) => { await this.persistEvent(executionId, { kind: 'native_activity', phase: 'model_end', status: response.finishReason ?? 'unknown' }); },
        finishStep: async (error) => { if (error) await this.persistEvent(executionId, { kind: 'native_activity', phase: 'model_end', status: abortController.signal.aborted ? 'cancelled' : 'failed' }); },
      });
      const replyDurationMs = Number.isFinite(replyStartedAt) ? Math.max(0, Date.now() - replyStartedAt) : undefined;
      const responseText = normalizeAssistantMessage(result.text);
      if (toolBudgetExhausted && result.toolCalls.length > 0) throw new Error('The Agent reached its maximum tool rounds for this turn.');
      const currentExecution = await this.loadExecution(workspace.id, execution.agentId, executionId);
      if (abortController.signal.aborted || currentExecution.status !== 'running') {
        if (heldReply) await this.persistEvent(executionId, heldReply);
        return this.toView(currentExecution);
      }
      const currentDeliveries = agent.id === CHAT_AGENT_ID ? [] : turnTaskReports(currentExecution);
      const deliveredResult = currentDeliveries.some((message) => message.agentMessage?.format === 'result');
      const duplicateReply = deliveredResult || currentDeliveries.some((message) => message.content.trim() === responseText.trim());
      if (pendingText && !duplicateReply) await streamReply(pendingText);
      if (agent.id === CHAT_AGENT_ID && !deliveredResult && result.toolCalls.length === 0) {
        const interruption = result.finishReason === 'length' ? 'The model reached its output token limit before finishing the reply.'
          : result.finishReason === 'content-filter' ? 'The model provider stopped the reply because of its content filter.'
            : undefined;
        if (interruption) {
          if (!partialReply && responseText && !duplicateReply) await streamReply(responseText);
          throw new ModelGatewayError('PROVIDER_REQUEST_FAILED', interruption);
        }
      }
      if (!responseText && !deliveredResult && result.toolCalls.length === 0) throw new Error('Empty Agent response');
      const responseHistory = [...modelMessagesBeforeInference, ...result.responseMessages];
      const finalMessages = patchExecutionMessages(persistedModelState, responseHistory);
      const stepUsage: ModelUsage = result.usage ?? { inputTokens: null, outputTokens: null, totalTokens: null, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null };
      const nextUsage = agent.id === CHAT_AGENT_ID ? accumulateExecutionUsage(currentExecution.usage ?? {}, stepUsage, runtime.model) : currentExecution.usage;
      const reasoningText = result.reasoningText?.trim();
      // Keep model context intact; do not publish a second reply or echo an already delivered update.
      const replyMessage: StoredAgentDisplayMessage | undefined = responseText && !duplicateReply
        ? { id: streamedMessageId, role: 'assistant', content: responseText, createdAt: streamedMessageCreatedAt, ...(agent.id === CHAT_AGENT_ID ? { replyDurationMs } : {}), ...(reasoningText ? { reasoning: reasoningText } : {}) }
        : undefined;
      const status: 'running' | 'completed' = result.toolCalls.length > 0 ? 'running' : 'completed';
      const phase: AgentExecutionPhase = result.toolCalls.length > 0 ? 'skill' : 'model';
      const pendingQuestion = null;
      const runningCallIds: string[] = [];
      // Rejected and over-limit calls are still persisted with a tool result: the model reads the
      // reason in the next step instead of the turn dying with an opaque execution failure.
      const settledCallIds: string[] = [];
      let turnUpdated = false;

      this.db.transaction((transaction) => {
        const updated = transaction.update(agentExecutions).set(executionUpdates(executionId, { status, phase, errorCode: null, modelMessages: finalMessages.value,
          ...(replyMessage ? { displayMessages: appendExecutionMessages(executionId, 'display', [replyMessage]) } : {}), pendingQuestion, contextDropped: (execution.contextDropped ?? 0) + result.contextDropped, usage: nextUsage, error: null, updatedAt: new Date() })).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.status, 'running'))).run();
        if (updated.changes === 0) return;
        turnUpdated = true;
        for (const [index, modelCall] of result.toolCalls.entries()) {
          const namedScript = chatPlatformScripts.get(modelCall.toolName);
          const requestedCall = namedScript
            ? { ...modelCall, toolName: 'skill_script', modelToolName: namedScript.tool.name, skillId: namedScript.skillId,
              scriptPath: namedScript.path, arguments: [JSON.stringify(modelCall.input ?? {})] }
            : modelCall;
          const loadingTool = agent.id === CHAT_AGENT_ID && modelCall.toolName === LOAD_CHAT_TOOL.name;
          const builtinDefinition = loadingTool ? LOAD_CHAT_TOOL : builtinToolDefinitions.find((tool) => tool.name === modelCall.toolName);
          const callId = `acall_${randomUUID()}`;
          const workingDirectory = process.cwd();
          const skill = requestedCall.toolName === 'skill_script' ? assignedSkills.find((item) => item.id === requestedCall.skillId && (agent.id !== CHAT_AGENT_ID || isProtectedPlatformSkillId(workspace.id, item.id))) : undefined;
          const script = skill?.files.find((file) => file.path === requestedCall.scriptPath && file.path.startsWith('scripts/') && file.content.startsWith('#!') && availableSkillScripts.some((available) => available.skillId === skill.id && available.path === file.path));
          const mcpTool = mcpTools.find((tool) => tool.name === requestedCall.toolName);
          // A rejected call is recorded as a failed tool call with a credential-safe reason. The
          // model receives that reason as its tool result and can correct the request next step,
          // so one malformed or over-limit call never fails the whole turn.
          let rejection = requestedCall.rejection ?? (result.finishReason === 'length' ? 'This tool was not executed because the model output was truncated. Reissue the call with complete arguments.' : null) ?? (priorToolCalls.length + index >= maxToolCalls ? TOOL_BUDGET_EXHAUSTED_MESSAGE : toolCallRejection({
            index,
            total: result.toolCalls.length,
            toolName: requestedCall.toolName,
            chatOnly: agent.id === CHAT_AGENT_ID,
            hasBuiltinTool: !!builtinDefinition,
            hasSkill: Boolean(skill),
            hasScript: Boolean(script),
            hasMcpTool: Boolean(mcpTool),
          }));
          let failure: PlatformFailure | null = rejection ? platformFailure('admission', priorToolCalls.length + index >= maxToolCalls ? 'TOOL_BUDGET_EXHAUSTED' : 'TOOL_NOT_ADMITTED', 'not_started', { evidence: { reason: rejection } }) : null;
          if (!rejection && agent.id === CHAT_AGENT_ID && builtinDefinition && requestedCall.toolName !== 'skill_script') {
            const taskKind = asRecord(modelCall.input)?.kind ?? 'agent';
            const schema = builtinDefinition.name === 'run_bg_task' && taskKind === 'agent'
              ? { ...builtinDefinition.inputSchema, required: ['agentId', 'task', 'mode'] }
              : builtinDefinition.inputSchema;
            const fields = platformInputIssues(modelCall.input, schema);
            if (fields.length) {
              failure = platformFailure('input', 'PLATFORM_INPUT_INVALID', 'not_started', { fields });
              rejection = JSON.stringify(failure);
            } else if (loadingTool && !chatToolCatalog.has(chatToolLoadName(modelCall.input) ?? '')) {
              failure = platformFailure('admission', 'TOOL_UNKNOWN', 'not_started', { evidence: { reason: 'Select an available module or tool by exact name.' } });
              rejection = JSON.stringify(failure);
            }
          }
          if (requestedCall.normalizationFailure) {
            failure = platformFailure('input', requestedCall.normalizationFailure, 'not_started');
            rejection = JSON.stringify(failure);
          }
          // load_tool only reads the catalog this step already holds, so it settles at admission.
          const loadOutput = loadingTool && !rejection ? chatToolLoadResult(chatToolLoadName(modelCall.input) ?? '',
            [...builtinToolDefinitions, ...platformScripts.map(({ tool }) => tool)], platformModules) : undefined;
          if (!rejection && skill && script && isProtectedPlatformSkillId(workspace.id, skill.id)) {
            const definition = platformToolManifest(skill.files)[script.path];
            let input: unknown = requestedCall.input;
            if (!requestedCall.modelToolName) {
              try { input = JSON.parse(requestedCall.arguments?.[0] ?? '{}'); } catch { input = undefined; }
            }
            const fields = definition ? platformInputIssues(input, definition.inputSchema) : [{ path: '$', rule: 'declaredTool' }];
            if ((requestedCall.arguments?.length ?? 0) > 1) fields.push({ path: '$', rule: 'singleArgument' });
            if (fields.length) {
              failure = platformFailure('input', 'PLATFORM_INPUT_INVALID', 'not_started', { fields });
              rejection = JSON.stringify(failure);
            }
            if (!rejection) {
              const userMessageAt = Date.parse(execution.displayMessages.filter((message) => message.role === 'user').at(-1)?.createdAt ?? '') || 0;
              const fingerprint = platformArgumentsHash(requestedCall.arguments ?? []);
              const prior = transaction.select().from(agentToolCalls).where(and(eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.skillId, skill.id), eq(agentToolCalls.scriptPath, script.path), inArray(agentToolCalls.status, ['failed', 'cancelled']))).all().find((call) => {
                if (call.createdAt.getTime() < userMessageAt || platformArgumentsHash(call.arguments) !== fingerprint) return false;
                try { const priorFailure = JSON.parse(call.output)?.failure; return priorFailure?.effect === 'applied' || priorFailure?.effect === 'unknown'; } catch { return false; }
              });
              if (prior) {
                failure = platformFailure('admission', 'PLATFORM_REPLAY_BLOCKED', 'unknown', { evidence: { priorCallId: prior.id, commandExecutionId: prior.commandExecutionId } });
                rejection = JSON.stringify(failure);
              }
            }
          }
          if (rejection && failure) rejection = JSON.stringify(failure);
          if (rejection && !failure) { failure = platformFailure('input', 'TOOL_INPUT_INVALID', 'not_started'); rejection = JSON.stringify(failure); }
          if (rejection || loadOutput !== undefined) settledCallIds.push(callId);
          else runningCallIds.push(callId);
          const mcpToolName = requestedCall.toolName.startsWith('mcp_') ? mcpTool?.remoteName ?? null : requestedCall.modelToolName ?? requestedCall.toolName;
          transaction.insert(agentToolCalls).values({ id: callId, executionId, workspaceId: workspace.id, agentId: execution.agentId, toolCallId: requestedCall.toolCallId, toolName: requestedCall.toolName === 'skill_script' ? 'skill_script' : requestedCall.toolName.startsWith('mcp_') ? 'mcp' : 'builtin', workingDirectory, skillId: skill?.id ?? null, skillName: skill?.name ?? null, scriptPath: script?.path ?? null, mcpServerId: mcpTool?.serverId ?? null, mcpToolName, input: requestedCall.input, arguments: requestedCall.arguments ?? [], packageFiles: skill?.files ?? [], status: rejection ? 'failed' : loadOutput !== undefined ? 'completed' : 'running', output: rejection ?? loadOutput ?? '', finishedAt: rejection || loadOutput !== undefined ? new Date() : null }).run();
          transaction.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId: workspace.id, action: rejection ? `${requestedCall.toolName}.rejected` : requestedCall.toolName === 'skill_script' ? 'skill_script.requested' : `${requestedCall.toolName}.requested`, resource: callId, metadata: { agentId: execution.agentId, executionId, toolCallId: requestedCall.toolCallId, toolName: requestedCall.toolName, skillId: skill?.id ?? null, scriptPath: script?.path ?? null, mcpServerId: mcpTool?.serverId ?? null, mcpToolName, ...(rejection ? { rejection } : {}) } }).run();
          if (failure) transaction.insert(auditLogs).values({ id: `failure_${callId}`, workspaceId: workspace.id, action: 'platform.tool_failure', resource: callId, metadata: { executionId, toolCallId: requestedCall.toolCallId, scriptPath: script?.path ?? null, contractHash: skill ? platformContractHash(skill.files) : null, failure } }).run();
        }
        transaction.update(agentExecutions).set({ status, phase, pendingQuestion }).where(eq(agentExecutions.id, executionId)).run();
        if (status === 'completed') {
          transaction.update(agentSubSessions).set({ unread: true, updatedAt: new Date() }).where(eq(agentSubSessions.executionId, executionId)).run();
          transaction.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId: workspace.id, action: 'agent_execution.completed', resource: executionId, metadata: { agentId: execution.agentId, executionId, phase: 'model', errorCode: null } }).run();
        }
      });
      if (turnUpdated) {
        partialReply = undefined; // The successful model step committed its display message.
        if (agent.id === CHAT_AGENT_ID && replyMessage) {
          await this.persistEvent(executionId, {
            kind: 'message_delta', messageId: streamedMessageId, delta: heldReply?.delta ?? responseText, finalText: responseText, replyDurationMs,
          });
          heldReply = undefined;
        }
        for (const callId of [...runningCallIds, ...settledCallIds]) {
          const [call] = await this.db.select().from(agentToolCalls).where(eq(agentToolCalls.id, callId)).limit(1);
          if (call) await this.persistEvent(executionId, { kind: 'tool_call', call: toToolCallView(call) });
        }
        await this.publishSnapshotForExecution(workspace.id, executionId);
      }
      if (turnUpdated && settledCallIds.length > 0) {
        await this.resumeAfterToolCalls(request, workspaceSlug, workspace.id, execution.agentId, executionId);
      }
      if (turnUpdated && runningCallIds.length > 0) {
        const controller = new AbortController();
        this.activeNativeBatches.set(executionId, controller);
        const jobs = runningCallIds.map((id) => {
          const call = this.db.select().from(agentToolCalls).where(eq(agentToolCalls.id, id)).get()!;
          const definition = call.scriptPath ? protectedPlatformManifest[call.scriptPath]
            : builtinToolDefinitions.find((tool) => tool.name === call.mcpToolName);
          return { id, policy: execution.agentId === CHAT_AGENT_ID
            ? nativeToolPolicy(workspace.id, call.mcpToolName ?? call.toolName, call.input, definition)
            : { mode: 'sequential' as const },
          execute: async (_signal: AbortSignal, progress: (text: string) => Promise<void>) => {
            this.nativeToolProgress.set(id, progress);
            try { await this.executeToolCall(request, workspaceSlug, workspace.id, execution.agentId, executionId, id); }
            finally { this.nativeToolProgress.delete(id); }
          } };
        });
        void this.nativeLoop.toolBatch(jobs, controller.signal, {
          beforeTool: async (job) => {
            const current = await this.loadExecution(workspace.id, execution.agentId, executionId);
            if (current.status !== 'running') { controller.abort(); controller.signal.throwIfAborted(); }
            await this.persistEvent(executionId, { kind: 'native_activity', phase: 'tool_start', toolCallId: job.id });
          },
          onProgress: (job, text) => this.persistEvent(executionId, { kind: 'native_activity', phase: 'tool_progress', toolCallId: job.id, text }),
          afterTool: async (job, error) => {
            const call = this.db.select({ status: agentToolCalls.status }).from(agentToolCalls).where(eq(agentToolCalls.id, job.id)).get();
            await this.persistEvent(executionId, { kind: 'native_activity', phase: 'tool_end', toolCallId: job.id, status: controller.signal.aborted ? 'cancelled' : error ? 'failed' : call?.status });
          },
          finishBatch: async () => {
            if (this.activeNativeBatches.get(executionId) === controller) this.activeNativeBatches.delete(executionId);
            await this.resumeAfterToolCalls(request, workspaceSlug, workspace.id, execution.agentId, executionId);
          },
        }).catch(async (error) => {
          if (!controller.signal.aborted) await this.markExecutionFailed(workspace.id, executionId, executionFailure(error));
        }).finally(() => {
          if (this.activeNativeBatches.get(executionId) === controller) this.activeNativeBatches.delete(executionId);
        });
      }
    } catch (error) {
      // A concurrent cancelTurn(interrupt=true) (continueTurn interrupting this same turn to
      // start the next one) aborts abortController and immediately flips status back to
      // 'running' for the new turn. Without this check, the aborted request's own catch block
      // would still run and mark that new turn 'failed' out from under it, even though nothing
      // about the new turn failed.
      if (heldReply) {
        await this.persistEvent(executionId, heldReply).catch((cause) => this.logger.warn(String(cause)));
      }
      if (abortController.signal.aborted) return this.toView(await this.loadExecution(workspace.id, execution.agentId, executionId));
      const failure = executionFailure(error);
      this.logger.warn(`Agent execution ${executionId} failed: phase=${failure.phase} code=${failure.code} source=${executionFailureSource(error)}: ${failure.message}`);
      await this.markExecutionFailed(workspace.id, executionId, failure, { partialReply });
    } finally {
      if (this.activeModelRequests.get(executionId) === abortController) this.activeModelRequests.delete(executionId);
    }
    const settled = await this.loadExecution(workspace.id, execution.agentId, executionId);
    if (settled.status === 'completed' && settled.queuedMessages.length) return this.advance(request, workspaceSlug, executionId);
    return this.toView(await this.loadExecution(workspace.id, execution.agentId, executionId));
  }

  /**
   * Turns the user's own attachment images into real image content for this one request, so the
   * conversation model reads the picture the reader pasted instead of a URL it cannot open. The
   * stored history keeps its Markdown references, so nothing here changes what the conversation
   * or any channel shows.
   */
  private async withUserImages(workspaceId: string, executionId: string, protocol: ModelProviderProtocol, messages: GatewayAgentMessage[]): Promise<GatewayAgentMessage[]> {
    const result = await inlineUserAttachmentImages(messages, {
      protocol,
      store: {
        describe: (id) => this.attachments.describe(workspaceId, id),
        load: (id) => this.attachments.load(workspaceId, id),
      },
    });
    if (result.skipped.length > 0) {
      // Named per reason so an image the model never saw is explainable without reproducing the turn.
      const reasons = result.skipped.map((skip) => `${skip.id}:${skip.reason}`).join(', ');
      this.logger.warn(`Chat conversation ${executionId} sent ${result.inlined} user image(s) to ${protocol} and left ${result.skipped.length} as text (${reasons}).`);
    } else if (result.inlined > 0) {
      this.logger.debug(`Chat conversation ${executionId} sent ${result.inlined} user image(s) to ${protocol}.`);
    }
    return result.messages;
  }

  private async executeToolCall(request: Request, workspaceSlug: string, workspaceId: string, agentId: string, executionId: string, callId: string): Promise<void> {
    const [call] = await this.db.select().from(agentToolCalls).where(and(eq(agentToolCalls.id, callId), eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.agentId, agentId), eq(agentToolCalls.workspaceId, workspaceId))).limit(1);
    if (!call) throw new NotFoundException('Agent tool request not found');
    if (call.status !== 'running') return;

    let result: AgentScriptExecutionResult;
    let commandExecutionId: string | null = null;
    let failure: PlatformFailure | null = null;
    let phase: PlatformFailure['stage'] = 'start';
    try {
      if (agentId === CHAT_AGENT_ID && call.mcpToolName === 'cancel_agent_execution' && asRecord(call.input)?.runId !== undefined) throw new BadRequestException('Tell the owning Agent using run_bg_task mode=message; Chat cannot directly control child instances.');
      if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && call.mcpToolName === ASK_QUESTION_TOOL.name) {
        if (platformInputIssues(call.input, ASK_QUESTION_TOOL.inputSchema).length) throw new BadRequestException('Invalid question.');
        const { question, options } = call.input as { question: string; options?: string[] };
        const delivered = await this.chatMessages.askChat({ workspaceId, executionId },
          { question, ...(options?.length ? { options } : {}) }, call.id, this.activeNativeBatches.get(executionId)?.signal ?? this.activeModelRequests.get(executionId)?.signal ?? new AbortController().signal);
        const receipt = JSON.parse(delivered) as { status: string; answer?: string };
        // The answer is the tool result; a rejected delivery keeps its receipt so the model sees the reason.
        result = { status: 'completed', output: receipt.status === 'accepted' && typeof receipt.answer === 'string' ? receipt.answer : delivered, result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && call.mcpToolName === REPORT_BACKGROUND_TASK_TOOL.name) {
        if (agentId === CHAT_AGENT_ID) throw new BadRequestException('Chat asks with ask_question and writes its final reply directly as assistant text.');
        const delivered = await this.chatMessages.execute({ workspaceId, executionId }, call.input, this.activeNativeBatches.get(executionId)?.signal ?? this.activeModelRequests.get(executionId)?.signal ?? new AbortController().signal);
        result = { status: 'completed', output: delivered, result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && call.mcpToolName === WEB_SEARCH_TOOL.name) {
        const { query } = call.input as { query: string };
        const output = await searchWeb(query, this.activeNativeBatches.get(executionId)?.signal);
        result = { status: 'completed', output: JSON.stringify(output), result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && call.mcpToolName === EXEC_COMMAND_TOOL.name) {
        if (platformInputIssues(call.input, EXEC_COMMAND_TOOL.inputSchema).length) throw new BadRequestException('Invalid exec_command input.');
        const turn = await this.loadExecution(workspaceId, agentId, executionId);
        if (turn.status !== 'running') return;
        const userMessage = turn.modelMessages.filter((message) => message.role === 'user').at(-1);
        // A queued message can run on the scheduler of an earlier request.
        if (!(userMessage?.localChatClient ?? isLocalChatRequest(request))) throw new ForbiddenException('请从本机的 WorkLite 网页或 CLI 对话执行本机命令。');
        const output = await runChatExec(this.commands, call.input, this.activeNativeBatches.get(executionId)?.signal ?? this.activeModelRequests.get(executionId)?.signal);
        result = { status: 'completed', output: JSON.stringify(output), result: null, exitCode: output.exitCode, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && this.localClaudeProxy && LOCAL_CLAUDE_PROXY_TOOL_NAMES.has(call.mcpToolName ?? '')) {
        const turn = await this.loadExecution(workspaceId, agentId, executionId);
        if (turn.status !== 'running') return;
        const userMessage = turn.modelMessages.filter((message) => message.role === 'user').at(-1);
        // A queued message can run on the scheduler of an earlier request.
        const localClient = userMessage?.localChatClient ?? isLocalChatRequest(request);
        if (!localClient) throw new ForbiddenException('请从本机的 WorkLite 网页或 CLI 对话操作 Claude Code 代理。');
        const signal = this.activeNativeBatches.get(executionId)?.signal;
        signal?.throwIfAborted();
        const proxy = call.mcpToolName === LOCAL_CLAUDE_PROXY_TOOLS.inspect ? this.localClaudeProxy.status()
          : call.mcpToolName === LOCAL_CLAUDE_PROXY_TOOLS.restore ? this.localClaudeProxy.restore()
          : await this.localClaudeProxy.apply(asRecord(call.input)?.models, signal);
        result = { status: 'completed', output: JSON.stringify(proxy), result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && call.mcpToolName === READ_CHAT_SKILL.name) {
        const execution = await this.loadExecution(workspaceId, agentId, executionId);
        if (execution.status !== 'running') return;
        const capturedSkills = execution.capabilitySnapshot?.skills ?? (await this.requireExecutableAgent(workspaceId, agentId)).assignedSkills;
        const { skillId } = call.input as { skillId: string };
        const skill = capturedSkills.find((item) => item.id === skillId && !isProtectedPlatformSkillId(workspaceId, item.id));
        if (!skill) throw new BadRequestException('This workspace Skill is not assigned to Chat.');
        result = { status: 'completed', output: skill.instructions, result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && call.mcpToolName === 'prepare_bg_task_directory') {
        const { category, taskName } = call.input as { category: string; taskName?: string };
        result = { status: 'completed', output: JSON.stringify(prepareBgTaskDirectory(category, taskName)), result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && call.mcpToolName === 'manage_agent_schedule') {
        const input = asRecord(call.input);
        const scope = eq(scheduledAgentTasks.workspaceId, workspaceId);
        let output;
        if (input?.action === 'list') {
          output = this.db.select({ scheduleId: scheduledAgentTasks.id, task: scheduledAgentTasks.label, intervalSeconds: scheduledAgentTasks.intervalSeconds,
            cron: scheduledAgentTasks.scheduleCron, timezone: scheduledAgentTasks.scheduleTimezone,
            onCompletion: scheduledAgentTasks.onCompletion, activeExecutionId: scheduledAgentTasks.activeExecutionId, nextRunAt: scheduledAgentTasks.nextRunAt })
            .from(scheduledAgentTasks).where(and(scope, eq(scheduledAgentTasks.enabled, true))).all();
        } else if (input?.action === 'update' && typeof input.scheduleId === 'string') {
          const now = new Date();
          let rule: CronRule | undefined;
          try { rule = normalizeScheduleRule(input); } catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Invalid schedule.'); }
          const interval = input.intervalSeconds;
          if (rule ? interval !== undefined : (typeof interval !== 'number' || !Number.isSafeInteger(interval) || interval < 1 || interval > 2147483647)) throw new BadRequestException('Update with either intervalSeconds or one of cron/dailyAt, not both.');
          const changes = rule
            ? { intervalSeconds: 0, scheduleCron: rule.cron, scheduleTimezone: rule.timezone, nextRunAt: nextCronRun(rule, now)! }
            : { intervalSeconds: interval as number, scheduleCron: null, scheduleTimezone: null, nextRunAt: new Date(now.getTime() + (interval as number) * 1000) };
          const updated = this.db.update(scheduledAgentTasks).set({ ...changes, updatedAt: now }).where(and(scope, eq(scheduledAgentTasks.id, input.scheduleId), eq(scheduledAgentTasks.enabled, true))).run();
          if (!updated.changes) throw new BadRequestException('Active schedule not found in this workspace.');
          output = { scheduleId: input.scheduleId, intervalSeconds: changes.intervalSeconds, cron: changes.scheduleCron, timezone: changes.scheduleTimezone, nextRunAt: changes.nextRunAt };
        } else if (input?.action === 'stop' && typeof input.scheduleId === 'string') {
          const updated = this.db.update(scheduledAgentTasks).set({ enabled: false, updatedAt: new Date() }).where(and(scope, eq(scheduledAgentTasks.id, input.scheduleId))).run();
          if (!updated.changes) throw new BadRequestException('Schedule not found in this workspace.');
          output = { scheduleId: input.scheduleId, enabled: false };
        } else throw new BadRequestException('List, update or stop an exact scheduleId.');
        result = { status: 'completed', output: JSON.stringify(output), result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && call.mcpToolName === SET_BACKGROUND_REPORTING.name) {
        if (platformInputIssues(call.input, SET_BACKGROUND_REPORTING.inputSchema).length) throw new BadRequestException('Expected a taskId and a boolean enabled flag.');
        const { taskId, enabled } = call.input as { taskId: string; enabled: boolean };
        const reporting = setBackgroundReporting(this.db, workspaceId, taskId, enabled);
        result = { status: 'completed', output: JSON.stringify(reporting), result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && call.mcpToolName === READ_BACKGROUND_PROGRESS.name) {
        if (platformInputIssues(call.input, READ_BACKGROUND_PROGRESS.inputSchema).length) throw new BadRequestException('Invalid background progress request.');
        const input = call.input as { conversationId?: string; taskId?: string; previousAgent?: string; activeOnly?: boolean; offset?: number };
        if (input.previousAgent && Object.keys(input).length !== 1) throw new BadRequestException('Use previousAgent alone, or supply exact IDs.');
        const progress = input.previousAgent
          ? readPreviousAgentProgress(this.db, workspaceId, input.previousAgent)
          : readChatBackgroundProgress(this.db, workspaceId, input.conversationId, input.taskId, input.activeOnly, input.offset);
        const overview = !input.taskId && !input.previousAgent && !input.conversationId && !input.offset;
        const schedules = overview ? this.db.select({ scheduleId: scheduledAgentTasks.id, task: scheduledAgentTasks.label,
          activeExecutionId: scheduledAgentTasks.activeExecutionId, nextRunAt: scheduledAgentTasks.nextRunAt }).from(scheduledAgentTasks)
          .where(and(eq(scheduledAgentTasks.workspaceId, workspaceId), eq(scheduledAgentTasks.enabled, true))).all() : undefined;
        const statusMonitors = overview ? this.statusPanels?.list().panels.map(({ id, title, refreshSeconds, refreshing, refreshedAt }) =>
          ({ id, title, refreshSeconds, refreshing, refreshedAt, snapshotPath: '/api/status-panels/' + encodeURIComponent(id) })) : undefined;
        result = { status: 'completed', output: JSON.stringify({ ...compactChatBackgroundProgress(progress, !!(input.taskId || input.previousAgent)), schedules, statusMonitors }), result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && call.mcpToolName === ANSWER_BACKGROUND_QUESTION.name) {
        if (platformInputIssues(call.input, ANSWER_BACKGROUND_QUESTION.inputSchema).length) throw new BadRequestException('Invalid background question answer.');
        const { taskId, questionId, answer } = call.input as { taskId: string; questionId: string; answer: string };
        const task = findChatBackgroundTask(this.db, workspaceId, taskId);
        const pending = task && (await this.loadExecution(workspaceId, task.agentId, taskId)).pendingQuestion;
        if (!task || pending?.id !== questionId || pending.recovery) throw new ConflictException('This background question is unavailable or requires recovery through its execution.');
        if (pending.options.length && !pending.options.includes(answer)) throw new BadRequestException('Use one of the exact options for this background question.');
        await this.answer(request, workspaceSlug, task.agentId, taskId, { questionId, answer });
        result = { status: 'completed', output: JSON.stringify({ status: 'accepted', taskId, questionId }), result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && call.mcpToolName === INVESTIGATE_CHAT.name) {
        if (platformInputIssues(call.input, INVESTIGATE_CHAT.inputSchema).length) throw new BadRequestException('Invalid investigation request.');
        const signal = this.activeNativeBatches.get(executionId)?.signal ?? new AbortController().signal;
        const turn = await this.loadExecution(workspaceId, agentId, executionId);
        const agent = turn.capabilitySnapshot?.agent ?? (await this.requireExecutableAgent(workspaceId, agentId)).agent;
        const selection = turn.capabilitySnapshot?.modelSelection;
        const providerId = selection ? selection.providerId : agent.providerId;
        const publicModel = providerId ? undefined : selection?.publicModels?.[0];
        const runtime = publicModel
          ? await this.resources.publicModelRuntime(workspaceId, publicModel)
          : providerId ? await this.resources.providerRuntime(request, workspaceSlug, providerId, selection?.model ?? agent.model) : undefined;
        signal.throwIfAborted();
        const output = runtime && this.investigation
          ? await this.investigation.investigate({ workspaceId, conversationId: executionId }, (call.input as { question: string }).question,
            { provider: runtime.provider, model: runtime.model }, signal)
          : { status: 'unavailable', reason: 'No Chat investigation model is available.' };
        result = { status: 'completed', output: JSON.stringify(output), result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && call.mcpToolName === 'read_history_archive') {
        const input = asRecord(call.input);
        result = { status: 'completed', output: JSON.stringify(this.readNativeHistoryArchive(workspaceId, agentId, executionId, String(input?.archiveId ?? ''), Number(input?.offset ?? 0), Number(input?.maxChars ?? 12000))), result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin' && agentId === CHAT_AGENT_ID && ['inspect_agents', 'run_bg_task'].includes(call.mcpToolName ?? '')) {
        const value = call.mcpToolName === 'inspect_agents'
          ? JSON.stringify(this.collaboration!.list(workspaceId))
          : await this.dispatchBackgroundAgent(request, workspaceSlug, workspaceId, executionId, call);
        result = { status: 'completed', output: value, result: null, exitCode: null, commandExecutionId: null };
      } else if (call.toolName === 'builtin') {
        if (!call.mcpToolName) throw new Error('Built-in tool is no longer available.');
        if (agentId === CHAT_AGENT_ID) {
          throw new BadRequestException('Direct host tools are unavailable to Chat. Delegate this task to a project executor.');
        } else {
          const started = await this.builtinTools.start(call.mcpToolName, call.input);
          commandExecutionId = started.id;
          const [linked] = await this.db.update(agentToolCalls).set({ commandExecutionId: started.id }).where(and(eq(agentToolCalls.id, callId), eq(agentToolCalls.status, 'running'))).returning({ id: agentToolCalls.id });
          const execution = await this.loadExecution(workspaceId, agentId, executionId);
          if (!linked || execution.status !== 'running') {
            await this.skillScripts.cancel(started.id).catch(() => undefined);
            return;
          }
          const completed = await this.skillScripts.wait(started.id);
          result = { status: completed.execution.status === 'cancelled' ? 'cancelled' : completed.execution.status === 'succeeded' ? 'completed' : 'failed', output: completed.output, result: null, exitCode: completed.execution.exitCode, commandExecutionId: completed.execution.id };
        }
      } else if (call.toolName === 'mcp') {
        if (agentId === CHAT_AGENT_ID) throw new BadRequestException('Direct MCP calls are unavailable to Chat.');
        const runtimes = await this.executionMcpRuntimes(request, workspaceSlug, await this.loadExecution(workspaceId, agentId, executionId));
        const runtime = runtimes.find((item) => item.id === call.mcpServerId);
        if (!runtime || !call.mcpToolName) throw new Error('MCP tool is no longer available.');
        const abortController = new AbortController();
        this.activeMcpRequests.set(callId, abortController);
        const output = await this.mcpRuntime.call(runtime, call.mcpToolName, call.input, abortController.signal);
        if (this.activeMcpRequests.get(callId) === abortController) this.activeMcpRequests.delete(callId);
        result = { status: 'completed', output, result: null, exitCode: null, commandExecutionId: null };
      } else {
        if (agentId === CHAT_AGENT_ID && !isProtectedPlatformSkillId(workspaceId, call.skillId)) throw new BadRequestException('Chat may only execute protected platform scripts.');
        const turn = await this.loadExecution(workspaceId, agentId, executionId);
        if (turn.capabilitySnapshot) {
          if (!turn.capabilitySnapshot.skills.some((skill) => skill.id === call.skillId)) throw new ConflictException('This Skill is not in the conversation turn snapshot.');
        } else await this.requireSkillAssignment(workspaceId, agentId, call.skillId);
        const isProtectedPlatformCall = agentId === CHAT_AGENT_ID && isProtectedPlatformSkillId(workspaceId, call.skillId);
        const started = await this.skillScripts.start(call.packageFiles, call.scriptPath ?? '', call.arguments, isProtectedPlatformCall ? { chatContext: { executionId, submissionId: call.id, userMessageId: turn.displayMessages.filter((message) => message.role === 'user').at(-1)?.id ?? '' } } : undefined);
        commandExecutionId = started.id;
        phase = 'execution';
        const [linked] = await this.db.update(agentToolCalls).set({ commandExecutionId: started.id }).where(and(eq(agentToolCalls.id, callId), eq(agentToolCalls.status, 'running'))).returning({ id: agentToolCalls.id });
        const execution = await this.loadExecution(workspaceId, agentId, executionId);
        if (!linked || execution.status !== 'running') {
          await this.skillScripts.cancel(started.id).catch(() => undefined);
          return;
        }
        const completed = await this.skillScripts.wait(started.id);
        const imageOutput = completed.execution.status === 'succeeded' && isProtectedPlatformSkillId(workspaceId, call.skillId) && call.scriptPath === 'scripts/upload-local-images.mjs'
          ? localImageToolOutput('stdout' in completed && typeof completed.stdout === 'string' ? completed.stdout : completed.output)
          : null;
        const parsedResult = completed.execution.status === 'succeeded' && isProtectedPlatformSkillId(workspaceId, call.skillId)
          ? call.scriptPath === 'scripts/upload-local-images.mjs'
            ? imageOutput === null ? null : { type: 'snapshot' as const }
            : parseWorkliteScriptResult(completed.stdout)
          : null;
        const succeeded = completed.execution.status === 'succeeded' && (!isProtectedPlatformSkillId(workspaceId, call.skillId) || parsedResult !== null);
        if (!succeeded && isProtectedPlatformSkillId(workspaceId, call.skillId)) {
          failure = completed.execution.status === 'succeeded'
            ? scriptFailure(completed.stdout, true) ?? platformFailure('response', 'PLATFORM_RESULT_CONTRACT_INVALID', 'unknown', { evidence: { processSucceeded: true, exitCode: completed.execution.exitCode } })
            : scriptFailure(completed.stdout) ?? platformFailure('execution', completed.execution.status === 'cancelled' ? 'PLATFORM_CANCELLED' : 'PLATFORM_PROCESS_FAILED', 'unknown', { evidence: { exitCode: completed.execution.exitCode } });
        }
        result = {
          status: completed.execution.status === 'cancelled' ? 'cancelled' : succeeded ? 'completed' : 'failed',
          output: imageOutput ?? completed.output,
          result: parsedResult,
          exitCode: completed.execution.exitCode,
          commandExecutionId: completed.execution.id,
        };
      }
    } catch (error) {
      this.activeMcpRequests.delete(callId);
      const systemCode = asRecord(error)?.code;
      const permissionDenied = error instanceof ForbiddenException;
      const notStarted = !commandExecutionId && (permissionDenied || error instanceof BadRequestException || error instanceof ConflictException);
      const safeMessage = permissionDenied || error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException
        || (call.toolName === 'builtin' && call.mcpToolName === WEB_SEARCH_TOOL.name && error instanceof ServiceUnavailableException);
      const stage = permissionDenied ? 'admission' : commandExecutionId ? 'execution' : phase;
      const code = permissionDenied ? 'PLATFORM_PERMISSION_DENIED' : commandExecutionId ? 'PLATFORM_EXECUTION_INTERRUPTED' : 'PLATFORM_START_FAILED';
      failure = platformFailure(stage, code, notStarted ? 'not_started' : 'unknown', { evidence: { exceptionType: error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,80}$/.test(error.name) ? error.name : 'Unknown', systemCode: typeof systemCode === 'string' && /^[A-Z][A-Z0-9_]{1,80}$/.test(systemCode) ? systemCode : null, ...(safeMessage ? { message: error.message } : {}) } });
      result = { status: 'failed', output: error instanceof BadRequestException || error instanceof ConflictException || error instanceof ServiceUnavailableException ? error.message : 'Host execution could not be started.', result: null, exitCode: null, commandExecutionId };
    }
    if (failure) result.output = JSON.stringify({ failure, commandExecutionId: result.commandExecutionId });
    const finishedAt = new Date();
    let finalized = false;
    this.db.transaction((transaction) => {
      const updated = transaction.update(agentToolCalls).set({ ...result, finishedAt }).where(and(eq(agentToolCalls.id, callId), eq(agentToolCalls.status, 'running'))).run();
      if (updated.changes === 0) {
        // Dispatch acceptance, its receipt and the child commit together. Finish the
        // caller's event and model bookkeeping even if the task settled immediately.
        finalized = call.mcpToolName === 'run_bg_task' && !!transaction.select({ receipt: agentToolCalls.dispatchReceipt })
          .from(agentToolCalls).where(eq(agentToolCalls.id, callId)).get()?.receipt;
        return;
      }
      finalized = true;
      if (failure) transaction.insert(auditLogs).values({ id: `failure_${callId}`, workspaceId, action: 'platform.tool_failure', resource: callId, metadata: { executionId, toolCallId: call.toolCallId, skillId: call.skillId, scriptPath: call.scriptPath, contractHash: platformContractHash(call.packageFiles), commandExecutionId: result.commandExecutionId, failure } }).run();
      transaction.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: `${call.toolName}.${result.status}`, resource: callId, metadata: { ...toolAuditMetadata(call), commandExecutionId: result.commandExecutionId, exitCode: result.exitCode } }).run();
    });
    if (finalized) {
      const [updatedCall] = await this.db.select().from(agentToolCalls).where(eq(agentToolCalls.id, callId)).limit(1);
      if (updatedCall) await this.persistEvent(executionId, { kind: 'tool_call', call: toToolCallView(updatedCall) });
      await this.publishSnapshotForExecution(workspaceId, executionId);
    }
    if (finalized && result.status !== 'cancelled') await this.resumeAfterToolCalls(request, workspaceSlug, workspaceId, agentId, executionId);
  }

  private async dispatchBackgroundAgent(request: Request, workspaceSlug: string, workspaceId: string, conversationId: string, call: typeof agentToolCalls.$inferSelect): Promise<string> {
    assertConversationActive(this.db, workspaceId, conversationId);
    const input = asRecord(call.input);
    const kind = resolveBgTaskKind(input ?? undefined);
    if (kind !== 'agent') return runNonAgentBgTask(kind, input!, this.statusPanels);
    if (input?.panel !== undefined) throw new BadRequestException('Use kind=status to schedule a status panel.');
    if (input?.task === undefined) throw new BadRequestException('Agent delegation requires a task.');
    if (input?.mode !== 'new' && input?.mode !== 'continue' && input?.mode !== 'message') throw new BadRequestException('Choose mode=new for independent work, mode=continue for the same task, or mode=message to ask the owning Agent to control its children. Read saved records for status/explanation; cancel_agent_execution stops the entire task.');
    if (input.mode === 'continue' && (typeof input.continuationReason !== 'string' || !input.continuationReason.trim())) throw new BadRequestException('continuationReason must explain which existing task is being continued and what changed.');
    if (input.mode === 'new' && input.executionId !== undefined) throw new BadRequestException('New tasks cannot carry executionId. Pass only necessary background or result references.');
    if (input.onCompletion !== undefined && (input.mode === 'message' || (input.onCompletion !== 'deliver' && input.onCompletion !== 'follow_up' && input.onCompletion !== 'silent'))) throw new BadRequestException('onCompletion must select deliver, follow_up or silent for a new or continued task.');
    const onCompletion = input.onCompletion === 'deliver' || input.onCompletion === 'silent' ? input.onCompletion : 'follow_up';
    const intervalSeconds = input.intervalSeconds;
    if (intervalSeconds !== undefined && (input.mode !== 'new' || typeof intervalSeconds !== 'number' || !Number.isSafeInteger(intervalSeconds) || intervalSeconds < 1 || intervalSeconds > 2147483647)) {
      throw new BadRequestException('intervalSeconds must be a positive integer up to 2147483647 for a new recurring task.');
    }
    let rule: CronRule | undefined;
    try { rule = normalizeScheduleRule(input); } catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Invalid schedule.'); }
    if (rule && (input.mode !== 'new' || intervalSeconds !== undefined)) throw new BadRequestException('A cron/dailyAt schedule needs mode=new and cannot be combined with intervalSeconds.');
    const scheduleId = intervalSeconds || rule ? `schedule_${call.id}` : undefined;
    const taskText = typeof input.task === 'string' ? input.task : JSON.stringify(input.task ?? '');
    const dispatchText = onCompletion === 'deliver' ? taskText + '\n\nReturn a standalone conclusion for direct delivery to the user. For a detailed result report, put the conclusion in payload.summary and the evidence in payload.text. Include requested deliverables.' : taskText;
    const agentId = typeof input?.agentId === 'string' ? input.agentId.trim() : '';
    // Admission commits the tool result with the task. A retry returns that exact receipt.
    if (call.dispatchReceipt) return JSON.stringify(call.dispatchReceipt);
    const agent = this.collaboration!.list(workspaceId).find((item) => item.id === agentId);
    if (!agent) throw new BadRequestException('Select an available top-level Agent.');
    const selected = this.db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId))).get()!;
    if (rule && scheduleId) {
      // A calendar schedule waits for its first fire time, so no execution (and no dispatch receipt) exists yet.
      const nextRunAt = nextCronRun(rule, new Date())!;
      this.db.insert(scheduledAgentTasks).values({ id: scheduleId, workspaceId, conversationId, agentId, label: taskText.slice(0, 160), prompt: dispatchText,
        intervalSeconds: 0, scheduleCron: rule.cron, scheduleTimezone: rule.timezone, projectDirectory: typeof input.projectDirectory === 'string' ? input.projectDirectory : null,
        onCompletion, nextRunAt }).onConflictDoNothing().run();
      const saved = this.db.select().from(scheduledAgentTasks).where(eq(scheduledAgentTasks.id, scheduleId)).get()!;
      return JSON.stringify({ scheduleId, agentId, agentName: agent.name, status: 'scheduled', cron: saved.scheduleCron, timezone: saved.scheduleTimezone, nextRunAt: saved.nextRunAt });
    }
    const receipt = (executionId: string, runId: string): AgentDispatchReceipt => ({ executionId, backgroundTaskId: executionId, runId,
      agentId, agentName: agent.name, status: 'running', background: true, ...(scheduleId ? { scheduleId } : {}), ...(input.mode === 'continue' ? { continued: true } : {}) });
    const bindCall = (tx: AcceptanceTransaction, executionId: string, runId: string) => {
      const accepted = receipt(executionId, runId);
      const saved = tx.update(agentToolCalls).set({ dispatchReceipt: accepted, status: 'completed', output: JSON.stringify(accepted), finishedAt: new Date() }).where(and(eq(agentToolCalls.id, call.id),
        eq(agentToolCalls.status, 'running'), sql`${agentToolCalls.dispatchReceipt} is null`)).run();
      if (!saved.changes) throw new ConflictException('This dispatch call is no longer pending.');
      tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'builtin.completed', resource: call.id, metadata: toolAuditMetadata(call) }).run();
    };
    const conversation = await this.loadExecution(workspaceId, CHAT_AGENT_ID, conversationId);
    const lastUser = [...conversation.displayMessages].reverse().find((message) => message.role === 'user')?.content ?? '';
    const mention = /\[@[^\]\n]+\]\(\/agents\/([^?/)]+)\?runId=([A-Za-z0-9_-]+)(?:&executionId=[^\s)]+)?\)/.exec(lastUser);
    if (input?.executionId !== undefined && (typeof input.executionId !== 'string' || !input.executionId.trim())) throw new BadRequestException('A non-empty executionId is required to continue an instance.');
    if (input.mode !== 'new' && mention && lastUser.slice(mention.index, lastUser.indexOf(')', mention.index)).includes('&executionId=') && decodeURIComponent(mention[1]!) !== agentId) throw new BadRequestException('Continue the explicitly selected Agent instance.');
    const mentionedExecutionId = input.mode !== 'new' && mention && decodeURIComponent(mention[1]!) === agentId
      ? /[?&]executionId=([^&)]+)/.exec(lastUser.slice(mention.index, lastUser.indexOf(')', mention.index)))?.[1] : undefined;
    const targetExecutionId = mentionedExecutionId ? decodeURIComponent(mentionedExecutionId) : typeof input?.executionId === 'string' ? input.executionId.trim() : '';
    if (mentionedExecutionId && input?.executionId && input.executionId !== targetExecutionId) throw new BadRequestException('The selected Agent instance does not match executionId.');
    if (input.mode !== 'new' && !targetExecutionId) throw new BadRequestException('Select the exact executionId of the same task; do not guess among previous tasks.');
    if (targetExecutionId) {
      const target = await this.loadExecution(workspaceId, agentId, targetExecutionId);
      assertConversationActive(this.db, workspaceId, targetExecutionId);
      if (input.mode === 'message') {
        const receipt = this.collaboration!.message(workspaceId, targetExecutionId, agentId, normalizeUserMessage(typeof input.task === 'string' ? input.task : JSON.stringify(input.task)), call.id);
        return JSON.stringify({ ...receipt, agentId, executionId: targetExecutionId, message: '已告知对应 Agent，由它自行控制子实例；消息排队不代表控制已完成。' });
      }
      if (target.status === 'cancelled' && input.resumeCancelled !== true) throw new BadRequestException('This task was cancelled. Set resumeCancelled=true only when the user explicitly requests resuming it.');
      const root = this.db.select().from(auditLogs).where(and(eq(auditLogs.action, 'agent.invocation'), eq(auditLogs.resource, targetExecutionId), eq(auditLogs.workspaceId, workspaceId), sql`json_extract(${auditLogs.metadata}, '$.parentRunId') is null`, sql`json_extract(${auditLogs.metadata}, '$.agentId') = ${agentId}`)).get();
      let invocationId = root?.id ?? targetExecutionId;
      const message = await this.withAttachmentPaths(workspaceId, conversationId, lastUser, dispatchText);
      const background = await this.continue(request, workspaceSlug, agentId, targetExecutionId, { message }, (tx) => {
        assertConversationActive(tx, workspaceId, conversationId);
        tx.insert(chatConversationSessions).values({ id: conversationId, workspaceId, instanceId: chatChannelManager.source(tx, workspaceId, conversationId) }).onConflictDoNothing().run();
        tx.update(agentExecutions).set({ conversationId: sql`coalesce(${agentExecutions.conversationId}, ${conversationId})` }).where(eq(agentExecutions.id, targetExecutionId)).run();
        const binding = tx.select().from(auditLogs).where(and(eq(auditLogs.action, 'chat_agent.dispatched'), eq(auditLogs.resource, targetExecutionId), eq(auditLogs.workspaceId, workspaceId))).get();
        if (typeof binding?.metadata.invocationId === 'string') invocationId = binding.metadata.invocationId;
        bindCall(tx, targetExecutionId, invocationId);
        const metadata = {
          conversationId: binding?.metadata.conversationId ?? conversationId, dispatchConversationId: conversationId, toolCallId: call.id, agentId, agentName: agent.name, invocationId,
          onCompletion: input.onCompletion ?? binding?.metadata.onCompletion ?? onCompletion,
          ...(binding?.metadata.scheduleId ? { scheduleId: binding.metadata.scheduleId } : {}),
          ...(input.onCompletion === undefined && binding?.metadata.resumeOnCompletion
            ? { resumeOnCompletion: binding.metadata.resumeOnCompletion } : {}),
        };
        if (binding) tx.update(auditLogs).set({ metadata }).where(eq(auditLogs.id, binding.id)).run();
        else tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'chat_agent.dispatched', resource: targetExecutionId, metadata }).run();
      });
      return JSON.stringify(receipt(background.id, invocationId));
    }
    let invocationId = selected.runtime.kind === 'native' && selected.collaboration
      ? mention && decodeURIComponent(mention[1]!) === agentId ? mention[2]! : `air_${randomUUID()}`
      : '';
    if (invocationId && this.db.select({ id: auditLogs.id }).from(auditLogs).where(eq(auditLogs.id, invocationId)).get()) invocationId = `air_${randomUUID()}`;
    const message = await this.withAttachmentPaths(workspaceId, conversationId, lastUser, dispatchText);
    const background = await this.create(request, workspaceSlug, agentId, { message, projectDirectory: typeof input?.projectDirectory === 'string' ? input.projectDirectory : undefined }, (tx, executionId) => {
      assertConversationActive(tx, workspaceId, conversationId);
      tx.insert(chatConversationSessions).values({ id: conversationId, workspaceId, instanceId: chatChannelManager.source(tx, workspaceId, conversationId) }).onConflictDoNothing().run();
      tx.update(agentExecutions).set({ conversationId }).where(eq(agentExecutions.id, executionId)).run();
      invocationId ||= executionId;
      bindCall(tx, executionId, invocationId);
      if (scheduleId && intervalSeconds) {
        tx.insert(scheduledAgentTasks).values({ id: scheduleId, workspaceId, conversationId, agentId, label: taskText.slice(0, 160), prompt: message,
          intervalSeconds, projectDirectory: typeof input.projectDirectory === 'string' ? input.projectDirectory : null,
          onCompletion, running: true, activeExecutionId: executionId, lastRunAt: new Date(), lastStatus: 'running' }).run();
      }
      tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'chat_agent.dispatched', resource: executionId, metadata: { conversationId, toolCallId: call.id, agentId, agentName: agent.name, invocationId, onCompletion, ...(scheduleId ? { scheduleId } : {}) } }).run();
    });
    return JSON.stringify(receipt(background.id, invocationId));
  }

  /**
   * Delegated Agents read files, not WorkLite attachment URLs. The images the user attached to the
   * message being answered are copied to local files and listed at the end of the task, where a
   * coder passes them on to its sub-Agents. A copy that cannot be written leaves the task as written.
   */
  private async withAttachmentPaths(workspaceId: string, conversationId: string, userMessage: string, task: string): Promise<string> {
    const ids = Array.from(userMessage.matchAll(chatAttachmentImagePattern()), (match) => match[2]!);
    if (ids.length === 0) return task;
    try {
      return appendAttachmentBlock(task, await this.attachments.materialize(workspaceId, conversationId, ids));
    } catch (error) {
      this.logger.warn(`Chat conversation ${conversationId} could not save user image(s) for delegation: ${error instanceof Error ? error.message : String(error)}`);
      return task;
    }
  }

  private async resumeAfterToolCalls(request: Request, workspaceSlug: string, workspaceId: string, agentId: string, executionId: string): Promise<AgentExecutionView> {
    if (this.activeNativeBatches.has(executionId)) return this.toView(await this.loadExecution(workspaceId, agentId, executionId));
    const activeExecution = await this.loadExecution(workspaceId, agentId, executionId);
    if (activeExecution.status !== 'running') return this.toView(activeExecution);
    // The engine owns its tool loop; MCP returns results to that same live session.
    if (agentId !== CHAT_AGENT_ID && activeExecution.capabilitySnapshot?.agent.runtime && activeExecution.capabilitySnapshot.agent.runtime.kind !== 'native') {
      this.db.update(agentExecutions).set({ phase: 'model', updatedAt: new Date() }).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.status, 'running'))).run();
      await this.publishSnapshotForExecution(workspaceId, executionId);
      return this.toView(activeExecution);
    }
    let shouldAdvance = false;
    let dispatchOnly = false;
    // Reserve the WAL writer before reading. Maintenance may otherwise commit between
    // the reads and the result update, causing SQLITE_BUSY_SNAPSHOT and stranding the call.
    this.db.transaction((transaction) => {
      const execution = transaction.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.agentId, agentId), eq(agentExecutions.workspaceId, workspaceId))).get();
      if (!execution || execution.status !== 'running') return;
      const calls = transaction.select().from(agentToolCalls).where(and(eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.resultAppended, false))).all();
      if (!calls.length || calls.some((call) => call.status === 'running')) return;
      const toolResults = calls.map((call) => ({ type: 'tool-result' as const, toolCallId: call.toolCallId, toolName: modelToolName(call, execution.modelMessages), output: toolCallOutput(call, workspaceId) }));
      const modelMessages = insertAgentToolResults(execution.modelMessages, toolResults);
      // The dispatch receipt acknowledges launch. Settle this Chat
      // turn without asking the model to write a second launch acknowledgement.
      // Failed dispatches and batches with other work still need the normal model step.
      dispatchOnly = agentId === CHAT_AGENT_ID
        && calls.every((call) => call.status === 'completed' && call.toolName === 'builtin' && call.mcpToolName === 'run_bg_task'
          && call.dispatchReceipt !== null);
      const updated = transaction.update(agentExecutions).set(executionUpdates(executionId, { status: dispatchOnly ? 'completed' : 'running', phase: 'model', modelMessages, updatedAt: new Date() })).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.status, 'running'))).run();
      if (updated.changes === 0) return;
      shouldAdvance = true;
      for (const call of calls) transaction.update(agentToolCalls).set({ resultAppended: true }).where(eq(agentToolCalls.id, call.id)).run();
      if (dispatchOnly) {
        transaction.update(agentSubSessions).set({ unread: true, updatedAt: new Date() }).where(eq(agentSubSessions.executionId, executionId)).run();
        transaction.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'agent_execution.completed', resource: executionId, metadata: { agentId, executionId, phase: 'model', errorCode: null } }).run();
      }
    }, { behavior: 'immediate' });
    if (!shouldAdvance) return this.toView(await this.loadExecution(workspaceId, agentId, executionId));
    await this.publishSnapshotForExecution(workspaceId, executionId);
    if (dispatchOnly) {
      const settled = await this.loadExecution(workspaceId, agentId, executionId);
      if (settled.queuedMessages.length) return this.advance(request, workspaceSlug, executionId);
      return this.toView(settled);
    }
    return this.advance(request, workspaceSlug, executionId);
  }

  private captureCapabilities(transaction: AcceptanceTransaction, workspaceId: string, agentId: string) {
    if (agentId !== CHAT_AGENT_ID) {
      const agent = transaction.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId))).get();
      if (!agent) return null;
      const selected = transaction.select({ id: skills.id, name: skills.name, instructions: skills.instructions, validation: skills.validation }).from(agentSkills).innerJoin(skills, eq(agentSkills.skillId, skills.id)).where(and(eq(agentSkills.agentId, agentId), eq(skills.workspaceId, workspaceId))).all();
      const fileEntry = agentFiles(this.db)?.get(agentId);
      if (!fileEntry && selected.some((skill) => skill.validation !== 'valid')) throw new ConflictException('An assigned Skill is invalid.');
      const servers = transaction.select({ id: mcpServers.id, name: mcpServers.name, endpoint: mcpServers.endpoint, authSecret: mcpServers.authSecret, allowedTools: mcpServers.allowedToolNames }).from(agentMcpServers).innerJoin(mcpServers, eq(agentMcpServers.mcpServerId, mcpServers.id)).where(and(eq(agentMcpServers.agentId, agentId), eq(mcpServers.workspaceId, workspaceId))).all();
      return {
        revision: 1,
        agent: { id: agent.id, providerId: agent.providerId, model: agent.providerId ? agent.model : agent.collaboration?.publicModels?.[0] || agent.model, modelParameters: (!agent.providerId ? agent.collaboration?.modelParameters?.[agent.collaboration?.publicModels?.[0] || agent.model] : undefined) ?? agent.modelParameters ?? undefined, systemPrompt: agent.systemPrompt, runtime: agent.runtime, collaboration: agent.collaboration },
        skills: fileEntry?.skills ?? selected.map((skill) => ({ id: skill.id, name: skill.name, instructions: skill.instructions, files: transaction.select({ path: skillFiles.path, content: skillFiles.content }).from(skillFiles).where(eq(skillFiles.skillId, skill.id)).all() })),
        mcpServers: servers,
      };
    }
    const [agent] = transaction.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId))).limit(1).all();
    const [configuration] = transaction.select().from(chatConfigurations).where(eq(chatConfigurations.workspaceId, workspaceId)).orderBy(desc(chatConfigurations.revision)).limit(1).all();
    if (!agent || !configuration) throw new ConflictException('Chat configuration is unavailable.');
    // Capture every protected module Skill plus every explicitly selected workspace Skill by value.
    const platformSkillIds = transaction.select({ id: skills.id }).from(skills)
      .where(and(eq(skills.workspaceId, workspaceId), eq(skills.root, 'platform'), inArray(skills.directory, WORKLITE_PROTECTED_SKILL_NAMES))).all().map((skill) => skill.id);
    const selectedSkillIds = [...new Set([...platformSkillIds, ...configuration.skillIds])];
    const selected = transaction.select({ id: skills.id, name: skills.name, instructions: skills.instructions, validation: skills.validation, validationReason: skills.validationReason }).from(skills)
      .where(and(eq(skills.workspaceId, workspaceId), inArray(skills.id, selectedSkillIds))).all();
    if (selected.length !== selectedSkillIds.length) throw new ConflictException('A selected Chat Skill is no longer available in this workspace.');
    const invalidSkill = selected.find((skill) => skill.validation !== 'valid');
    if (invalidSkill) throw new ConflictException(invalidSkill.validationReason ?? `Chat Skill ${invalidSkill.name} is invalid.`);
    return {
      revision: configuration.revision,
      agent: { id: agent.id, providerId: agent.providerId, model: agent.model, modelParameters: agent.modelParameters ?? undefined, systemPrompt: agent.systemPrompt },
      skills: selected.map((skill) => ({ id: skill.id, name: skill.name, instructions: skill.instructions, files: transaction.select({ path: skillFiles.path, content: skillFiles.content }).from(skillFiles).where(eq(skillFiles.skillId, skill.id)).all() })),
      mcpServers: [],
    };
  }

  private async executionMcpRuntimes(request: Request, workspaceSlug: string, execution: typeof agentExecutions.$inferSelect) {
    if (!execution.capabilitySnapshot) return this.resources.agentMcpRuntimes(request, workspaceSlug, execution.agentId);
    return execution.capabilitySnapshot.mcpServers.filter((server) => server.endpoint.trim()).map((server) => ({
      id: server.id, name: server.name, endpoint: server.endpoint,
      ...(server.authSecret ? { authToken: decryptSecret(server.authSecret) } : {}), allowedTools: server.allowedTools,
    }));
  }

  private async requireExecutableAgent(workspaceId: string, agentId: string) {
    this.requireTopLevelAgent(workspaceId, agentId);
    const catalog = agentFiles(this.db);
    const [agent] = await this.db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId))).limit(1);
    if (!agent) throw new NotFoundException('Agent not found');
    if (agent.kind !== 'custom' && agent.id !== CHAT_AGENT_ID) throw new BadRequestException('This built-in Agent cannot be executed.');
    if ((agentId === CHAT_AGENT_ID || agent.runtime.kind === 'native') && !agent.collaboration?.publicModels?.length && (!agent.providerId || !agent.model)) throw new ConflictException('Configure a model provider and model before running this Agent.');
    const fileEntry = catalog?.get(agentId);
    if (fileEntry) return { agent, assignedSkills: fileEntry.skills };
    const rows = await this.db.select({ id: skills.id, name: skills.name, instructions: skills.instructions, validation: skills.validation, validationReason: skills.validationReason }).from(agentSkills).innerJoin(skills, eq(agentSkills.skillId, skills.id)).where(and(eq(agentSkills.agentId, agentId), eq(skills.workspaceId, workspaceId)));
    const invalidSkill = rows.find((skill) => skill.validation !== 'valid');
    if (invalidSkill) throw new ConflictException(invalidSkill.validationReason ?? `Assigned Skill ${invalidSkill.name} is invalid.`);
    const files = rows.length === 0 ? [] : await this.db.select().from(skillFiles).where(inArray(skillFiles.skillId, rows.map((skill) => skill.id)));
    return { agent, assignedSkills: rows.map((skill) => ({ id: skill.id, name: skill.name, instructions: skill.instructions, files: files.filter((file) => file.skillId === skill.id).map(({ path, content }) => ({ path, content })) })) };
  }

  private requireTopLevelAgent(workspaceId: string, agentId: string): void {
    const catalog = agentFiles(this.db);
    catalog?.refresh(workspaceId);
    const row = this.db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId))).get();
    if (!row) throw new NotFoundException('Agent not found');
    if (row.kind !== 'custom') return;
    const privateIds = new Set(this.db.select().from(agents).where(eq(agents.workspaceId, workspaceId)).all().flatMap((agent) => agent.collaboration?.subAgentIds ?? []));
    if (catalog ? catalog.get(agentId)?.parentId !== null : privateIds.has(agentId)) throw new NotFoundException('Only top-level Agents can be executed directly.');
  }

  async steerRuntimeSession(request: Request, workspaceSlug: string, agentId: string, executionId: string, input: ContinueAgentExecutionRequest): Promise<{ delivered: boolean; queued?: boolean }> {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    assertConversationActive(this.db, workspace.id, executionId);
    const execution = await this.loadExecution(workspace.id, agentId, executionId);
    if (execution.status !== 'running') throw new ConflictException('Only a running Agent turn accepts steering.');
    const text = normalizeUserMessage(input?.message);
    if (agentId === CHAT_AGENT_ID) {
      await this.queueMessage(request, workspaceSlug, agentId, executionId, { ...input, mode: 'steering' });
      return { delivered: false, queued: true };
    }
    const delivered = await this.agentRuntime.steer(workspace.id, executionId, text);
    if (delivered) {
      // Delivery can race the final result, so append to the current conversation value atomically.
      this.db.transaction((transaction) => {
        transaction.update(agentExecutions).set(executionUpdates(executionId, { displayMessages: appendExecutionMessages(executionId, 'display', [{ id: `msg_${randomUUID()}`, role: 'user', content: text, createdAt: new Date().toISOString() }]), updatedAt: new Date() })).where(eq(agentExecutions.id, executionId)).run();
      });
      await this.publishSnapshotForExecution(workspace.id, executionId);
    }
    return { delivered };
  }

  async closeRuntimeSession(request: Request, workspaceSlug: string, agentId: string, executionId: string): Promise<void> {
    const workspace = await this.workspaces.getWorkspace(request, workspaceSlug);
    await this.loadExecution(workspace.id, agentId, executionId);
    await this.agentRuntime.closeSession(workspace.id, executionId);
  }

  private async advanceCollaboration(workspaceId: string, execution: typeof agentExecutions.$inferSelect): Promise<AgentExecutionView> {
    const controller = new AbortController();
    this.activeModelRequests.set(execution.id, controller);
    const messageId = `msg_${randomUUID()}`;
    let partialText = '';
    try {
      const ready = await this.loadExecution(workspaceId, execution.agentId, execution.id);
      if (ready.status !== 'running') return this.toView(ready);
      controller.signal.throwIfAborted();
      const binding = this.db.select().from(auditLogs).where(and(eq(auditLogs.action, 'chat_agent.dispatched'), eq(auditLogs.resource, execution.id), eq(auditLogs.workspaceId, workspaceId))).get();
      const savedRoot = execution.capabilitySnapshot?.agent.runtime && execution.capabilitySnapshot.agent.runtime.kind !== 'native'
        ? this.db.select({ id: auditLogs.id }).from(auditLogs).where(and(eq(auditLogs.action, 'agent.invocation'), eq(auditLogs.resource, execution.id), eq(auditLogs.workspaceId, workspaceId), sql`json_extract(${auditLogs.metadata}, '$.parentRunId') is null`, sql`json_extract(${auditLogs.metadata}, '$.agentId') = ${execution.agentId}`)).orderBy(desc(auditLogs.createdAt)).get()
        : undefined;
      const invocationId = asRecord(binding?.metadata)?.invocationId ?? savedRoot?.id;
      const text = await this.collaboration!.run(workspaceId, execution.id, execution.agentId, { conversation: execution.displayMessages }, controller.signal, (delta) => { partialText += delta; return this.persistEvent(execution.id, { kind: 'message_delta', messageId, delta }); }, execution.projectDirectory ?? undefined, undefined, typeof invocationId === 'string' ? invocationId : undefined,
        !!(execution.conversationId ?? binding?.metadata.conversationId));
      controller.signal.throwIfAborted();
      const current = await this.loadExecution(workspaceId, execution.agentId, execution.id);
      if (current.status === 'waiting_for_input' && current.pendingQuestion?.chatMessageExecutionId === execution.id) throw new Error('The Agent runtime ended while waiting for the task answer.');
      const message = { id: messageId, role: 'assistant' as const, content: text, createdAt: new Date().toISOString() };
      const checkpoint = current.modelMessages;
      const messages = checkpoint.at(-1)?.role === 'assistant' ? checkpoint : [...checkpoint, { role: 'assistant' as const, content: [{ type: 'text' as const, text }] }];
      await this.db.update(agentExecutions).set(executionUpdates(execution.id, { status: 'completed', phase: 'model', error: null, errorCode: null, displayMessages: appendExecutionMessages(execution.id, 'display', [message]), modelMessages: messages, updatedAt: new Date() })).where(and(eq(agentExecutions.id, execution.id), eq(agentExecutions.status, 'running')));
    } catch (error) {
      if (controller.signal.aborted && partialText) this.retainInterruptedReply(execution.id, messageId, partialText);
      if (!controller.signal.aborted) {
        const failure = error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException
          ? { message: error.message, code: 'invalid_request' as const, phase: 'model' as const }
          : executionFailure(error);
        await this.markExecutionFailed(workspaceId, execution.id, failure, { includeDeliveryQuestion: true });
      }
    } finally {
      if (this.activeModelRequests.get(execution.id) === controller) this.activeModelRequests.delete(execution.id);
      await this.publishSnapshotForExecution(workspaceId, execution.id);
    }
    return this.toView(await this.loadExecution(workspaceId, execution.agentId, execution.id));
  }

  private async advanceRuntime(request: Request, workspaceSlug: string, workspaceId: string, execution: typeof agentExecutions.$inferSelect): Promise<AgentExecutionView> {
    const snapshot = execution.capabilitySnapshot;
    if (!snapshot?.agent.runtime || snapshot.agent.runtime.kind === 'native') throw new ConflictException('Agent runtime snapshot is unavailable.');
    if (execution.agentId === CHAT_AGENT_ID) throw new ConflictException('Chat only supports the native runtime.');
    const configuration = await validateAgentRuntime({ ...snapshot.agent.runtime, projectDirectory: execution.projectDirectory || snapshot.agent.runtime.projectDirectory });
    if (configuration.kind === 'native') throw new ConflictException('A native Agent cannot enter an external runtime.');
    if (!configuration.projectDirectory) throw new BadRequestException('runtime.projectDirectory is required for this Agent; configure it or pass projectDirectory to run_bg_task.');
    const existing = this.db.select().from(agentRuntimeSessions).where(and(eq(agentRuntimeSessions.id, execution.id), eq(agentRuntimeSessions.workspaceId, workspaceId))).get();
    const input = [...execution.modelMessages].reverse().find((message) => message.role === 'user');
    if (!input || input.role !== 'user') throw new ConflictException('An Agent runtime turn requires user input.');
    // Several directions can be accepted before the engine starts another turn. Preserve those
    // user messages as context even when an intervening scheduled turn was stopped before send.
    let pendingStart = execution.modelMessages.length - 1;
    while (pendingStart > 0 && execution.modelMessages[pendingStart - 1]?.role === 'user') pendingStart--;
    const pendingDirections = execution.modelMessages.slice(pendingStart, -1);
    const runtimeInput = existing?.externalSessionId && pendingDirections.length
      ? `Earlier user directions (context only; do not replay completed operations):\n${JSON.stringify(pendingDirections)}\n\nCurrent user message:\n${input.content}`
      : input.content;
    const controller = new AbortController();
    this.activeModelRequests.set(execution.id, controller);
    const messageId = `msg_${randomUUID()}`;
    let partialText = '';
    const delivery = this.chatMessages.forTurn({ workspaceId, executionId: execution.id }, controller.signal);
    const bridge = await openChatRuntimeMcp({ definitions: [REPORT_BACKGROUND_TASK_TOOL], execute: (name, input) => {
      if (name !== REPORT_BACKGROUND_TASK_TOOL.name) throw new BadRequestException('Unavailable delivery tool.');
      return delivery.execute(input);
    } }, async () => { throw new BadRequestException('Use report_background_task question.'); });
    try {
      // Recheck after async setup: cancellation may already have settled the conversation.
      const ready = await this.loadExecution(workspaceId, execution.agentId, execution.id);
      if (ready.status !== 'running') return this.toView(ready);
      const selection = snapshot.modelSelection ?? agentModelSelection(snapshot.agent);
      if (configuration.kind === 'antigravity') requireAntigravityModel(selection.model || null, selection.providerId, selection.publicModels);
      const publicModel = selection.publicModels?.[0];
      if (!selection.providerId && publicModel !== undefined && !isGatewayPublicModel(publicModel)) throw new BadRequestException('The selected Gateway model must use the provider/model format.');
      let model = publicModel || selection.model || null;
      if (selection.providerId) {
        const runtime = await this.resources.providerRuntime(request, workspaceSlug, selection.providerId, selection.model);
        model = `${runtime.provider.gatewayProviderName}/${runtime.model}`;
      }
      const modelParameters = (!selection.providerId && publicModel ? selection.modelParametersByModel?.[publicModel] : undefined) ?? selection.modelParameters;
      const runtimeOutput = await this.agentRuntime.executeTurn({
        hasDeliveredResult: delivery.hasDeliveredResult,
        sessionId: execution.id, runtime: configuration.kind, messageId, approvalPolicy: configuration.approvalPolicy, workspaceId, model, modelParameters,
        projectDirectory: configuration.projectDirectory, systemPrompt: `${snapshot.agent.systemPrompt}\n\n${chatDeliveryPolicy(snapshot.skills)}`,
        input: !existing?.externalSessionId && execution.modelMessages.length > 1 ? `Conversation history (context only; do not replay past operations):\n${JSON.stringify(execution.modelMessages.slice(0, -1))}\n\nCurrent user message:\n${input.content}` : runtimeInput, skills: snapshot.skills,
        mcpServers: [...await this.executionMcpRuntimes(request, workspaceSlug, execution), { ...bridge.runtime, id: 'chat_delivery', name: 'Background task reporting' }],
        signal: controller.signal, correlation: { surface: 'agent', agentRunId: execution.id, agentExecutionId: execution.id },
        onTextDelta: (delta) => {
          partialText += delta;
          return this.persistEvent(execution.id, { kind: 'message_delta', messageId, delta });
        },
        onInteraction: async (id, question, details) => {
          controller.signal.throwIfAborted();
          this.db.transaction((tx) => {
            assertConversationActive(tx, workspaceId, execution.id);
            const updated = tx.update(agentExecutions).set({ status: 'waiting_for_input', pendingQuestion: { id, runtimeInteractionId: id, question, options: [], ...details, createdAt: new Date().toISOString() }, updatedAt: new Date() }).where(and(eq(agentExecutions.id, execution.id), eq(agentExecutions.status, 'running'))).run();
            if (!updated.changes) throw new ConflictException('The Agent turn is no longer running.');
          }, { behavior: 'immediate' });
          await this.publishSnapshotForExecution(workspaceId, execution.id);
        },
      });
      const current = await this.loadExecution(workspaceId, execution.agentId, execution.id);
      if (current.status === 'waiting_for_input' && current.pendingQuestion?.chatMessageExecutionId === execution.id) throw new Error('The Agent runtime ended while waiting for the task answer.');
      const output = runtimeOutput.trim() ? runtimeOutput : delivery.deliveredResultText();
      if (!output.trim() && !delivery.hasDeliveredResult()) throw new Error('The Agent runtime returned no reply.');
      this.db.transaction((transaction) => {
        transaction.update(agentExecutions).set(executionUpdates(execution.id, { status: 'completed', pendingQuestion: null, error: null, errorCode: null,
          modelMessages: appendExecutionMessages(execution.id, 'model', [{ role: 'assistant', content: [{ type: 'text', text: output }] }]),
          ...(runtimeOutput.trim() ? { displayMessages: appendExecutionMessages(execution.id, 'display', [{ id: messageId, role: 'assistant', content: output, createdAt: new Date().toISOString() }]) } : {}), updatedAt: new Date(),
        })).where(and(eq(agentExecutions.id, execution.id), eq(agentExecutions.status, 'running'))).run();
      });
      await this.publishSnapshotForExecution(workspaceId, execution.id);
      return this.toView(await this.loadExecution(workspaceId, execution.agentId, execution.id));
    } catch (error) {
      if (controller.signal.aborted && partialText) {
        this.retainInterruptedReply(execution.id, messageId, partialText);
      }
      const failure = executionFailure(error);
      const message = error instanceof Error ? error.message : failure.message;
      this.db.update(agentExecutions).set({ status: 'failed', errorCode: failure.code, error: `${message} Inspect prior effects and send a new message to continue; this turn was not replayed.`, pendingQuestion: null, updatedAt: new Date() }).where(and(eq(agentExecutions.id, execution.id), inArray(agentExecutions.status, ['running', 'waiting_for_input']))).run();
      await this.publishSnapshotForExecution(workspaceId, execution.id);
      throw error;
    } finally {
      controller.abort(new Error('Owning Agent runtime turn ended.'));
      await bridge.close();
      this.activeModelRequests.delete(execution.id);
    }
  }

  private retainInterruptedReply(executionId: string, messageId: string, text: string): void {
    this.db.update(agentExecutions).set(executionUpdates(executionId, {
      displayMessages: appendExecutionMessages(executionId, 'display', [{ id: messageId, role: 'assistant', content: text, createdAt: new Date().toISOString() }]),
      modelMessages: appendExecutionMessages(executionId, 'model', [{ role: 'assistant', content: [{ type: 'text', text }] }]), updatedAt: new Date(),
    })).where(eq(agentExecutions.id, executionId)).run();
  }

  private async requireSkillAssignment(workspaceId: string, agentId: string, skillId: string | null): Promise<void> {
    if (!skillId) throw new ConflictException('The Skill script request has no Skill assignment.');
    const [assignment] = await this.db.select({ id: skills.id }).from(agentSkills).innerJoin(skills, eq(agentSkills.skillId, skills.id)).where(and(eq(agentSkills.agentId, agentId), eq(skills.workspaceId, workspaceId), eq(skills.id, skillId))).limit(1);
    if (!assignment) throw new ConflictException('This Agent no longer has the requested Skill.');
  }

  private async loadExecution(workspaceId: string, agentId: string, executionId: string) {
    const [execution] = await this.db.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.agentId, agentId), eq(agentExecutions.workspaceId, workspaceId))).limit(1);
    if (!execution) throw new NotFoundException('Agent execution not found');
    return execution;
  }

  // The execution view never reads modelMessages or capabilitySnapshot, and those columns hold the
  // largest JSON payloads on the row, so read paths that only build a view skip parsing them.
  private async loadExecutionView(workspaceId: string, agentId: string, executionId: string): Promise<AgentExecutionViewRow> {
    const [execution] = await this.db.select(agentExecutionViewColumns).from(agentExecutions).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.agentId, agentId), eq(agentExecutions.workspaceId, workspaceId))).limit(1);
    if (!execution) throw new NotFoundException('Agent execution not found');
    return execution;
  }

  private async toView(execution: AgentExecutionViewRow): Promise<AgentExecutionView> {
    const latestUserId = execution.displayMessages.filter((message) => message.role === 'user').at(-1)?.id;
    const compaction = execution.agentId === CHAT_AGENT_ID && execution.status === 'running'
      ? this.db.select({ data: agentExecutionEvents.data }).from(agentExecutionEvents)
        .where(and(eq(agentExecutionEvents.executionId, execution.id), eq(agentExecutionEvents.kind, 'context_compaction')))
        .orderBy(desc(agentExecutionEvents.sequence)).limit(1).get() : undefined;
    const compactionEvent = compaction?.data as AgentExecutionEventData | undefined;
    const contextCompaction = compactionEvent?.kind === 'context_compaction' && compactionEvent.progress.userMessageId === latestUserId ? compactionEvent.progress : undefined;
    const calls = await this.db.select().from(agentToolCalls).where(eq(agentToolCalls.executionId, execution.id)).orderBy(agentToolCalls.createdAt);
    const receipts = calls.flatMap((call) => call.dispatchReceipt ? [call.dispatchReceipt] : []);
    const backgroundIds = [...new Set(receipts.map((receipt) => receipt.executionId))];
    const invocationRows = receipts.length ? await this.db.select({ id: auditLogs.id, metadata: auditLogs.metadata }).from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, execution.workspaceId), eq(auditLogs.action, 'agent.invocation'), inArray(auditLogs.id, receipts.map((receipt) => receipt.runId)))) : [];
    const backgroundExecutions = backgroundIds.length ? await this.db.select({ id: agentExecutions.id, conversationId: agentExecutions.conversationId, status: agentExecutions.status, phase: agentExecutions.phase, error: agentExecutions.error, updatedAt: agentExecutions.updatedAt,
      latestItem: sql<ChatProgressReport['items'][number] | null>`json_extract(${chatTaskProgress.items}, '$[#-1]')`.mapWith((json: string) => JSON.parse(json)),
    }).from(agentExecutions).leftJoin(chatTaskProgress, eq(chatTaskProgress.executionId, agentExecutions.id))
      .where(and(eq(agentExecutions.workspaceId, execution.workspaceId), inArray(agentExecutions.id, backgroundIds))) : [];
    const activeBackgroundIds = backgroundExecutions.filter((background) => background.status === 'running').map((background) => background.id);
    const activeBackgroundCalls = activeBackgroundIds.length ? await this.db.select({ executionId: agentToolCalls.executionId, toolName: agentToolCalls.toolName, mcpToolName: agentToolCalls.mcpToolName, skillName: agentToolCalls.skillName }).from(agentToolCalls)
      .where(and(inArray(agentToolCalls.executionId, activeBackgroundIds), eq(agentToolCalls.status, 'running'))) : [];
    // Direct Codex/Claude sessions record tool/file summaries in runtime events.
    // Only replay currently running turns, so old tools never become current again.
    const runtimeEvents = activeBackgroundIds.length ? await this.db.select({ sessionId: agentRuntimeRuns.sessionId, runId: agentRuntimeRuns.id, data: agentRuntimeEvents.data }).from(agentRuntimeEvents)
      .innerJoin(agentRuntimeRuns, eq(agentRuntimeEvents.runId, agentRuntimeRuns.id))
      .where(and(inArray(agentRuntimeRuns.sessionId, activeBackgroundIds), eq(agentRuntimeRuns.status, 'running')))
      .orderBy(agentRuntimeEvents.sequence) : [];
    const runtimeActivities = new Map<string, AgentRunActivityView[]>();
    for (const event of runtimeEvents) {
      if (event.data.kind !== 'activity') continue;
      const activities = runtimeActivities.get(event.sessionId) ?? [];
      appendRuntimeActivity(activities, event.data, event.runId);
      runtimeActivities.set(event.sessionId, activities);
    }
    const invocations = agentInvocationDisplays(calls, invocationRows, backgroundExecutions.map((background) => {
      const tools = activeBackgroundCalls.filter((call) => call.executionId === background.id);
      const activities = runtimeActivities.get(background.id);
      const progress = background.latestItem && taskProgressLine(background.latestItem);
      if (activities && background.status === 'running') return { ...background, progress, currentActivity: runtimeCurrentActivity(activities) };
      return { ...background, progress, ...(background.status === 'running' && tools.length ? { currentActivity: { phase: 'tool' as const, toolName: tools.map((call) => call.mcpToolName || call.skillName || call.toolName).join(', ') } } : {}) };
    }));
    const transferredIds = new Set(backgroundExecutions.filter((background) => background.conversationId && background.conversationId !== execution.id).map((background) => background.id));
    for (const call of calls) if (call.dispatchReceipt && transferredIds.has(call.dispatchReceipt.executionId)) invocations.delete(call.id);
    const activeChat = execution.agentId === CHAT_AGENT_ID && conversationState(this.db, execution.workspaceId, execution.id) === 'active';
    const backgroundQuestion = activeChat && !execution.pendingQuestion
      ? backgroundChatQuestions(this.db, execution.workspaceId, [execution.id])[0]?.question : undefined;
    const conversationStatus = execution.agentId === CHAT_AGENT_ID
      ? chatConversationStatus(execution.status, activeChat && (await activeChatBackgroundExecutionIds(this.db, execution.workspaceId, [execution.id])).has(execution.id), !!backgroundQuestion)
      : undefined;
    const transferredAgentFailures = execution.agentId === CHAT_AGENT_ID ? transferredChatAgentFailures(this.db, execution.workspaceId, execution.id) : [];
    const queuedMessages = execution.queuedMessages.filter((entry) => !entry.taskNotice && !entry.directResult).map(({ id, message, mode, createdAt }) => ({ id, message, mode, createdAt }));
    return { ...(transferredAgentFailures.length ? { transferredAgentFailures } : {}), ...(contextCompaction ? { contextCompaction } : {}), queuedMessages, id: execution.id, agentId: execution.agentId, status: execution.status, ...(conversationStatus ? { conversationStatus } : {}), phase: execution.phase, errorCode: execution.errorCode, messages: execution.displayMessages, toolCalls: calls.filter((call) => execution.agentId !== CHAT_AGENT_ID || !['run_sub_agent', 'run_sub_agents', 'use_capability'].includes(call.mcpToolName ?? '')).map((call) => ({ ...toToolCallView(call), ...(invocations.has(call.id) ? { agentInvocation: invocations.get(call.id) } : {}) })), error: execution.error, pendingQuestion: execution.pendingQuestion ?? null, contextDropped: execution.contextDropped ?? 0, ...(executionUsageView(execution.usage) ? { usage: executionUsageView(execution.usage) } : {}), createdAt: execution.createdAt.toISOString(), updatedAt: execution.updatedAt.toISOString() };
  }

  private async failBackgroundExecution(workspaceId: string, executionId: string, error: unknown): Promise<void> {
    try {
      await this.markExecutionFailed(workspaceId, executionId, executionFailure(error));
    } catch (persistenceError) {
      this.logger.error(`Agent execution ${executionId} failed (${error instanceof Error ? error.message : String(error)}); failure persistence also failed: ${persistenceError instanceof Error ? persistenceError.stack : String(persistenceError)}`);
    }
  }

  private async markExecutionFailed(workspaceId: string, executionId: string, failure: ExecutionFailure, { includeDeliveryQuestion, partialReply }: { includeDeliveryQuestion?: boolean; partialReply?: StoredAgentDisplayMessage } = {}): Promise<void> {
    const now = new Date();
    this.db.transaction((transaction) => {
      const ownDeliveryQuestion = includeDeliveryQuestion ? and(eq(agentExecutions.status, 'waiting_for_input'), sql`json_extract(${agentExecutions.pendingQuestion}, '$.chatMessageExecutionId') = ${executionId}`) : undefined;
      const updated = transaction.update(agentExecutions).set(executionUpdates(executionId, {
        status: 'failed', phase: failure.phase, errorCode: failure.code, error: failure.message, pendingQuestion: null, updatedAt: now,
        ...(partialReply?.content.trim() ? { displayMessages: appendExecutionMessages(executionId, 'display', [partialReply]) } : {}),
      })).where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, executionId), or(eq(agentExecutions.status, 'running'), ownDeliveryQuestion))).run();
      if (updated.changes === 0) return;
      for (const call of transaction.select().from(agentToolCalls).where(and(eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.status, 'running'))).all()) {
        if (!isProtectedPlatformSkillId(workspaceId, call.skillId)) continue;
        const diagnostic = platformFailure('execution', 'PLATFORM_EXECUTION_INTERRUPTED', 'unknown', { evidence: { executionErrorCode: failure.code } });
        transaction.update(agentToolCalls).set({ status: 'failed', output: JSON.stringify({ failure: diagnostic }), finishedAt: now }).where(eq(agentToolCalls.id, call.id)).run();
        transaction.insert(auditLogs).values(platformFailureAudit(call, diagnostic)).onConflictDoNothing().run();
      }
      transaction.update(agentSubSessions).set({ unread: true, updatedAt: now }).where(eq(agentSubSessions.executionId, executionId)).run();
      transaction.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'agent_execution.failed', resource: executionId, metadata: { executionId, phase: failure.phase, errorCode: failure.code } }).run();
    });
    await this.publishSnapshotForExecution(workspaceId, executionId);
  }

  async publishSnapshotForExecution(workspaceId: string, executionId: string): Promise<void> {
    const [execution] = await this.db.select(agentExecutionViewColumns).from(agentExecutions).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.workspaceId, workspaceId))).limit(1);
    if (!execution) return;
    if (execution.agentId === CHAT_AGENT_ID && conversationState(this.db, workspaceId, executionId) !== 'active') {
      return;
    }
    const view = await this.toView(execution);
    const status: AgentExecutionEventData = { kind: 'status', status: view.status, ...(view.conversationStatus ? { conversationStatus: view.conversationStatus } : {}), phase: view.phase, errorCode: view.errorCode, error: view.error };
    const [latestStatus] = await this.db.select({ data: agentExecutionEvents.data }).from(agentExecutionEvents)
      .where(and(eq(agentExecutionEvents.executionId, executionId), eq(agentExecutionEvents.kind, 'status')))
      .orderBy(desc(agentExecutionEvents.sequence)).limit(1);
    // Heartbeat snapshots repeat the same status; persist only actual changes.
    if (JSON.stringify(latestStatus?.data) !== JSON.stringify(status)) {
      await this.persistEvent(executionId, status);
      if (['completed', 'failed', 'cancelled'].includes(view.status)) await this.persistEvent(executionId, { kind: 'native_activity', phase: 'run_end', status: view.status });
    }
    await this.persistEvent(executionId, { kind: 'snapshot', execution: view });
    if (view.status !== 'completed' || !execution.queuedMessages.length) this.notifyChatTurnSettled(workspaceId, view);
    // Refresh aggregate state when an independent Agent settles, waits or resumes,
    // without waking the Chat model or changing its turn status.
    if (execution.agentId !== CHAT_AGENT_ID) {
      const task = findChatBackgroundTask(this.db, workspaceId, executionId);
      const conversationId = task?.conversationId ?? execution.conversationId;
      if (!conversationId || conversationState(this.db, workspaceId, conversationId) !== 'active') return;
      const conversation = this.db.select({ id: agentExecutions.id }).from(agentExecutions)
        .where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, conversationId), eq(agentExecutions.agentId, CHAT_AGENT_ID))).get();
      if (conversation) {
        if (task) await this.persistEvent(conversation.id, { kind: 'background_task', task });
        const notice = task ? this.queueTaskNotice(workspaceId, task) : undefined;
        await this.publishSnapshotForExecution(workspaceId, conversation.id);
        // An idle Chat starts a turn for the queued notice; a running Chat consumes it when its turn settles.
        if (notice?.chatStatus === 'completed') this.schedule({ headers: {} } as Request, 'personal', conversation.id);
      }
    }
  }

  /** Task state reaches Chat as a compact queued message; a failure here must not block publishing the snapshot. */
  private queueTaskNotice(workspaceId: string, task: ChatBackgroundTask): ReturnType<typeof queueChatTaskNotice> {
    try { return queueChatTaskNotice(this.db, workspaceId, task); } catch (error) {
      this.logger.warn(`Chat task notice for ${task.executionId} was not queued: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  // Every Chat turn terminal state — a completed reply, a failure and a pending question — lands here,
  // because each one publishes its snapshot through publishSnapshotForExecution. Hooking the single
  // funnel keeps one notification path instead of one per terminal branch. A cancelled turn stays
  // silent: the user is the one who cancelled it.
  private notifyChatTurnSettled(workspaceId: string, view: AgentExecutionView): void {
    if (view.agentId !== CHAT_AGENT_ID) return;
    const settled = view.status === 'completed' || view.status === 'failed' || view.status === 'waiting_for_input' ? view.status : null;
    if (!settled) {
      this.notifiedTurnStates.delete(view.id);
      return;
    }
    const last = view.messages.at(-1);
    if (settled === 'completed' && ((view.conversationStatus && view.conversationStatus !== 'completed') || last?.role !== 'assistant')) return;
    const noticeKey = JSON.stringify([settled, view.pendingQuestion?.id ?? last?.id]);
    if (this.notifiedTurnStates.get(view.id) === noticeKey) return;
    if (this.notifiedTurnStates.size >= MAX_TRACKED_NOTIFIED_TURNS) {
      const oldest = this.notifiedTurnStates.keys().next();
      if (!oldest.done) this.notifiedTurnStates.delete(oldest.value);
    }
    this.notifiedTurnStates.set(view.id, noticeKey);
    // Detached on purpose: reading the configuration and posting the notification must never delay
    // or fail the turn that settled.
    void (async () => {
      const [configuration] = await this.db.select({ enabled: chatConfigurations.turnNotificationsEnabled, sound: chatConfigurations.turnNotificationSound })
        .from(chatConfigurations).where(eq(chatConfigurations.workspaceId, workspaceId)).orderBy(desc(chatConfigurations.revision)).limit(1);
      if (configuration && !configuration.enabled) return;
      this.hostNotifications.notify({
        title: CHAT_TURN_NOTIFICATION_TITLE,
        subtitle: CHAT_TURN_NOTIFICATION_SUBTITLES[settled],
        body: chatTurnNotificationBody(view, settled),
        sound: configuration?.sound ?? CHAT_TURN_NOTIFICATION_DEFAULT_SOUND,
      });
    })().catch((error) => {
      this.logger.warn(`Chat turn notification for ${view.id} was not sent: ${error instanceof Error ? error.message : 'unknown error'}.`);
    });
  }

  private async persistEvent(executionId: string, data: AgentExecutionEventData): Promise<void> {
    if (data.kind === 'message_delta' && data.finalText === undefined) {
      let batch = this.textBatches.get(executionId);
      if (!batch) {
        batch = new StreamBatch(
          (value) => this.writeEvent(executionId, value),
          (left, right) => {
            const { delta: _left, ...a } = left;
            const { delta: _right, ...b } = right;
            return JSON.stringify(a) === JSON.stringify(b) ? { ...left, delta: left.delta + right.delta } : undefined;
          },
          (value) => Buffer.byteLength(value.delta),
        );
        this.textBatches.set(executionId, batch);
      }
      batch.push(data);
      return;
    }
    const batch = this.textBatches.get(executionId);
    if (batch) {
      try { await batch.flush(); }
      finally { if (this.textBatches.get(executionId) === batch) this.textBatches.delete(executionId); }
    }
    await this.writeEvent(executionId, data);
  }

  private async writeEvent(executionId: string, data: AgentExecutionEventData): Promise<void> {
    const previous = this.eventQueues.get(executionId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const owner = this.db.select({ workspaceId: agentExecutions.workspaceId }).from(agentExecutions).where(eq(agentExecutions.id, executionId)).get();
      if (owner && conversationState(this.db, owner.workspaceId, executionId) !== 'active') return;
      // A snapshot is a complete execution view, so it supersedes every earlier one.
      // The new row is allocated first so that deleting a trailing snapshot never
      // lets a later event reuse its sequence.
      // Reserve the writer before reading: WAL read-to-write promotion can fail with
      // SQLITE_BUSY_SNAPSHOT if maintenance commits meanwhile, bypassing busy_timeout.
      const row = this.db.transaction((transaction) => {
        if (data.kind === 'background_task'
          && (!owner || findChatBackgroundTask(transaction, owner.workspaceId, data.task.executionId)?.conversationId !== executionId)) return undefined;
        if (data.kind === 'snapshot' || data.kind === 'background_task') {
          const taskId = data.kind === 'background_task' ? data.task.id : undefined;
          const previous = transaction.select({ data: agentExecutionEvents.data }).from(agentExecutionEvents)
            .where(and(eq(agentExecutionEvents.executionId, executionId), eq(agentExecutionEvents.kind, data.kind),
              taskId === undefined ? undefined : sql`json_extract(${agentExecutionEvents.data}, '$.task.id') = ${taskId}`))
            .orderBy(desc(agentExecutionEvents.sequence)).get();
          if (JSON.stringify(previous?.data) === JSON.stringify(data)) return undefined;
        }
        const inserted = transaction.insert(agentExecutionEvents).values({
          executionId,
          kind: data.kind,
          sequence: sql<number>`coalesce((select max(sequence) from agent_execution_events where execution_id = ${executionId}), 0) + 1`,
          data,
        }).returning().get();
        if (inserted && data.kind === 'native_activity' && data.phase === 'tool_progress') {
          transaction.delete(agentExecutionEvents).where(and(eq(agentExecutionEvents.executionId, executionId), lt(agentExecutionEvents.sequence, inserted.sequence),
            sql`json_extract(${agentExecutionEvents.data}, '$.kind') = 'native_activity'`, sql`json_extract(${agentExecutionEvents.data}, '$.phase') = 'tool_progress'`,
            sql`json_extract(${agentExecutionEvents.data}, '$.toolCallId') = ${data.toolCallId}`)).run();
        }
        if (inserted && data.kind === 'snapshot') {
          transaction.delete(agentExecutionEvents).where(and(
            eq(agentExecutionEvents.executionId, executionId),
            lt(agentExecutionEvents.sequence, inserted.sequence),
            eq(agentExecutionEvents.kind, 'snapshot'),
          )).run();
        }
        return inserted;
      }, { behavior: 'immediate' });
      if (!row) return;
      const event = toExecutionEvent(row);
      for (const listener of this.listeners) { try { listener(event); } catch (error) { this.logger.warn(`Chat subscriber failed: ${String(error)}`); } }
    });
    this.eventQueues.set(executionId, next);
    try {
      await next;
    } finally {
      if (this.eventQueues.get(executionId) === next) this.eventQueues.delete(executionId);
    }
  }
}

function normalizeUserMessage(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) throw new BadRequestException('An Agent message is required.');
  return input.trim();
}

// Short context for a host notification: the pending question, the failure reason, or the reply the
// turn produced, falling back to the request it answered. The sender truncates and escapes it.
export function chatTurnNotificationBody(view: Pick<AgentExecutionView, 'messages' | 'pendingQuestion' | 'error' | 'errorCode'>, settled: 'completed' | 'failed' | 'waiting_for_input'): string {
  if (settled === 'waiting_for_input') return view.pendingQuestion?.question?.trim() || 'Chat 正在等待你的回答。';
  if (settled === 'failed') return view.error?.trim() || view.errorCode?.trim() || 'Chat 对话执行失败。';
  const spoken = view.messages.filter((message) => message.content.trim());
  const latest = [...spoken].reverse().find((message) => message.role === 'assistant') ?? spoken.at(-1);
  return latest?.content.trim() || 'Chat 已完成这一轮对话。';
}

function turnTaskReports(execution: { id: string; turnUserMessageId: string | null; displayMessages: StoredAgentDisplayMessage[] }): StoredAgentDisplayMessage[] {
  const turnStart = execution.displayMessages.findIndex((message) => message.id === execution.turnUserMessageId) + 1;
  return execution.displayMessages.slice(turnStart).filter((message) => message.agentMessage?.executionId === execution.id
    && ['result', 'note', 'progress'].includes(message.agentMessage.format));
}

function normalizeAssistantMessage(input: string): string {
  const trimmed = input.trim();
  return /^\\+$/.test(trimmed) ? '' : input;
}

function toolCallOutput(call: typeof agentToolCalls.$inferSelect, workspaceId: string): GatewayToolResultOutput {
  const output = call.output || '(no output)';
  const header = `status=${call.status}\nexitCode=${call.exitCode ?? 'none'}\n\n`;
  const marker = '\n\n[Output limited to 60000 characters for Chat context; full output remains in the execution record.]';
  const boundedOutput = call.toolName === 'skill_script' && header.length + output.length > 60_000
    ? `${output.slice(0, Math.max(0, 60_000 - header.length - marker.length))}${marker}`
    : output;
  const expectedInput = call.agentId !== CHAT_AGENT_ID && call.status === 'failed' && isProtectedPlatformSkillId(workspaceId, call.skillId) && call.scriptPath
    ? platformToolManifest(call.packageFiles)[call.scriptPath]?.inputSchema : undefined;
  const details = `${header}${boundedOutput}${expectedInput ? `\n\nExpected input for this tool (correct the request against it before retrying):\n${JSON.stringify(expectedInput)}` : ''}`;
  return call.status === 'completed' ? { type: 'text', value: details } : { type: 'error-text', value: details };
}

function protectedPlatformSkillIds(workspaceId: string): string[] {
  // Existing immutable capability snapshots keep the pre-local core ID.
  return [...WORKLITE_PROTECTED_SKILL_NAMES.map((name) => localSkillId(workspaceId, skillDirectoryName(name), 'platform'))];
}

function isProtectedPlatformSkillId(workspaceId: string, skillId: string | null | undefined): boolean {
  return skillId != null && protectedPlatformSkillIds(workspaceId).includes(skillId);
}

function diagnosticModelMessages(messages: readonly StoredAgentModelMessage[], calls: readonly (typeof agentToolCalls.$inferSelect)[]): GatewayAgentMessage[] {
  const references = new Map<string, GatewayToolResultOutput>();
  for (const call of calls) {
    let data: Record<string, unknown> | null;
    try { data = asRecord(asRecord(JSON.parse(call.output))?.data); } catch { continue; }
    if (!data || data.recordSelection || !Array.isArray(data.events) || !data.events.some((event: unknown) => asRecord(asRecord(event)?.data)?.kind === 'snapshot')) continue;
    references.set(call.toolCallId, { type: 'text', value: JSON.stringify({
      status: call.status, exitCode: call.exitCode,
      note: 'This full conversation log includes repeated replay snapshots. Its original output is retained; inspect the current diagnostic selection instead of loading the complete snapshot history into model context. No command was repeated.',
      conversation: data.conversation,
      outputReference: { tool: 'inspect_chat_conversation', input: { conversationId: call.executionId, toolCallId: call.id }, commandExecutionId: call.commandExecutionId, characters: call.output.length },
      diagnosticReference: { tool: 'inspect_chat_conversation', input: { conversationId: asRecord(data.conversation)?.id, records: true } },
    }) });
  }
  return messages.map((message) => message.role === 'tool' ? { ...message, content: message.content.map((part) => references.has(part.toolCallId) ? { ...part, output: references.get(part.toolCallId)! } : part) } : message);
}

function modelToolName(call: typeof agentToolCalls.$inferSelect, messages: readonly StoredAgentModelMessage[] = []): string {
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const requested = message.content.find((part) => part.type === 'tool-call' && part.toolCallId === call.toolCallId);
    // A call_tool dispatch reports its result under the tool it ran.
    if (requested?.type === 'tool-call') return dispatchedToolCall(requested.toolName, requested.input).toolName;
  }
  if (call.toolName === 'builtin') return call.mcpToolName ?? 'builtin';
  if (call.toolName === 'mcp' && call.mcpServerId && call.mcpToolName) return `mcp_${call.mcpServerId}_${call.mcpToolName}`;
  if (call.toolName === 'skill_script') return call.mcpToolName ?? 'skill_script';
  return call.toolName;
}

function chatModelUserIndex(history: readonly StoredAgentModelMessage[], displayMessageId: string): number {
  return history.findIndex((message) => message.role === 'user' && message.displayMessageId === displayMessageId);
}

function appendCancelledToolResults(history: readonly StoredAgentModelMessage[], calls: readonly (typeof agentToolCalls.$inferSelect)[], workspaceId: string): StoredAgentModelMessage[] {
  const knownCalls = new Set(history.flatMap((message) => message.role === 'assistant'
    ? message.content.flatMap((part) => part.type === 'tool-call' ? [part.toolCallId] : []) : []));
  const knownResults = new Set(history.flatMap((message) => message.role === 'tool' ? message.content.map((part) => part.toolCallId) : []));
  const results = calls.filter((call) => !call.resultAppended && knownCalls.has(call.toolCallId) && !knownResults.has(call.toolCallId)).map((call) => ({
    type: 'tool-result' as const,
    toolCallId: call.toolCallId,
    toolName: modelToolName(call, history),
    output: call.status === 'running' ? { type: 'error-text' as const, value: 'The tool execution was cancelled by the user.' } : toolCallOutput(call, workspaceId),
  }));
  return insertAgentToolResults(history, results);
}

function executableSkillScripts(
  skill: { id: string; name: string; files: ReadonlyArray<{ path: string; content: string }> },
  definitions: Readonly<Record<string, GatewayToolDefinition>>,
) {
  return skill.files.filter((file) => file.path.startsWith('scripts/') && file.content.startsWith('#!'))
    .map((file) => ({ skillId: skill.id, skillName: skill.name, path: file.path, tool: definitions[file.path] }));
}

// The protected platform package keys script tools by script path and runtime tools by a non-script key.
// Runtime-only tools are never exposed as skill_script calls.
function platformToolManifest(files: ReadonlyArray<{ path: string; content: string }>): Record<string, GatewayToolDefinition> {
  const manifest = files.find((file) => file.path === 'scripts/tools.json');
  return manifest ? JSON.parse(manifest.content) as Record<string, GatewayToolDefinition> : {};
}

export function platformRuntimeTool(files: ReadonlyArray<{ path: string; content: string }>, name: string): GatewayToolDefinition | undefined {
  return Object.entries(platformToolManifest(files)).find(([key, tool]) => !key.startsWith('scripts/') && tool.name === name)?.[1];
}

function toToolCallView(call: typeof agentToolCalls.$inferSelect): AgentToolCallView {
  return { id: call.id, workingDirectory: call.workingDirectory, skillId: call.skillId, skillName: call.skillName, scriptPath: call.scriptPath, mcpServerId: call.mcpServerId, mcpToolName: call.mcpToolName, arguments: call.arguments, status: call.status, output: call.output, exitCode: call.exitCode, commandExecutionId: call.commandExecutionId, result: call.result, createdAt: call.createdAt.toISOString(), finishedAt: call.finishedAt?.toISOString() ?? null };
}

function toExecutionEvent(row: typeof agentExecutionEvents.$inferSelect): AgentExecutionEvent {
  const data = row.data as AgentExecutionEventData;
  return {
    sequence: row.sequence,
    executionId: row.executionId,
    data,
    createdAt: row.createdAt?.toISOString() ?? new Date().toISOString(),
  };
}

function toolAuditMetadata(call: typeof agentToolCalls.$inferSelect): Record<string, unknown> {
  return { agentId: call.agentId, executionId: call.executionId, toolCallId: call.toolCallId, toolName: call.toolName, mcpServerId: call.mcpServerId, mcpToolName: call.mcpToolName, workingDirectory: call.workingDirectory, skillId: call.skillId, skillName: call.skillName, scriptPath: call.scriptPath, arguments: call.arguments };
}

function platformFailureAudit(call: typeof agentToolCalls.$inferSelect, failure: PlatformFailure) {
  return { id: `failure_${call.id}`, workspaceId: call.workspaceId, action: 'platform.tool_failure', resource: call.id, metadata: { executionId: call.executionId, toolCallId: call.toolCallId, skillId: call.skillId, scriptPath: call.scriptPath, commandExecutionId: call.commandExecutionId, contractHash: platformContractHash(call.packageFiles), failure } };
}

type AgentScriptExecutionResult = {
  status: 'completed' | 'failed' | 'cancelled';
  output: string;
  result: WorkliteScriptResult | null;
  exitCode: number | null;
  commandExecutionId: string | null;
};

function parseWorkliteScriptResult(output: string): WorkliteScriptResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim());
  } catch {
    return null;
  }
  const wrapper = asRecord(parsed);
  const result = asRecord(wrapper?.worklite);
  if (!result || typeof result.type !== 'string') return null;
  if (result.type === 'provider_models') {
    const data = asRecord(wrapper?.data);
    return Object.keys(result).every((key) => key === 'type' || key === 'providerId')
      && typeof result.providerId === 'string' && result.providerId.length > 0 && result.providerId.length <= 240
      && Array.isArray(data?.models) && data.models.every((model) => typeof model === 'string' && model.trim().length > 0)
      && (data.providerId === undefined || data.providerId === result.providerId)
      ? { type: 'snapshot' } : null;
  }
  if (result.type === 'dispatch' && typeof result.submissionId === 'string' && typeof result.route === 'string' && /^\/(coding\/runs|workflows)\/[A-Za-z0-9_-]+$/.test(result.route)) return { type: 'dispatch', submissionId: result.submissionId, route: result.route };
  if (['coders', 'coder', 'coder-records', 'coder-memories', 'coder-memory', 'coder-group', 'coder-document', 'coder-run', 'coder-run-action'].includes(result.type)) return { type: 'snapshot' };
  if (result.type === 'snapshot') return Object.keys(result).length === 1 ? { type: 'snapshot' } : null;
  if (result.type === 'settings') {
    const appearance = result.appearance;
    return appearance === 'system' || appearance === 'light' || appearance === 'dark'
      ? Object.keys(result).length === 2 ? { type: 'settings', appearance } : null
      : null;
  }
  if (result.type === 'navigation') {
    const target = result.target;
    const route = typeof result.route === 'string' ? result.route : '';
    return isWorkliteNavigationTarget(target) && resolveWorkliteNavigationRoute(target) === route ? { type: 'navigation', target, route } : null;
  }
  if (result.type === 'resource') {
    const resourceType = result.resourceType;
    const id = typeof result.id === 'string' && result.id.length > 0 && result.id.length <= 240 ? result.id : null;
    const route = typeof result.route === 'string' ? result.route : '';
    if (!id || (resourceType !== 'provider' && resourceType !== 'skill' && resourceType !== 'mcp-server' && resourceType !== 'workflow')) return null;
    const expectedRoute = resourceType === 'provider' ? '/model-providers' : `/${resourceType === 'mcp-server' ? 'mcp-servers' : `${resourceType}s`}/${encodeURIComponent(id)}`;
    return route === expectedRoute ? { type: 'resource', resourceType, id, route } : null;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
