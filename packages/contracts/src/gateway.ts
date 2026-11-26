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
