export * from './chat-message.ts';
import type { ChatAgentMessage } from './chat-message.ts';
/** Parameters belong to a model use site, never to a Provider's defaults. */
export type ModelParameters = {
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  serviceTier?: 'auto' | 'default' | 'fast' | 'priority' | 'flex';
  requestBody?: Record<string, unknown>;
};

export const MODEL_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export const MODEL_SERVICE_TIERS = ['auto', 'default', 'fast', 'priority', 'flex'] as const;
const RESERVED = new Set(['model', 'input', 'messages', 'system', 'instructions', 'stream', 'tools', 'tool_choice', 'parallel_tool_calls', 'store', 'previous_response_id', 'conversation', 'metadata', 'state', 'questions', '__proto__', 'constructor', 'prototype']);

export function validateModelParameters(value: unknown): ModelParameters {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Model parameters must be an object.');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!['reasoningEffort', 'serviceTier', 'requestBody'].includes(key)) throw new Error(`Unknown model parameter: ${key}.`);
  if (record.reasoningEffort !== undefined && !MODEL_REASONING_EFFORTS.includes(record.reasoningEffort as never)) throw new Error('Invalid reasoning effort.');
  if (record.serviceTier !== undefined && !MODEL_SERVICE_TIERS.includes(record.serviceTier as never)) throw new Error('Invalid service tier.');
  if (record.requestBody !== undefined) {
    if (!record.requestBody || typeof record.requestBody !== 'object' || Array.isArray(record.requestBody)) throw new Error('Request parameters must be a JSON object.');
    for (const key of Object.keys(record.requestBody)) if (RESERVED.has(key)) throw new Error(`Request parameters cannot override ${key}.`);
    if (JSON.stringify(record.requestBody).length > 16_384) throw new Error('Request parameters exceed 16 KiB.');
  }
  return value as ModelParameters;
}

export function modelRequestParameters(protocol: string, value?: ModelParameters | null): Record<string, unknown> {
  const parameters = validateModelParameters(value);
  const body = { ...parameters.requestBody };
  const anthropic = protocol === 'anthropic/messages';
  const openai = protocol.startsWith('openai/') || protocol === 'codex/responses';
  if (parameters.reasoningEffort) {
    if (anthropic) {
      if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(parameters.reasoningEffort)) throw new Error('This reasoning effort is not supported by the Anthropic protocol.');
      body.output_config = { ...asObject(body.output_config), effort: parameters.reasoningEffort };
    } else if (openai) {
      if (protocol === 'openai/chat') body.reasoning_effort = parameters.reasoningEffort;
      else body.reasoning = { ...asObject(body.reasoning), effort: parameters.reasoningEffort };
    } else throw new Error('Select reasoning parameters in the protocol request JSON.');
  }
  if (parameters.serviceTier) {
    if (anthropic) {
      if (!['default', 'fast'].includes(parameters.serviceTier)) throw new Error('Anthropic speed must be default or fast.');
      body.speed = parameters.serviceTier === 'fast' ? 'fast' : 'standard';
    } else if (openai) body.service_tier = protocol === 'codex/responses' && parameters.serviceTier === 'fast' ? 'priority' : parameters.serviceTier;
    else throw new Error('Select service parameters in the protocol request JSON.');
  }
  return body;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export type RunStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'waiting_for_input'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

export type NodeErrorPolicy = 'stop' | 'retry';

export type HealthResponse = {
  status: 'ok';
};

export type CommandExecutionStatus = 'queued' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled';

export type CreateCommandRequest = {
  command: string;
};

export type CommandExecutionEvent = {
  sequence: number;
  commandId: string;
  type: 'stdout' | 'stderr' | 'lifecycle';
  data: string;
  createdAt: string;
};

export type CommandExecutionView = {
  id: string;
  command: string;
  cwd: string;
  status: CommandExecutionStatus;
  pid: number | null;
  exitCode: number | null;
  signal: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type WorkspaceView = {
  id: string;
  slug: string;
  name: string;
};

export type ChatChannelConfigurationView = {
  id: 'wechat';
  updatedAt: string;
  wechat?: WechatConnectionView;
};

export type WechatOfficialAccountStatus = 'disconnected' | 'qr_pending' | 'connected' | 'error';

export type WechatOfficialAccountView = {
  id: string;
  displayName: string;
  status: WechatOfficialAccountStatus;
  qrCode: string | null;
  qrExpiresAt: string | null;
  lastVerifiedAt: string | null;
  lastError: string | null;
  updatedAt: string;
};

export type WechatLoginView = {
  id: string;
  status: 'pending' | 'scanned' | 'confirmed' | 'expired' | 'error';
  qrCodeUrl: string | null;
  error: string | null;
};

export type WechatConnectionView = {
  botId: string;
  hasToken: boolean;
  allowedUserId: string;
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  lastError: string | null;
  login: WechatLoginView | null;
};

export type UpdateChatChannelRequest = {
  wechat?: { allowedUserId: string };
};

export type ChatTarget =
  | { kind: 'conversation' }
  | { kind: 'coder'; coderId: string; projectDirectory: string; role?: AgentTeamRoleId }
  | { kind: 'workflow'; workflowId: string };

export type ChatTaskReference =
  | { kind: 'conversation'; executionId: string; backgroundTaskId?: string; afterMessageId: string | null; afterSequence: number; untilMessageId?: string | null; completionStatus?: string; completionError?: string | null; dispatchNotice?: string; deliverAfter?: string; agentMessageSeq?: number; agentMessageId?: string }
  | { kind: 'coder'; coderId: string; runId: string; groupId?: string }
  | { kind: 'workflow'; runId: string; workflowVersionId: string }
  | { kind: 'upgrade'; jobId: string };

/** Canonical input is owned by Chat. Channels translate native events without inferring intent. */
export type ChatInboundEnvelope = {
  id: string;
  metadata?: { externalMessageId?: string; receivedAt?: string };
} & (
  | { kind: 'message'; text: string; attachments?: Array<{ id: string; name: string; url: string; kind: 'image' | 'file' }> }
  | { kind: 'answer'; questionId: string; text: string }
  | { kind: 'authorization_result' | 'reconnect_result'; questionId: string; text: string; recoveryDecision?: 'adopt_command' | 'mark_failed' }
);

export type DispatchChatRequest = {
  submissionId: string;
  message: string;
  target: ChatTarget;
  executionId?: string | null;
  questionId?: string;
  newConversation?: boolean;
  recoveryDecision?: 'adopt_command' | 'mark_failed';
};

export type DispatchChatResponse = {
  submissionId: string;
  reference: ChatTaskReference;
};

export type WorkliteUpgradeView = {
  id: string;
  releaseHash: string;
  summary: string;
  phase: string;
  error: string | null;
  updatedAt: string;
  interruptionPolicy: 'cancel_active_work_without_resume';
};

export const CHAT_AGENT_ID = 'agt_system_helper_chat';
export const WORKLITE_PLATFORM_SKILL_NAME = 'worklite-platform';
// The legacy name remains reserved for immutable snapshots and persisted ID aliases.
export const WORKLITE_MODULE_SKILL_NAMES = [
  'worklite-agents',
  'worklite-artifacts',
  'worklite-workspace',
  'worklite-skills',
  'worklite-mcp-servers',
  'worklite-providers',
  'worklite-chat',
  'worklite-projects',
  'worklite-tasks',
  'worklite-diagnostics',
  'worklite-publishing',
  'worklite-deployment',
  'worklite-settings',
  'worklite-memory',
  'worklite-terminal',
] as const;
export const WORKLITE_PROTECTED_SKILL_NAMES: readonly string[] = [WORKLITE_PLATFORM_SKILL_NAME, ...WORKLITE_MODULE_SKILL_NAMES];


export type ChatChannelView = {
  id: string;
  name: string;
  builtIn: boolean;
  presentation: string[];
};

/** An external transport route, independent of conversation content and Agent output. */
export type ChatChannelBinding = {
  id: string;
  workspaceId: string;
  conversationId: string;
  channel: 'wechat';
  externalId: string;
};

export type ChatConversationState = 'active' | 'terminating' | 'terminated';
export type TerminateChatConversationResponse = { conversationId: string; state: 'terminated' };

export type ChatConversation = {
  state?: ChatConversationState;
  id: string;
  executionId: string | null;
  title: string;
  status: AgentExecutionStatus | 'queued' | 'task';
  createdAt: string;
  updatedAt: string;
};

export type ChatConversationList = {
  items: ChatConversation[];
  nextCursor: string | null;
};

export { chatSuggestionContext } from './chat-suggestions.ts';
export type { ChatSuggestion, ChatSuggestionResponse } from './chat-suggestions.ts';

export type ChatConversationView = {
  conversation: ChatConversation;
  execution: AgentExecutionView | null;
  pendingReceipts: Array<{ id: string; text: string; status: 'queued' | 'failed'; error: string | null; createdAt: string }>;
  submissions: ChatSubmissionView[];
};

export type ChatSubmissionView = {
  id: string;
  origin: string;
  executionId: string | null;
  message: string;
  reference: ChatTaskReference | null;
  outputMessageId: string | null;
  settled: boolean;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ChatConversationRecords = {
  conversation: ChatConversation;
  execution: AgentExecutionView | null;
  events: AgentExecutionEvent[];
  /** The newest 500 events across the independent channel routes, oldest first. */
  receipts: Array<{ id: string; payload: Record<string, unknown>; status: 'queued' | 'done' | 'failed'; error: string | null; createdAt: string }>;
  /** Total events across the independent channel routes; may exceed receipts.length. */
  receiptsTotal: number;
  submissions: ChatSubmissionView[];
  deliveries: Array<{ id: string; messageId: string | null }>;
};

export type ChatConversationRecordSection = 'events' | 'receipts' | 'submissions' | 'deliveries';
export type ChatConversationRecordPage<K extends ChatConversationRecordSection = ChatConversationRecordSection> = {
  items: ChatConversationRecords[K];
  nextCursor: string | null;
};

export type SummarizeChatConversationResponse = AgentExecutionView;

// Single source for Chat memory categories and their prompt-injection behavior;
// the API, platform tools and Web management surface all derive from this declaration.
export const CHAT_MEMORY_CATEGORIES = ['rule', 'preference', 'project', 'project_state', 'workflow', 'other'] as const;
export type ChatMemoryCategory = (typeof CHAT_MEMORY_CATEGORIES)[number];
export const CHAT_MEMORY_CATEGORY_META: Record<ChatMemoryCategory, { injection: 'always' | 'on_demand' }> = {
  rule: { injection: 'on_demand' },
  preference: { injection: 'on_demand' },
  project: { injection: 'on_demand' },
  project_state: { injection: 'on_demand' },
  workflow: { injection: 'on_demand' },
  other: { injection: 'on_demand' },
};
export const CHAT_MEMORY_DEFAULT_CATEGORY: ChatMemoryCategory = 'preference';

// macOS system sounds the Chat turn notification may use; the API accepts only these names, and an
// empty selection delivers the notification silently. The Web settings surface offers the same list.
export const CHAT_TURN_NOTIFICATION_SOUNDS: readonly string[] = ['Glass', 'Ping', 'Hero', 'Submarine', 'Blow', 'Bottle', 'Frog', 'Funk', 'Morse', 'Pop', 'Purr', 'Sosumi', 'Tink'];
export const CHAT_TURN_NOTIFICATION_DEFAULT_SOUND = 'Glass';

export type ChatMemoryView = {
  id: string;
  content: string;
  category: ChatMemoryCategory;
  sourceConversationId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ChatMemoryList = {
  items: ChatMemoryView[];
};

export type SaveChatMemoryRequest = {
  content: string;
  category?: ChatMemoryCategory;
  sourceConversationId?: string;
};

export type UpdateChatMemoryRequest = {
  content?: string;
  category?: ChatMemoryCategory;
};

// Runtime selection is independent of the model provider. Native retains WorkLite's tool loop.
export type AgentEngine = ProjectExecutor | 'antigravity';

export type AgentRuntimeConfiguration =
  | { kind: 'native' }
  | { kind: AgentEngine; projectDirectory: string; approvalPolicy?: 'auto' | 'ask' };

export type AgentCollaboration = {
  subAgentIds: string[];
  builtinToolNames?: string[];
  privateTools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown>; handler: { kind: 'capability'; capabilityId: string } | { kind: 'command'; command: string; workingDirectory: string } }>;
  capabilities: Array<{ id: string; type: string; typeVersion: string; config: Record<string, unknown> }>;
  publicModels?: string[];
  modelParameters?: Record<string, ModelParameters>;
  outputFormat?: 'text' | 'json';
  outputContract?: unknown;
  allowEmptyOutputKeys?: string[];
  requiredSkillIds?: string[];
  limits?: { maxToolCalls?: number; maxToolRounds?: number; maxToolResultChars?: number; maxOutputTokens?: number };
};

export type AgentView = {
  modelParameters?: ModelParameters;
  subAgents?: AgentView[];
  collaboration?: AgentCollaboration | null;
  /** Execution choice for user-managed Agents; omitted for Chat. */
  runtime?: AgentRuntimeConfiguration;
  chatConfiguration?: { revision: number; summarizePrompt: string; turnNotificationsEnabled: boolean; turnNotificationSound: string; skillIds: string[] };
  id: string;
  workspaceSlug: string;
  kind: 'system' | 'custom';
  name: string;
  responsibility: string;
  systemPrompt: string;
  initials: string;
  model: string;
  providerId: string | null;
  providerName: string | null;
  skills: Array<{
    id: string;
    name: string;
    version: string;
    validation: 'valid' | 'invalid' | 'pending';
  }>;
  mcpServers: Array<{
    id: string;
    name: string;
    version: string;
    connection: 'connected' | 'unreachable' | 'auth_failed' | 'unconfigured';
    allowedTools: number;
  }>;
  updatedAt: string;
};

export type AgentVersionView = {
  modelParameters?: ModelParameters;
  runtime?: AgentRuntimeConfiguration;
  id: string;
  agentId: string;
  version: number;
  name: string;
  responsibility: string;
  systemPrompt: string;
  providerId: string | null;
  model: string;
  skillIds: string[];
  mcpServerIds: string[];
  createdAt: string;
};

export type AgentExecutionStatus = 'running' | 'waiting_for_input' | 'completed' | 'failed' | 'cancelled';

export type AgentExecutionPhase = 'model' | 'skill' | 'recovery';

export type AgentExecutionErrorCode =
  | 'provider'
  | 'provider_request'
  | 'invalid_request'
  | 'invalid_tool_request'
  | 'incomplete_tool_request'
  | 'missing_tool_results'
  | 'too_many_tool_calls'
  | 'skill'
  | 'mcp'
  | 'restarted'
  | 'internal';

export type ChatProgressReport = {
  // stage/progress/updatedAt are presentation fields for the collapsible Web card; the reminder
  // text and its dedupe signature do not depend on them.
  items: Array<{ kind: 'task' | 'coder' | 'workflow' | 'agent'; id: string; title: string; status: string; agentId?: string; runId?: string; task?: string; stage?: string; progress?: string; updatedAt?: string }>;
};

export type AgentExecutionMessage = {
  agentMessage?: ChatAgentMessage;
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  /** Elapsed wall time from the triggering user input to this reply. */
  replyDurationMs?: number;
  progressReport?: ChatProgressReport;
  // A summary divider marks where a /summarize compressed the model context; it is a
  // transcript marker persisted among the display messages, not a spoken message.
  kind?: 'summary_divider';
  /** The model's visible reasoning (thinking) for the step that produced this message. */
  reasoning?: string;
};

/** Token totals of one conversation's own model requests. costUsd is null without a known price. */
export type AgentExecutionUsage = {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
};

/** Edit a user message (replacing it and everything after it) or regenerate the reply after it. */
export type RewindAgentExecutionRequest = {
  messageId: string;
  /** Replacement text; omit to regenerate the reply to the existing message. */
  message?: string;
};

export type AgentPlanStep = {
  step: string;
  status: 'pending' | 'in_progress' | 'completed';
};

export type BackgroundQuestionMode = 'direct' | 'chat';

export type AgentPendingQuestion = {
  /** A question owned by another execution, shown in its Chat conversation. */
  background?: true;
  chatMessageExecutionId?: string;
  ownerExecutionId?: string;
  runtimeInteractionId?: string;
  action?: 'new_conversation' | 'confirm_execution';
  projectTaskId?: string;
  shellCallId?: string;
  recovery?: { operationKey: string; commandExecutionId?: string };
  id: string;
  question: string;
  options: string[];
  createdAt: string;
};

export type AgentToolCallStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export type ProjectExecutor = 'codex' | 'claude';

export type ProjectExecutorLaunchView =
  | { executor: 'codex'; commandArguments: string[]; model: string | null; configDirectory?: string; modelSource?: 'task' | 'configuration' | 'executor' }
  | { executor: 'claude'; commandArguments: string[]; baseUrl: string; model: string | null; modelSource?: 'task' | 'configuration' | 'executor' };

export type ChatAttachmentView = {
  id: string; fileName: string; mimeType: string; size: number;
  /** Same-origin API path, e.g. /api/chat/attachments/att_…; used as the Markdown image target. */
  url: string;
  markdown: string;
  expiresAt: string;
};

// Attachment images are referenced in message text as ![description](/api/chat/attachments/att_…),
// the same form for executor-produced report images and for images the user pasted into the Web
// composer. A fresh instance per call keeps the global flag's lastIndex from leaking between callers.
export function chatAttachmentImagePattern(): RegExp {
  return /!\[([^\]\n]*)\]\((?:https?:\/\/[^\s)]*?)?\/api\/chat\/attachments\/(att_[A-Za-z0-9-]+)\)/g;
}

export type ChatAttachmentImageReference = { alt: string; id: string; url: string };

/** Separates a message's prose from the attachment images embedded in it, in order of appearance. */
export function splitChatAttachmentImages(markdown: string): { text: string; images: ChatAttachmentImageReference[] } {
  const images = Array.from(markdown.matchAll(chatAttachmentImagePattern()), (match) => ({
    alt: (match[1] ?? '').trim(), id: match[2]!, url: `/api/chat/attachments/${match[2]!}`,
  }));
  if (!images.length) return { text: markdown, images };
  const text = markdown.replace(chatAttachmentImagePattern(), '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, images };
}

// A user-submitted mid-run correction, an increment on the captured goal rather than a replacement.
// 'delivered' reached the live Codex turn through turn/steer; 'queued' is waiting for the task's
// next round boundary (Claude Code, or a Codex turn that could not accept it); 'consumed' was
// injected into the input of the round that started at that boundary. `seq`, `source`, `consumedAt`
// and `consumedTurn` are absent on instructions recorded before they existed; consumedTurn is the
// 1-based round of the task in which the instruction was applied.
export type ProjectTaskSteerInstruction = {
  id: string;
  seq?: number;
  source?: 'user';
  text: string;
  createdAt: string;
  status: 'delivered' | 'queued' | 'consumed';
  consumedAt?: string;
  consumedTurn?: number;
};

export type SteerProjectTaskRequest = {
  text: string;
};

export type ChatProjectTaskView = {
  executor: ProjectExecutor | null;
  launch?: ProjectExecutorLaunchView;
  id: string; executionId: string; goal: string; projectDirectory: string; model: string;
  status: 'running' | 'waiting_for_input' | 'waiting_for_recovery' | 'succeeded' | 'failed' | 'cancelled';
  stage: 'starting' | 'working' | 'responding' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';
  configurationRevision: number; pendingQuestion: AgentPendingQuestion | null;
  activityCount: number; activityPhases: Record<string, number>; activities: Array<Record<string, unknown>>; activitiesTruncated?: boolean; result: string; error: string | null;
  progressText: string;
  // Submitted mid-run corrections, newest last. A steerable task (running, not yet waiting for a
  // question) accepts another; a settled task's queue is read-only evidence.
  steerQueue: ProjectTaskSteerInstruction[];
  operationCount: number; operationStatuses: Record<string, number>;
  operations: Array<{ key: string; toolName: string; status: 'reserved' | 'completed' | 'uncertain' | 'failed'; commandExecutionId: string | null; inputSummary: string | null; failureReason: string | null }>;
  // Historical WorkLite-managed worktree isolation; new project tasks leave these fields empty.
  worktreePath?: string | null; worktreeBranch?: string | null; baseBranch?: string | null; baseCommit?: string | null;
  mergeStatus?: 'not_attempted' | 'merging' | 'merged' | 'merged_cleanup_pending' | 'conflict' | 'skipped_not_git' | 'skipped_read_only'; mergeError?: string | null;
  createdAt: string; updatedAt: string;
};

export type ChatProjectOperationDetailView = {
  taskId: string;
  key: string;
  toolName: string;
  status: 'reserved' | 'completed' | 'uncertain' | 'failed';
  commandExecutionId: string | null;
  result: unknown;
  failureReason: string | null;
};

export type AgentToolCallView = {
  agentInvocation?: { agentId: string; agentName: string; runId: string; executionId?: string; task: string; status?: AgentExecutionStatus | 'paused'; phase?: AgentExecutionPhase; error?: string | null; currentActivity?: AgentRunView['currentActivity']; finishedAt?: string | null };
  shell?: { command: string; state: 'awaiting_confirmation' | 'authorized' | 'reserved' | 'uncertain' | 'settled'; authorizationId?: string; approvedAt?: string };
  projectTask?: ChatProjectTaskView;
  /** Present only for a Chat `ask_user` call: the stored question and the user's accepted answer, if any. */
  question?: { text: string; answer: string | null };
  id: string;
  workingDirectory: string;
  skillId: string | null;
  skillName: string | null;
  scriptPath: string | null;
  mcpServerId: string | null;
  mcpToolName: string | null;
  arguments: string[];
  status: AgentToolCallStatus;
  output: string;
  exitCode: number | null;
  commandExecutionId: string | null;
  result: WorkliteScriptResult | null;
  createdAt: string;
  finishedAt: string | null;
};

export type ChatExecutionAuthorization = {
  id: string; questionId: string; proposal: string;
  status: 'pending' | 'approved' | 'declined'; approvedAt: string | null; createdAt: string;
};

export type QueuedAgentMessage = {
  id: string;
  message: string;
  mode: 'steering' | 'follow_up';
  createdAt: string;
};

export type ChatContextCompactionProgress = {
  id: string;
  userMessageId?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  round: number;
  completed: number;
  total: number;
};

type BackgroundTaskState = {
  id: string;
  executionId: string;
  status: 'queued' | AgentExecutionStatus;
  phase: AgentExecutionPhase;
  errorCode: AgentExecutionErrorCode | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

/** One invocation of Chat in a conversation. */
export type ChatTurnBackgroundTask = BackgroundTaskState & {
  kind: 'chat';
  userMessageId: string;
};

/** A top-level Agent execution associated with a Chat conversation. */
export type ChatAgentBackgroundTask = BackgroundTaskState & {
  kind: 'agent';
  conversationId: string;
  agentId: string;
  status: AgentExecutionStatus;
};

export type ChatBackgroundTask = ChatTurnBackgroundTask | ChatAgentBackgroundTask;

/** Latest reported progress, with status supplied by the task owner. */
export type ChatBackgroundTaskProgress = {
  taskId: string;
  kind: ChatBackgroundTask['kind'];
  agentId?: string;
  agentName?: string;
  status: BackgroundTaskState['status'];
  updatedAt: string | null;
  items: ChatProgressReport['items'];
  truncated?: true;
};

export type ChatBackgroundProgressResponse = {
  items: ChatBackgroundTaskProgress[];
  hasMore: boolean;
};

export type AgentExecutionView = {
  backgroundTask?: ChatTurnBackgroundTask;
  transferredAgentFailures?: NonNullable<AgentToolCallView['agentInvocation']>[];
  contextCompaction?: ChatContextCompactionProgress;
  queuedMessages?: QueuedAgentMessage[];
  executionAuthorization: ChatExecutionAuthorization | null;
  id: string;
  agentId: string;
  status: AgentExecutionStatus;
  /** Chat only: aggregate conversation state, including its independent background work.
   * status remains the current turn state for scheduling, questions and message submission. */
  conversationStatus?: AgentExecutionStatus;
  phase: AgentExecutionPhase;
  errorCode: AgentExecutionErrorCode | null;
  messages: AgentExecutionMessage[];
  toolCalls: AgentToolCallView[];
  error: string | null;
  plan: AgentPlanStep[];
  pendingQuestion: AgentPendingQuestion | null;
  contextDropped: number;
  /** Native executions only: token totals of this execution's own model requests. */
  usage?: AgentExecutionUsage;
  createdAt: string;
  updatedAt: string;
};

export type AgentRunActivityView =
  | { id: string; kind: 'message'; text: string }
  | { id: string; kind: 'reasoning'; text: string }
  | { id: string; kind: 'tool'; toolName: string; summary?: string; input?: string; output?: string; status: 'running' | 'completed' | 'failed' | 'interrupted' };

/** A recorded invocation, including calls delegated from Chat or another Agent. */
export type AgentRunView = {
  id: string;
  executionId: string;
  agentId: string;
  agentName: string;
  parentRunId: string | null;
  task: string;
  currentActivity?: { phase: 'model' | 'tool'; toolName?: string } | null;
  status: AgentExecutionStatus | 'paused';
  usage: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null; cacheReadTokens?: number | null; cacheCreationTokens?: number | null } | null;
  /** Actual model reported by a completed native model round. */
  model?: string;
  runtime?: AgentRuntimeConfiguration['kind'];
  commandExecutionId?: string;
  output: string;
  /** User-visible engine messages and tool activity, loaded for run details. */
  activities?: AgentRunActivityView[];
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
};

export type AgentRunListView = { items: AgentRunView[]; hasMore: boolean };
export type AgentRunDetailView = {
  run: AgentRunView;
  invocations: AgentRunView[];
  artifacts: Array<{ id: string; name: string }>;
  /** Gateway-only accounting for this invocation and its descendants. Never add to runtime usage. */
  gatewayUsage?: {
    status: 'available' | 'unavailable';
    summary: PortkeyGatewayStats['summary'] | null;
    groups: GatewayAttributionGroup[];
  };
};

export type AgentExecutionEventData =
  | { kind: 'background_task'; task: ChatBackgroundTask }
  | ({ kind: 'agent_message'; messageId: string; content: string; replyDurationMs?: number } & ChatAgentMessage)
  | { kind: 'context_compaction'; progress: ChatContextCompactionProgress }
  | { kind: 'native_activity'; taskId?: string; phase: 'model_start' | 'model_end' | 'tool_input' | 'tool_start' | 'tool_progress' | 'tool_end' | 'run_end'; toolCallId?: string; toolName?: string; text?: string; status?: string }
  | { kind: 'snapshot'; execution: AgentExecutionView }
  // finalText ends this message. delta remains append-only for existing stream consumers.
  | { kind: 'message_delta'; messageId: string; delta: string; progressReport?: ChatProgressReport; finalText?: string; replyDurationMs?: number }
  | { kind: 'reasoning_delta'; messageId: string; delta: string }
  | { kind: 'status'; status: AgentExecutionStatus; conversationStatus?: AgentExecutionStatus; phase: AgentExecutionPhase; errorCode: AgentExecutionErrorCode | null; error: string | null }
  | { kind: 'tool_call'; call: AgentToolCallView };

export type AgentExecutionEvent = {
  sequence: number;
  executionId: string;
  data: AgentExecutionEventData;
  createdAt: string;
};

export type CreateAgentExecutionRequest = {
  projectDirectory?: string;
  message: string;
};

export type ContinueAgentExecutionRequest = {
  message: string;
  mode?: 'steering' | 'follow_up';
  messageId?: string;
};

export type AnswerAgentQuestionRequest = {
  recoveryDecision?: 'adopt_command' | 'mark_failed';
  questionId: string;
  answer: string;
};

export type CreateAgentRequest = {
  modelParameters?: ModelParameters;
  parentAgentId?: string;
  collaboration?: AgentCollaboration | null;
  runtime?: AgentRuntimeConfiguration;
  name: string;
  responsibility: string;
  systemPrompt: string;
  providerId: string | null;
  model: string;
  skillIds: string[];
  mcpServerIds: string[];
};

export type CreateAgentVersionRequest = Record<string, never>;

export type UpdateAgentRequest = Partial<CreateAgentRequest> & {
  providerId?: string | null;
  // Custom prompt for /summarize; an omitted key keeps it, an empty string restores the built-in default.
  summarizePrompt?: string;
  // macOS host notification for a settled Chat conversation turn, and its system sound name; an
  // empty sound name delivers the notification silently.
  turnNotificationsEnabled?: boolean;
  turnNotificationSound?: string;
  expectedConfigurationRevision?: number;
};

export type WorkliteFixedNavigationTarget =
  | 'home'
  | 'chat'
  | 'skills'
  | 'mcp-servers'
  | 'model-providers'
  | 'logs'
  | 'agents'
  | 'settings-appearance'
  | 'settings-usage'
  | 'settings-audit-log';

// A Workflow editor target addresses one workflow by id, such as `/workflows/wf_...`.
export type WorkliteNavigationTarget = WorkliteFixedNavigationTarget | `/agents/${string}`;

export type WorkspaceSettingsView = {
  appearance: 'system' | 'light' | 'dark';
  updatedAt: string;
};

export type UpdateWorkspaceSettingsRequest = Partial<Pick<WorkspaceSettingsView, 'appearance'>>;

export type PortkeyGatewayStatus = 'starting' | 'running' | 'failed';

export type PortkeyGatewayView = {
  port: number;
  host: string;
  status: PortkeyGatewayStatus;
  error: string | null;
  updatedAt: string;
};

export type CodexAccountView = {
  id: string;
  name: string;
  enabled: boolean;
  autoPauseOnExpired: boolean;
  concurrency: number;
  priority: number;
  rateMultiplier: number;
  email: string | null;
  accountId: string | null;
  planType: string | null;
  expiresAt: string | null;
  status: 'connected' | 'expired' | 'disabled' | 'error';
  error?: string;
};

export type CodexAuthStatus = {
  status: 'connected' | 'disconnected' | 'login_pending' | 'error';
  authMethod: 'oauth' | 'environment' | null;
  email: string | null;
  accountId: string | null;
  planType: string | null;
  expiresAt: string | null;
  accounts: CodexAccountView[];
  authorizationUrl?: string;
  sessionId?: string;
  error?: string;
};

export type CodexRateLimitWindow = {
  usedPercent: number;
  limitWindowSeconds: number;
  resetsAt: string;
};

export type CodexRateLimit = {
  id: string;
  name: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
};

export type CodexRateLimitSnapshot = {
  planType: string | null;
  limits: CodexRateLimit[];
};

export type CodexAccountUsageView = {
  accountId: string;
  status: 'connected' | 'disabled' | 'expired' | 'error' | 'unavailable';
  planType: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
  fetchedAt: string | null;
  error?: string;
};

export type CodexAccountUsageSnapshot = {
  accounts: CodexAccountUsageView[];
  fetchedAt: string;
};

export type GatewayTimeRange = {
  from?: string;
  to?: string;
};

/**
 * The platform features a Gateway request can be charged to. Every WorkLite path
 * that reaches the Gateway declares exactly one of these; a request that declares
 * none is recorded as `unattributed` rather than joining another surface's totals.
 */
export const GATEWAY_SURFACES = [
  'chat',
  'chat_project_task',
  'chat_investigation',
  'agent',
  'workflow',
  'coder',
  'coder_project_task',
  'provider_test',
  'external',
  'unattributed',
] as const;

export type GatewaySurface = (typeof GATEWAY_SURFACES)[number];

// team_run groups by Coder Run; node_run by node (one Coder role task attempt or one
// Workflow node run) and keeps the parent Run id on every row. Under node_run a Run's traffic
// recorded before node attribution existed is one row with a null nodeRunId.
export const GATEWAY_STATS_GROUP_BYS = ['surface', 'conversation', 'executor', 'coder', 'workflow', 'team_run', 'node_run', 'agent_run'] as const;

export type GatewayStatsGroupBy = (typeof GATEWAY_STATS_GROUP_BYS)[number];

/** Filters that select one surface's traffic; they apply to statistics and details alike. */
export type GatewayAttributionFilters = {
  surface?: GatewaySurface;
  conversationId?: string;
  /** One recorded Agent invocation id, or a comma-separated list (includes no descendants implicitly). */
  agentRunId?: string;
  /** Owning execution id; includes all its Agent invocations and executors. */
  agentExecutionId?: string;
  projectTaskId?: string;
  executor?: string;
  coderId?: string;
  /** One Coder Run id, or a comma-separated list of ids. */
  teamRunId?: string;
  workflowId?: string;
  workflowRunId?: string;
  /** One node run id (Coder task attempt id or Workflow node run id), or a comma-separated list. */
  nodeRunId?: string;
};

export type GatewayAttributionGroup = {
  /** Stable identity of this group within the active groupBy. */
  key: string;
  surface: GatewaySurface | null;
  conversationId: string | null;
  agentRunId?: string | null;
  agentExecutionId?: string | null;
  executor: string | null;
  coderId: string | null;
  teamRunId: string | null;
  workflowId: string | null;
  workflowRunId: string | null;
  nodeRunId: string | null;
  requests: number;
  successful: number;
  failed: number;
  averageLatencyMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  totalTokens: number | null;
  usageRequests: number;
};

export type PortkeyGatewayStatsBreakdown = {
  provider: string;
  model: string;
  requests: number;
  successful: number;
  failed: number;
  averageLatencyMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  totalTokens: number | null;
  usageRequests: number;
  endpoints: Array<{ endpoint: string; requests: number }>;
  statuses: Array<{ status: number; requests: number }>;
};

export type PortkeyGatewayStats = {
  from: string;
  to: string;
  summary: {
    requests: number;
    successful: number;
    failed: number;
    successRate: number | null;
    averageLatencyMs: number | null;
    promptTokens: number | null;
    completionTokens: number | null;
    cacheReadTokens: number | null;
    cacheCreationTokens: number | null;
    totalTokens: number | null;
    usageRequests: number;
  };
  breakdown: PortkeyGatewayStatsBreakdown[];
  /**
   * Usage grouped by platform surface rather than provider and model. It is additive:
   * `summary` and `breakdown` keep their original meaning, so a reader built before
   * attribution existed is unaffected.
   */
  attribution: {
    groupBy: GatewayStatsGroupBy;
    groups: GatewayAttributionGroup[];
  };
};

export type PortkeyGatewayStatsQuery = GatewayTimeRange & GatewayAttributionFilters & {
  groupBy?: GatewayStatsGroupBy;
};

export type PortkeyGatewayModel = {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
};

export type PortkeyGatewayModelList = {
  object: 'list';
  data: PortkeyGatewayModel[];
};

export type WorkliteScriptResult =
  | { type: 'resource'; resourceType: 'provider' | 'skill' | 'mcp-server' | 'workflow'; id: string; route: string }
  | { type: 'navigation'; target: WorkliteNavigationTarget; route: string }
  | { type: 'settings'; appearance: WorkspaceSettingsView['appearance'] }
  | { type: 'dispatch'; submissionId: string; route: string }
  | { type: 'snapshot' };

export type WorkflowNodePosition = {
  x: number;
  y: number;
};

export type WorkflowNodeDefinition = {
  id: string;
  position: WorkflowNodePosition;
  type: string;
  typeVersion: string;
  config: unknown;
  errorPolicy: NodeErrorPolicy;
};

export type WorkflowEdgePredicateOperator =
  | 'equals'
  | 'notEquals'
  | 'truthy'
  | 'falsy'
  | 'exists'
  | 'notExists'
  | 'greaterThan'
  | 'greaterThanOrEqual'
  | 'lessThan'
  | 'lessThanOrEqual';

export type WorkflowEdgeCondition =
  | {
      kind: 'predicate';
      path: string;
      operator: WorkflowEdgePredicateOperator;
      value?: unknown;
    }
  | { kind: 'fallback' };

export type WorkflowEdgeDefinition = {
  id: string;
  sourceNodeId: string;
  sourcePort: string;
  targetNodeId: string;
  targetPort: string;
  condition?: WorkflowEdgeCondition;
  maxTraversals?: number;
};

export type WorkflowDefinition = {
  schemaVersion: number;
  input: { example?: unknown };
  defaults: { errorPolicy: NodeErrorPolicy };
  nodes: WorkflowNodeDefinition[];
  edges: WorkflowEdgeDefinition[];
};

/** Return the rerun target and every node reachable through its outgoing edges. */
export function workflowRerunAffectedNodeIds(definition: WorkflowDefinition, targetNodeId: string): string[] {
  const affected = new Set([targetNodeId]);
  const queue = [targetNodeId];
  for (let index = 0; index < queue.length; index += 1) {
    const sourceNodeId = queue[index]!;
    for (const edge of definition.edges) {
      if (edge.sourceNodeId !== sourceNodeId || affected.has(edge.targetNodeId)) continue;
      affected.add(edge.targetNodeId);
      queue.push(edge.targetNodeId);
    }
  }
  return [...affected];
}

export const WORKFLOW_RERUN_SIDE_EFFECT_NODE_TYPES = ['wechat-official-account/publish'] as const;

export function workflowNodeRequiresSideEffectConfirmation(nodeType: string): boolean {
  return (WORKFLOW_RERUN_SIDE_EFFECT_NODE_TYPES as readonly string[]).includes(nodeType);
}

export type WorkflowEditOperation =
  | { type: 'addNode'; node: WorkflowNodeDefinition; index: number }
  | { type: 'removeNode'; nodeId: string }
  | { type: 'updateNode'; nodeId: string; patch: Partial<Omit<WorkflowNodeDefinition, 'id'>> }
  | { type: 'moveNode'; nodeId: string; position: WorkflowNodePosition }
  | { type: 'addEdge'; edge: WorkflowEdgeDefinition }
  | { type: 'removeEdge'; edgeId: string }
  | { type: 'updateSettings'; input?: { example?: unknown }; defaults?: { errorPolicy: NodeErrorPolicy } };

export type WorkflowPlanNode = {
  key: string;
  type: string;
  typeVersion?: string;
  config: unknown;
  errorPolicy?: NodeErrorPolicy;
};

export type WorkflowPlanEdge = {
  source: string;
  target: string;
  sourcePort?: string;
  targetPort?: string;
  condition?: WorkflowEdgeCondition;
  maxTraversals?: number;
};

export type WorkflowPlan = {
  nodes: WorkflowPlanNode[];
  edges: WorkflowPlanEdge[];
  input?: { example?: unknown };
  defaults?: { errorPolicy: NodeErrorPolicy };
};

/**
 * One in-place edit of the current draft. Untouched nodes and edges keep their
 * ids, positions and configuration. `key` names a node added by this patch so
 * later patch entries can connect to it; it is only valid inside one patch.
 */
export type WorkflowPatchOperation =
  | {
      op: 'updateNode';
      nodeId: string;
      /** Replaces the whole node configuration. Mutually exclusive with configPatch. */
      config?: unknown;
      /** Shallow merge of top-level configuration keys; nested objects are replaced as a whole. */
      configPatch?: Record<string, unknown>;
      errorPolicy?: NodeErrorPolicy;
    }
  | {
      op: 'addNode';
      key: string;
      type: string;
      typeVersion?: string;
      config: unknown;
      errorPolicy?: NodeErrorPolicy;
      position?: WorkflowNodePosition;
    }
  | { op: 'removeNode'; nodeId: string }
  | {
      op: 'addEdge';
      /** An existing node id or a key added earlier in this patch. */
      source: string;
      /** An existing node id or a key added earlier in this patch. */
      target: string;
      sourcePort?: string;
      targetPort?: string;
      condition?: WorkflowEdgeCondition;
      maxTraversals?: number;
    }
  | { op: 'removeEdge'; edgeId: string }
  | { op: 'updateSettings'; input?: { example?: unknown }; defaults?: { errorPolicy: NodeErrorPolicy } };

export type WorkflowPatch = WorkflowPatchOperation[];

export type WorkflowDraftView = {
  id: string;
  workflowId: string;
  revisionId: string;
  definition: WorkflowDefinition;
  canUndo: boolean;
  canRedo: boolean;
  updatedAt: string;
};

export type WorkflowRevisionView = {
  id: string;
  workflowId: string;
  parentRevisionId: string | null;
  source: 'manual' | 'assistant' | 'migration';
  sourceInstruction: string | null;
  operations: WorkflowEditOperation[];
  createdAt: string;
};

export type WorkflowDashboardFieldType = 'text' | 'number' | 'boolean' | 'datetime' | 'url';

export type WorkflowDashboardField = {
  key: string;
  label: string;
  type: WorkflowDashboardFieldType;
};

export type WorkflowDashboardElement =
  | { kind: 'text'; text: string }
  | { kind: 'count'; label: string }
  | { kind: 'metric'; label: string; field: string; type: WorkflowDashboardFieldType }
  | { kind: 'list'; titleKey: string; fields: WorkflowDashboardField[] };

export type WorkflowDashboardLayout = {
  header: WorkflowDashboardElement[];
  main: WorkflowDashboardElement[];
  footer: WorkflowDashboardElement[];
};

export type WorkflowDashboardBinding = {
  nodeId: string;
  layout: WorkflowDashboardLayout;
};

export type WorkflowView = {
  id: string;
  workspaceSlug: string;
  latestVersionId: string | null;
  latestVersion: number | null;
  name: string;
  state: 'draft' | 'published';
  stepCount: number;
  dashboard: WorkflowDashboardBinding | null;
  lastRunStatus: RunStatus | null;
  lastRunAt: string | null;
  updatedAt: string;
};

export type WorkflowDetailView = WorkflowView & {
  draft: WorkflowDraftView;
};
export type HomeBoardCategoryView = {
  id: string;
  workspaceSlug: string;
  name: string;
  position: number;
  workflowIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type HomeBoardPreferencesView = {
  categories: HomeBoardCategoryView[];
};

export type CreateHomeBoardCategoryRequest = {
  name: string;
};

export type UpdateHomeBoardCategoryRequest = {
  name: string;
};

export type AssignHomeBoardRequest = {
  workflowId: string;
  categoryId: string | null;
};


export type ApplyWorkflowDraftOperationsRequest = {
  baseRevisionId: string;
  operations?: WorkflowEditOperation[];
  plan?: WorkflowPlan;
  /** In-place edits translated by the server; exactly one of operations, plan or patch is allowed. */
  patch?: WorkflowPatch;
  source?: 'manual' | 'assistant';
  sourceInstruction?: string;
};

export type ReplaceWorkflowDraftAgentModelsRequest = {
  baseRevisionId: string;
  fromModel: string;
  toModel: string;
  nodeIds?: string[];
  source?: 'manual' | 'assistant';
  sourceInstruction?: string;
};

export type CreateWorkflowRequest = {
  name: string;
  definition?: WorkflowDefinition;
};

export type PortableWorkflowSkillReference = {
  name: string;
};

export type PortableWorkflowMcpServerReference = {
  name: string;
};

export type PortableWorkflowNodeDefinition = Omit<WorkflowNodeDefinition, 'config'> & {
  config: Record<string, unknown> & {
    skills?: PortableWorkflowSkillReference[];
    mcpServers?: PortableWorkflowMcpServerReference[];
  };
};

export type PortableWorkflowDocument = {
  format: 'worklite.workflow';
  version: 1;
  workflow: {
    name: string;
    definition: Omit<WorkflowDefinition, 'nodes'> & { nodes: PortableWorkflowNodeDefinition[] };
  };
};

export type ImportWorkflowRequest = PortableWorkflowDocument;

export type WorkflowVersionView = {
  id: string;
  workflowId: string;
  version: number;
  schemaVersion: number;
  definition: WorkflowDefinition;
  sourceRevisionId: string | null;
  publishedAt: string;
  publishedBy: string;
};

export type RunView = {
  id: string;
  workspaceSlug: string;
  workflowId: string;
  workflowName: string;
  version: string;
  status: RunStatus;
  currentStep: string | null;
  startedAt: string;
  durationSeconds: number | null;
  initiator: string;
  input?: unknown;
  result?: unknown;
  hasArtifactNode: boolean;
  resumable: boolean;
  nodeRuns?: WorkflowNodeRunView[];
  artifacts?: ArtifactView[];
  pendingAction?: WorkflowPendingActionView | null;
};

/** One page of Runs, returned by GET /api/runs when `paged=1` or a cursor is given. */
export type RunListPage = {
  items: RunView[];
  nextCursor: string | null;
};

export type CreateRunRequest = {
  input: unknown;
};

export type RerunWorkflowNodeRequest = {
  modelParameters?: ModelParameters;
  modelOverride?: string;
  confirmSideEffects?: boolean;
};

export type WorkflowNodeRerunEvidence = {
  modelParameters?: ModelParameters;
  sourceNodeRunId: string;
  requestedBy: string;
  requestedAt: string;
  modelOverride: string | null;
  supersededNodeRunIds: string[];
  sideEffectsConfirmed: boolean;
};

export type CreateRunResponse = {
  runId: string;
};

export type WorkflowRunView = {
  id: string;
  workspaceId: string;
  workflowVersionId: string;
  status: RunStatus;
  currentNodeId: string | null;
  input: unknown;
  result: unknown;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

export type WorkflowNodeRunStatus = 'queued' | 'running' | 'waiting_for_input' | 'succeeded' | 'failed' | 'cancelled' | 'superseded';

export type WorkflowPendingActionType = 'wechat_login' | 'wechat_publish_confirmation';

export type WorkflowPendingActionStatus = 'pending' | 'completed' | 'expired' | 'cancelled';

export type WorkflowPendingActionView = {
  id: string;
  runId: string;
  nodeRunId: string;
  type: WorkflowPendingActionType;
  status: WorkflowPendingActionStatus;
  title: string;
  description: string;
  qrCode: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type WorkflowNodeRunView = {
  id: string;
  runId: string;
  nodeId: string;
  position: number;
  type: string;
  typeVersion: string;
  status: WorkflowNodeRunStatus;
  input: unknown;
  output: unknown;
  artifactIds: string[];
  error: string | null;
  retryCount: number;
  retryable: boolean;
  rerunnable: boolean;
  rerunEvidence: WorkflowNodeRerunEvidence | null;
  supersededByNodeRunId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  streamedOutput: string | null;
  activity: WorkflowNodeActivityView[];
};

export type WorkflowNodeRerunEventPayload = {
  sourceNodeRunId: string;
  nodeRunId: string;
  nodeId: string;
  modelOverride: string | null;
  requestedBy: string;
  supersededNodeRunIds: string[];
};

export type RunProgressEvent = {
  runId: string;
  sequence: number;
  type: 'run.status' | 'node.rerun' | 'node.started' | 'node.delta' | 'node.waiting' | 'node.completed' | 'node.failed' | 'node.activity' | 'pending_action.updated' | 'artifact.created';
  payload: unknown;
  occurredAt: string;
};

export type WorkflowNodeActivityPhase =
  | 'node.setup'
  | 'node.attempt'
  | 'model.round'
  | 'skill.script'
  | 'mcp.call'
  | 'map.element'
  | 'edge.decision';

export type WorkflowNodeActivityEdgeDecision = {
  edgeId: string;
  targetNodeId: string;
  targetPort: string;
  traversed: boolean;
  condition: string;
  traversals: number;
  maxTraversals: number | null;
};

export type WorkflowNodeActivityDetail =
  | { phase: 'node.setup'; type: string; typeVersion: string; errorPolicy: 'stop' | 'retry'; config: unknown; inputPorts: string[] }
  | { phase: 'node.attempt'; attempt: number; attempts: number; automaticRetry: boolean }
  | { phase: 'model.round'; round: number; model: string; finishReason: string | null; toolCalls: number; contextDropped: number }
  | { phase: 'skill.script'; skillId: string; skillName: string; scriptPath: string; arguments: string[]; commandExecutionId: string; exitCode: number | null; status: 'succeeded' | 'failed'; failureReason?: string }
  | { phase: 'mcp.call'; serverId: string; toolName: string; input: unknown; result: string; status: 'succeeded' | 'failed' }
  | { phase: 'map.element'; index: number; total: number; status: 'succeeded' | 'failed' | 'skipped'; message?: string }
  | { phase: 'edge.decision'; decisions: WorkflowNodeActivityEdgeDecision[]; terminal: boolean };

export type WorkflowNodeActivityEventPayload = {
  nodeId: string;
  nodeRunId: string;
  phase: WorkflowNodeActivityPhase;
  detail: WorkflowNodeActivityDetail;
};

export type WorkflowNodeActivityView = WorkflowNodeActivityEventPayload & {
  sequence: number;
  occurredAt: string;
};

export type SkillRoot = 'agents' | 'platform';

export type SkillConflictView = {
  ignoredRoot: 'platform';
  ignoredPath: string;
  reason: string;
};

export type SkillView = {
  id: string;
  workspaceSlug: string;
  name: string;
  source: 'local';
  root: SkillRoot;
  rootPath: string;
  directory: string;
  version: string;
  validation: 'valid' | 'invalid' | 'pending';
  validationReason?: string;
  conflict?: SkillConflictView;
  description?: string;
  metadata?: Record<string, unknown>;
  files: Array<{
    path: string;
    content: string;
  }>;
  updatedAt: string;
};

export type SkillReferenceCleanup = {
  agentIds: string[];
  chatConfigurationRevisions: number[];
  workflowDrafts: Array<{ workflowId: string; nodeIds: string[] }>;
  agentTeamRoles: Array<{ coderId: string; role: string }>;
};

export type DeleteSkillResult = {
  deleted: string;
  directory: string;
  root: SkillRoot;
  directoryPath: string;
  cleaned: SkillReferenceCleanup;
};

export type McpServerView = {
  id: string;
  workspaceSlug: string;
  name: string;
  endpoint: string;
  connection: 'connected' | 'unreachable' | 'auth_failed' | 'unconfigured';
  connectionError: 'authentication' | 'unreachable' | 'unsupported_protocol' | 'malformed_response' | null;
  transport: 'Streamable HTTP';
  allowedTools: number;
  allowedToolNames: string[];
  version: string;
  updatedAt: string;
};

// Every place a workspace MCP server is referenced, reported when its deletion
// is rejected. Drafts and active executor role configuration are mutable and can be
// cleaned by a force deletion; published WorkflowVersions and captured
// TeamVersions are immutable history and are never rewritten; active Chat turn and
// legacy Agent references always block deletion until cleared by their owner.
export type McpServerReferenceReport = {
  agents: Array<{ agentId: string; agentName: string }>;
  activeChatTurns: boolean;
  workflowDrafts: Array<{ workflowId: string; workflowName: string; nodeIds: string[] }>;
  workflowVersions: Array<{ workflowId: string; workflowName: string; version: number; nodeIds: string[] }>;
  agentTeamRoles: Array<{ coderId: string; teamName: string; role: string; displayName: string | null }>;
  agentTeamVersions: Array<{ coderId: string; versionId: string; version: number; roles: string[] }>;
};

export type DeleteMcpServerResult = {
  deleted: string;
  force: boolean;
  cleaned: { workflowDrafts: number; agentTeamRoles: number };
};

export type ModelProviderProtocol = 'openai/chat' | 'openai/responses' | 'anthropic/messages' | 'codex/responses' | 'typesafe/systemone';

export const ANTIGRAVITY_PROXY_BASE_URL = 'http://127.0.0.1:8317/v1';

export function isLocalAntigravityProxy(input: { protocol?: ModelProviderProtocol; baseURL?: string | null }): boolean {
  return input.protocol === 'openai/chat' && input.baseURL?.trim().replace(/\/+$/, '') === ANTIGRAVITY_PROXY_BASE_URL;
}

export type ModelProviderView = {
  id: string;
  name: string;
  baseURL: string | null;
  protocol: ModelProviderProtocol;
  status: 'connected' | 'unconfigured' | 'invalid';
  apiKey: string;
  maskedKey: string;
  models: string[];
  headerNames: string[];
};

export type SystemOneTestInput = {
  state: {
    message: string;
  };
  questions: {
    connection: {
      type: 'noul';
      instructions: string;
    };
  };
};

export type SystemOneTestOutput = {
  answers: {
    connection: {
      type: 'noul';
      noul: number;
    };
  };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
};

export type SystemOneWorkflowOutput = {
  answers: Record<string, unknown>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
};

export type SystemOneWorkflowRequest = {
  model: string;
  state: unknown;
  questions: Record<string, unknown>;
};

export type ModelProviderTestResult =
  | {
    protocol: 'typesafe/systemone';
    model: string;
    input: SystemOneTestInput;
    output: SystemOneTestOutput;
    traceId: string;
  }
  | {
    protocol: Exclude<ModelProviderProtocol, 'typesafe/systemone'>;
    model: string;
    prompt: string;
    response: string;
    traceId: string;
  };

export type TestModelProviderRequest = {
  modelParameters?: ModelParameters;
  model: string;
};

/**
 * The coarse label that predates surfaces. It is kept so readers and filters built on
 * it keep working; `surface` on the same record carries the detail it cannot express.
 */
export type GatewayRequestLogSource = 'chat' | 'agent' | 'workflow' | 'coder' | 'provider_test' | 'external' | 'proxy';

export type GatewayRequestLogStatusClass = 'success' | 'client_error' | 'server_error';

export type GatewayRequestLogListItem = {
  id: string;
  occurredAt: string;
  provider: string;
  model: string;
  endpoint: string;
  status: number;
  durationMs: number;
  streaming: boolean;
  source: GatewayRequestLogSource | null;
  surface: GatewaySurface;
  conversationId: string | null;
  agentRunId?: string | null;
  agentExecutionId?: string | null;
  projectTaskId: string | null;
  executor: string | null;
  workflowId: string | null;
  workflowRunId: string | null;
  nodeRunId: string | null;
  coderId: string | null;
  teamRunId: string | null;
  teamRole: string | null;
  teamTaskAttemptId: string | null;
  teamOperationKey: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  totalTokens: number | null;
};

export type GatewayRequestLogResponseCapture =
  | { kind: 'json'; body: unknown }
  | { kind: 'text'; body: string }
  | { kind: 'stream'; events: unknown[] }
  | { kind: 'unavailable'; reason: string };

export type GatewayRequestLogDetail = GatewayRequestLogListItem & {
  request: unknown;
  response: GatewayRequestLogResponseCapture;
};

/**
 * Per-request start times and token totals of selected Runs or nodes inside the request-log
 * retention window, without bodies. Read by the Run node tree to spread a node's tokens over
 * its steps.
 */
export type GatewayRequestLogTimeline = {
  items: Array<{ nodeRunId: string | null; teamRunId: string | null; startedAt: string; occurredAt: string; totalTokens: number | null }>;
  truncated: boolean;
  retentionHours: number;
  from: string;
  to: string;
  retainedFrom: string;
};

export type GatewayRequestLogQuery = GatewayTimeRange & GatewayAttributionFilters & {
  provider?: string;
  model?: string;
  statusClass?: GatewayRequestLogStatusClass;
  limit?: number;
  cursor?: string;
};

export type GatewayRequestLogList = {
  items: GatewayRequestLogListItem[];
  nextCursor: string | null;
  retentionHours: number;
  /**
   * The range actually served. It is the requested range intersected with the
   * retention window, so a client can tell that an earlier part of what it asked
   * for has already expired rather than being quiet.
   */
  from: string;
  to: string;
  retainedFrom: string;
};

/** Local API request timing, recorded by the WorkLite API for every request it serves. */
export type ApiRequestLogStatusClass = 'success' | 'client_error' | 'server_error';

export type ApiRequestLogQuery = GatewayTimeRange & {
  method?: string;
  route?: string;
  minDurationMs?: number;
  statusClass?: ApiRequestLogStatusClass;
  limit?: number;
  cursor?: string;
};

export type ApiRequestLogItem = {
  id: string;
  method: string;
  /** Route template such as /api/runs/:runId; the concrete path is kept in `path`. */
  route: string;
  path: string;
  status: number;
  durationMs: number;
  responseBytes: number | null;
  /** Event streams stay open for minutes, so they are listed but never ranked. */
  streaming: boolean;
  occurredAt: string;
};

export type ApiRequestLogList = {
  items: ApiRequestLogItem[];
  nextCursor: string | null;
  retentionDays: number;
};

export type ApiRequestRouteStat = {
  method: string;
  route: string;
  count: number;
  avgMs: number;
  p95Ms: number;
  maxMs: number;
  errorCount: number;
  avgBytes: number | null;
};

export type ApiRequestLogStats = {
  /** Non-streaming routes ordered by p95 duration, slowest first. */
  routes: ApiRequestRouteStat[];
  retentionDays: number;
};

export type LocalImageArtifactView = {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
  contentUrl: string;
  markdown: string;
};

export type ArtifactFormat = 'json' | 'text' | 'markdown' | 'image' | 'unsupported';

export type ArtifactPlacement = 'inline' | 'asset';

export type ArtifactView = {
  id: string;
  workspaceSlug: string;
  name: string;
  format: ArtifactFormat;
  placement: ArtifactPlacement | null;
  workflowId: string | null;
  workflowName: string;
  runId: string;
  size: string;
  mimeType?: string | null;
  width?: number | null;
  height?: number | null;
  sizeBytes?: number | null;
  contentUrl?: string | null;
  createdAt: string;
  supersededAt: string | null;
  supersededByNodeRunId: string | null;
  content: string;
};

/** A list row keeps only what the reading page needs; the full content stays in the detail call. */
export type ArtifactListItemView = {
  id: string;
  workspaceSlug: string;
  name: string;
  format: ArtifactFormat;
  placement: ArtifactPlacement | null;
  workflowId: string | null;
  workflowName: string;
  runId: string;
  size: string;
  mimeType?: string | null;
  width?: number | null;
  height?: number | null;
  sizeBytes?: number | null;
  contentUrl?: string | null;
  createdAt: string;
  supersededAt: string | null;
  supersededByNodeRunId: string | null;
  contentLength: number;
  summary: string;
};

export type ArtifactListPageView = {
  items: ArtifactListItemView[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
};

export type ArtifactListQuery = {
  search?: string;
  workflowId?: string;
  page?: number;
  pageSize?: number;
};

/**
 * A `worklite-image:<key>` reference and the URL resolved from the run, when one
 * exists. `url` stays null when only the WeChat draft holds the uploaded image.
 */
export type ArtifactInlineImageView = {
  key: string;
  alt: string;
  url: string | null;
};

export type ArtifactDetailView = ArtifactView & {
  contentLength: number;
  inlineImages: ArtifactInlineImageView[];
};

export type AuditEventView = {
  id: string;
  actor: string;
  action: string;
  resource: string;
  timestamp: string;
  metadata: string;
};

export type UsageRow = {
  model: string;
  tokens: number;
  runs: number;
  cost: number;
};

export type CreateModelProviderRequest = {
  name: string;
  protocol: ModelProviderView['protocol'];
  apiKey?: string;
  baseURL?: string;
  models?: string[];
  headers?: Record<string, string>;
};

export type UpdateModelProviderRequest = {
  name?: string;
  protocol?: ModelProviderView['protocol'];
  apiKey?: string;
  baseURL?: string;
  models?: string[];
  headers?: Record<string, string>;
};

export type DiscoverModelProviderRequest = {
  protocol: CreateModelProviderRequest['protocol'];
  apiKey?: string;
  baseURL?: string;
  headers?: Record<string, string>;
};

export type DiscoverModelProviderResult = {
  models: string[];
};

export type UpdateModelProviderModelsRequest = {
  addModels: string[];
};

export type UpdateModelProviderModelsResult = {
  providerId: string;
  models: string[];
};

export type CreateMcpServerRequest = {
  name: string;
  endpoint: string;
  authToken?: string;
  allowedTools?: string[];
};

export type UpdateMcpServerRequest = Partial<CreateMcpServerRequest>;

export type McpServerTestResult = {
  connection: 'connected' | 'unreachable' | 'auth_failed';
  tools: Array<{ name: string; description?: string }>;
  error?: 'authentication' | 'unreachable' | 'unsupported_protocol' | 'malformed_response';
};

export type CreateSkillRequest = {
  name: string;
  files: Array<{
    path: string;
    content: string;
  }>;
};

export type ImportSkillRequest = {
  name: string;
  files: Array<{
    path: string;
    content: string;
  }>;
};

export type ExecuteSkillScriptRequest = {
  scriptPath: string;
  arguments: string[];
};

export type WorkflowScheduleView = {
  id: string;
  workflowId: string;
  workflowName: string;
  workflowVersionId: string;
  workflowVersion: number;
  intervalSeconds: number;
  enabled: boolean;
  running: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastRunId: string | null;
  lastStatus: RunStatus | null;
  createdAt: string;
  updatedAt: string;
};

export type AgentTeamRole =
  | 'planner'
  | 'test_designer'
  | 'developer'
  | 'test_author'
  | 'test_runner'
  | 'reviewer';

export type AgentTeamRoleId = string;

export type AgentTeamRoleConfiguration = {
  role: AgentTeamRoleId;
  displayName?: string;
  // One declared model id, or an ordered list of fallback candidates; an empty string keeps the
  // "use the role/executor default" meaning.
  publicModelId: string | string[];
  instructions: string;
  entryPoints: string[];
  skillIds: string[];
  mcpServerIds: string[];
  toolNames: string[];
  executor?: ProjectExecutor | null;
};

export type AgentTeamRunProgress = {
  phase: 'routing' | 'working' | 'waiting' | 'terminal';
  nextStep: 'route_tasks' | 'await_task_results' | 'answer_question' | 'finish';
  totalTasks: number;
  completedTasks: number;
  activeTaskKeys: string[];
  waitingReason: 'user_input' | null;
};

export type AgentTeamView = {
  id: string;
  name: string;
  // Optimistic-lock token for PATCH /executors/:coderId (the executor's updatedAt in milliseconds).
  revision: number;
  description: string;
  processId: string;
  processVersion: string;
  roles: AgentTeamRoleConfiguration[];
  workingPractice: string;
  projectGitPolicy: string;
  // Maximum number of simultaneously active Runs; dispatches beyond it queue FIFO.
  maxConcurrentRuns: number;
  createdAt: string;
  updatedAt: string;
};

export type AgentTeamVersionMetadata = {
  id: string;
  version: number;
  coderName: string;
  createdAt: string;
  projectExecutorLaunches: Record<string, ProjectExecutorLaunchView>;
  orchestrationVersion: 12;
};

export type AgentTeamTaskAttemptStatus =
  | 'running'
  | 'stop_requested'
  | 'waiting_for_input'
  | 'waiting_for_recovery'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'cancelled';

export type AgentTeamTaskAttemptView = {
  id: string;
  taskKey: string;
  attemptIndex: number;
  role: AgentTeamRoleId;
  continuedFromAttemptId?: string | null;
  status: AgentTeamTaskAttemptStatus;
  inputFingerprint: string;
  result: AgentTeamTaskResult | null;
  error: string | null;
  assignmentTitle: string | null;
  progressText: string;
  checklist?: AgentPlanStep[];
  // Derived from the captured executor version: the role's display name (null for built-in roles
  // without one) and the public model id the attempt runs on (the role's model, else the executor
  // default for WorkLite Agent roles, else the captured executor launch model).
  roleName: string | null;
  model: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

// The in-flight attempt a compact Run card leads with: the most recently started attempt that is
// running or waiting, plus how many attempts are in flight.
export type AgentTeamRunCurrentView = {
  taskAttemptId: string;
  taskKey: string;
  role: AgentTeamRoleId;
  roleName: string | null;
  model: string | null;
  status: AgentTeamTaskAttemptStatus;
  assignmentTitle: string | null;
  progressText: string;
  startedAt: string | null;
  activeCount: number;
  activeRoleCount: number;
};

export type AgentTeamDocumentView = {
  id: string;
  runId: string;
  taskAttemptId: string;
  key: string;
  revision: number;
  title: string;
  content: string;
  upstreamDocumentKeys: string[];
  deliveryStatus: 'pending' | 'delivered' | 'failed';
  deliveryError: string | null;
  fileName: string;
  createdAt: string;
};

export type AgentTeamPendingInputView = {
  id: string;
  runId: string;
  taskAttemptId: string;
  kind: 'question' | 'operation_recovery';
  question: string;
  operationKey: string | null;
  scopeRevision: number;
  status: 'pending' | 'answered' | 'cancelled';
  createdAt: string;
  answeredAt: string | null;
};

export type AgentTeamOperationStatus = 'reserved' | 'completed' | 'uncertain' | 'failed';

export type AgentTeamOperationRecoveryDecision =
  | { type: 'adopt_command' }
  | { type: 'mark_failed' }
  | { type: 'replay'; replayOperationKey: string };

export type AgentTeamOperationView = {
  key: string;
  runId: string;
  taskAttemptId: string;
  taskKey: string;
  operationKey: string;
  toolName: string;
  inputFingerprint: string;
  status: AgentTeamOperationStatus;
  commandId: string | null;
  failureReason: string | null;
  recoveryDecision: AgentTeamOperationRecoveryDecision | null;
  createdAt: string;
  updatedAt: string;
};

export type AgentTeamRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_for_input'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type AgentTeamCriterionAssessment = {
  criterion: string;
  assessment: 'met' | 'unmet' | 'not_verified';
  evidence: string[];
};

export type AgentTeamTaskResultDocument = {
  key: string;
  title: string;
  content: string;
  producingTaskKey: string;
  upstreamDocumentKeys: string[];
};

export type AgentTeamTaskResult =
  | {
      status: 'completed';
      documents: AgentTeamTaskResultDocument[];
      unresolvedIssues: string[];
      commandIds: string[];
      changedFiles: string[];
      completedWork: boolean;
      criterionAssessments: AgentTeamCriterionAssessment[];
      message?: string;
      routerPlan?:
        | { action: 'dispatch'; assignments: Array<{ id: string; role: AgentTeamRoleId; goal: string; dependencyIds?: string[]; repositoryIds?: string[] }> }
        | { action: 'finish' };
    }
  | {
      status: 'waiting_for_input';
      pendingInput: {
        id: string;
        question: string;
        scopeRevision: number;
      };
    };

export type AgentTeamRunOutcome = {
  summary: string;
  unresolvedIssues: string[];
  criterionAssessments: AgentTeamCriterionAssessment[];
};

/** Run counts per Coder and status for queued and active Runs (GET /api/coder-runs/status-counts). */
export const CODER_ACTIVE_RUN_STATUSES = ['running', 'waiting_for_input'] as const satisfies readonly AgentTeamRunStatus[];

export type AgentTeamRunStatusCount = {
  coderId: string;
  status: AgentTeamRunStatus;
  count: number;
};

export type AgentTeamRunSummary = {
  id: string;
  intent: string;
  projectDirectory: string;
  orchestrationVersion: 12;
  status: AgentTeamRunStatus;
  createdAt: string;
  finishedAt: string | null;
};

/**
 * Where a token figure comes from. `exact` is summed from Gateway statistics for exactly
 * this Run or node; `estimated` is a share of a node's request logs assigned by request
 * start time; `unavailable` carries null tokens (never 0) and the reason code.
 */
export type TokenAttributionSource = 'exact' | 'estimated' | 'unavailable';

export type TokenAttributionReason =
  // The Run's Gateway traffic was recorded before node attribution existed.
  | 'no_node_attribution'
  // No Gateway traffic was recorded for this Run or node (for example a Codex role on
  // local configuration, or work that called no model).
  | 'no_gateway_traffic'
  // Requests were recorded but the provider reported no token usage.
  | 'usage_not_reported'
  // Step shares come from request logs, which expire after the retention window.
  | 'request_logs_expired'
  // The node had more requests than one timeline read returns.
  | 'request_logs_truncated'
  // Gateway statistics could not be read.
  | 'gateway_unavailable';

export type TokenAttribution = {
  tokens: number | null;
  source: TokenAttributionSource;
  reason?: TokenAttributionReason;
};

export type AgentTeamRunCurrentNode = {
  nodeRunId: string;
  name: string;
  role: AgentTeamRoleId;
  roleName: string | null;
  /** Latest activity summary of the node, or null when it has reported none yet. */
  action: string | null;
};

export type AgentTeamRunOverview = {
  totalTokens: TokenAttribution;
  /** (finishedAt ?? now) - createdAt. */
  durationMs: number | null;
  /** Present only while the Run is in progress and has an in-flight node. */
  currentNode?: AgentTeamRunCurrentNode;
};

export type AgentTeamRunListItem = AgentTeamRunSummary & {
  coderId: string;
  // Coder name captured when the Run was dispatched.
  coderName: string;
  overview: AgentTeamRunOverview;
};

export type AgentTeamRunNodeStepKind = 'step' | 'activity' | 'tool_call';

export type AgentTeamRunNodeStep = {
  id: string;
  kind: AgentTeamRunNodeStepKind;
  label: string;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  tokens: TokenAttribution;
};

/** One node of a Run: one role task attempt. Retries are separate nodes. */
export type AgentTeamRunNode = {
  nodeRunId: string;
  taskKey: string;
  attemptIndex: number;
  name: string;
  role: AgentTeamRoleId;
  roleName: string | null;
  status: AgentTeamTaskAttemptStatus;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  tokens: TokenAttribution;
  latestActivity: string | null;
  /** The newest steps, oldest first; older ones beyond the per-node limit are counted in stepsOmitted. */
  steps: AgentTeamRunNodeStep[];
  stepsOmitted: number;
};

export type AgentTeamRunNodeTree = {
  runs: Array<{
    runId: string;
    nodes: AgentTeamRunNode[];
    /** Sum of all Gateway traffic of the Run, including traffic not attributed to any node. */
    totalTokens: TokenAttribution;
  }>;
  /** Request-log retention that bounds step-level estimates. */
  requestLogRetentionHours: number;
};

export type AgentTeamRunListQuery = {
  coderIds?: string[];
  cursor?: string;
  limit?: number;
};

export type AgentTeamRunListPage = {
  items: AgentTeamRunListItem[];
  nextCursor: string | null;
  total: number;
};

export type AgentTeamGroupRepository = {
  id: string;
  teamRepositoryId: string;
  name: string;
  directory: string;
  createdAt: string;
};

export type AgentTeamRepositoryView = {
  id: string;
  name: string;
  directory: string;
};

export type AgentTeamGroupMessage = {
  id: string;
  sequence: number;
  sender: 'user' | 'role' | 'system';
  senderRole: AgentTeamRoleId | null;
  recipientRole: AgentTeamRoleId | null;
  kind: 'text' | 'question' | 'assignment' | 'result' | 'control' | 'status' | 'file';
  body: string;
  runId: string | null;
  taskAttemptId: string | null;
  repositoryIds: string[];
  fileReferences: Array<{ documentId: string; revision: number; title: string }>;
  deliveryStatus: 'pending' | 'delivered' | 'failed';
  createdAt: string;
};

export type AgentTeamGroupSummary = {
  id: string;
  title: string;
  status: AgentTeamRunStatus | 'empty';
  runCount: number;
  repositories: AgentTeamGroupRepository[];
  lastMessage: AgentTeamGroupMessage | null;
  createdAt: string;
  updatedAt: string;
};

export type AgentTeamGroupView = AgentTeamGroupSummary & {
  coderId: string;
  workingPractice: string;
  messages: AgentTeamGroupMessage[];
  runs: Array<{
    id: string;
    targetRole: AgentTeamRoleId | null;
    currentRole: AgentTeamRoleId | null;
    status: AgentTeamRunStatus;
    intent: string;
    repositoryIds: string[];
    createdAt: string;
    finishedAt: string | null;
    pendingInputs: Array<{ id: string; question: string; scopeRevision: number }>;
    tasks: Array<{ taskAttemptId: string; role: AgentTeamRoleId; status: AgentTeamTaskAttemptStatus }>;
  }>;
};

export type AgentTeamGroupControlRequest = {
  operation: 'reexecute';
  runIds: string[];
} | {
  operation: 'stop_task' | 'continue_task';
  runId: string;
  taskAttemptId: string;
};

export type AgentTeamMemoryView = {
  id: string;
  repositoryId: string | null;
  repositoryName: string | null;
  repositoryDirectory: string | null;
  content: string;
  sourceMessageId: string | null;
  sourceRunId: string | null;
  sourceRole: AgentTeamRoleId | null;
  sourceTaskAttemptId: string | null;
  createdBy: 'chat' | 'role';
  upsertKey: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateAgentTeamMemoryRequest = {
  repositoryId?: string | null;
  content: string;
  sourceMessageId?: string | null;
};

export type UpdateAgentTeamMemoryRequest = Partial<CreateAgentTeamMemoryRequest>;

export type AgentTeamGroupEvent = {
  groupId: string;
  sequence: number;
  type: 'message' | 'repository.updated' | 'run.updated' | 'memory.updated';
  payload: Record<string, unknown>;
  createdAt: string;
};

export type AgentTeamRunView = {
  id: string;
  coderId: string;
  // Coder name captured when the Run was dispatched; falls back to the current name.
  coderName: string;
  groupId: string | null;
  targetRole: AgentTeamRoleId | null;
  repositoryIds: string[];
  teamVersion: AgentTeamVersionMetadata;
  status: AgentTeamRunStatus;
  intent: string;
  projectDirectory: string;
  scopeRevision: number;
  desiredControlState: 'none' | 'cancel_requested';
  tasks: AgentTeamTaskAttemptView[];
  documents: AgentTeamDocumentView[];
  pendingInputs: AgentTeamPendingInputView[];
  operations: AgentTeamOperationView[];
  activities: AgentTeamRunEvent[];
  progress: AgentTeamRunProgress;
  current: AgentTeamRunCurrentView | null;
  outcome: AgentTeamRunOutcome | null;
  // Run-level worktree evidence recorded by the Worktree Manager stage; null
  // for Runs on orchestration versions without it or before setup completes.
  worktreeBasePath: string | null;
  runBranch: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

export type AgentTeamRunEventType =
  | 'run.status'
  | 'task.started'
  | 'task.activity'
  | 'task.delta'
  | 'task.waiting'
  | 'task.completed'
  | 'task.failed'
  | 'task.stop_requested'
  | 'task.stopped'
  | 'document.committed'
  | 'document.delivered'
  | 'document.delivery_failed'
  | 'operation.updated'
  | 'input.requested'
  | 'input.answered'
  | 'run.outcome'
  | 'run.progress';

export type AgentTeamRunEvent = {
  runId: string;
  sequence: number;
  type: AgentTeamRunEventType;
  payload: unknown;
  createdAt: string;
};

export type AgentTeamDocumentDownloadView = {
  fileName: string;
  content: string;
};

export type UpdateAgentTeamRequest = {
  // Display name: 1-64 characters after trimming, no control characters, unique among
  // non-deleted executors ignoring case. A rename affects only Runs dispatched afterwards.
  name?: string;
  description?: string;
  // Optional precondition: the revision from the executor view. A stale value is rejected with 409.
  expectedRevision?: number;
  roles?: AgentTeamRoleConfiguration[];
  maxConcurrentRuns?: number;
  workingPractice?: string;
  projectGitPolicy?: string;
};

export type CreateAgentTeamRequest = {
  name: string;
  description?: string;
  templateCoderId?: string;
};

export type AnswerAgentTeamRunRequest = {
  pendingInputId: string;
  scopeRevision: number;
  answer: string;
  directories?: string[];
};

export type RecoverAgentTeamOperationRequest = {
  operationKey: string;
  decision: 'adopt_command' | 'mark_failed' | 'replay';
};

export type AgentTeamRunActionResponse = {
  run: AgentTeamRunView;
};

/** Keep the selected Agent's routing id in model context while showing the user's name mention. */
export function agentTaskDisplayText(content: string): string {
  return content.replace(/^请调用 Agent ([^\n]+)（id: agt_[A-Za-z0-9_-]+）完成任务：\n/, '@$1\n');
}

/** Live workspace coder ownership; historical launch messages remain in the original Chat. */
export interface ChatCoder {
  id: string;
  kind: 'execution' | 'project_task';
  agentId: string | null;
  name: string;
  task: string;
  status: AgentExecutionStatus | 'waiting_for_recovery' | 'succeeded';
  stage?: string;
  progress?: string;
  error?: string | null;
  /** Captured engine launch model or actual native round model; absent when unknown. */
  model?: string;
  totalTokens?: number;
  currentActivity?: { phase: 'model' | 'tool'; toolName?: string };
  conversationId: string | null;
  conversationTitle: string;
  /** Creation time of the execution or project task. Older servers may omit it. */
  createdAt?: string;
  updatedAt: string;
}
export interface TransferChatCoderRequest {
  kind: ChatCoder['kind'];
  conversationId: string;
  expectedConversationId: string | null;
}
