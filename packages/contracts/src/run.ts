import type { RunStatus } from './common.ts';
import type { ArtifactView } from './artifact.ts';
import type { ModelParameters } from './model-parameters.ts';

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
