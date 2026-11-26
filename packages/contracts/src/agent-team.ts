import type { AgentPlanStep, ProjectExecutor, ProjectExecutorLaunchView } from './agent.ts';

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
