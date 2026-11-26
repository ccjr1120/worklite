import type { ChatAgentMessage, ChatProgressReport } from './chat-message.ts';
import type { ModelParameters } from './model-parameters.ts';
import type { WorkliteScriptResult } from './common.ts';
import type { GatewayAttributionGroup, PortkeyGatewayStats } from './gateway.ts';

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
