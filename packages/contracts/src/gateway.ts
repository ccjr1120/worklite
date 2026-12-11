export type GatewayStatus = 'starting' | 'running' | 'failed';

export type GatewayView = {
  port: number;
  host: string;
  status: GatewayStatus;
  error: string | null;
  updatedAt: string;
};

export type GatewayApiKey = { id: string; name: string };
export type GeneratedGatewayApiKey = GatewayApiKey & { key: string };

export const LOCAL_CLAUDE_MODEL_ROLES = ['default', 'haiku', 'sonnet', 'opus', 'fable', 'subagent'] as const;
export type LocalClaudeModelRole = typeof LOCAL_CLAUDE_MODEL_ROLES[number];
export type LocalClaudeProxyModels = Record<LocalClaudeModelRole, string | null>;

export type LocalClaudeProxyView = {
  enabled: boolean;
  models: LocalClaudeProxyModels | null;
};

export type LocalClaudeProxyRequest = { models: LocalClaudeProxyModels | null };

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
  'coder',
  'miniprogram',
  'ops',
  'books',
  'router',
  'provider_test',
  'external',
  'unattributed',
] as const;

export type GatewaySurface = (typeof GATEWAY_SURFACES)[number];

export const GATEWAY_STATS_GROUP_BYS = ['surface', 'conversation', 'executor'] as const;

export type GatewayStatsGroupBy = (typeof GATEWAY_STATS_GROUP_BYS)[number];

/** Filters that select one surface's traffic; they apply to statistics and details alike. */
export type GatewayAttributionFilters = {
  surface?: GatewaySurface;
  conversationId?: string;
  /** Engine of a background Agent task: claude or codex. */
  executor?: string;
};

export type GatewayAttributionGroup = {
  /** Stable identity of this group within the active groupBy. */
  key: string;
  /** Last recorded request in this group within the selected time range. */
  lastRequestAt: string;
  surface: GatewaySurface | null;
  conversationId: string | null;
  executor: string | null;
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

export type GatewayStatsBreakdown = {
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

export type GatewayStats = {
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
  breakdown: GatewayStatsBreakdown[];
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

export type GatewayStatsQuery = GatewayTimeRange & GatewayAttributionFilters & {
  groupBy?: GatewayStatsGroupBy;
};

export type GatewayModel = {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
};

export type GatewayModelList = {
  object: 'list';
  data: GatewayModel[];
};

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
  surface: GatewaySurface;
  conversationId: string | null;
  executor: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  totalTokens: number | null;
};

export type GatewayRequestLogResponseCapture =
  | { kind: 'json'; body: unknown }
  | { kind: 'text'; body: string }
  | { kind: 'stream'; body: string }
  | { kind: 'unavailable'; reason: string };

export type GatewayRequestLogDetail = GatewayRequestLogListItem & {
  request: unknown;
  response: GatewayRequestLogResponseCapture;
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
  /** The query bounds and the oldest timestamp covered by the detail retention window. */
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

export const SUBSCRIPTION_PROVIDERS = ['codex', 'antigravity'] as const;
export type SubscriptionProvider = typeof SUBSCRIPTION_PROVIDERS[number];
export type SubscriptionAction = 'enable' | 'disable' | 'remove';

export type SubscriptionAccount = {
  id: string;
  provider: SubscriptionProvider;
  label: string;
  enabled: boolean;
  quota: Array<{ name: string; remaining: number; resetsAt?: string }>;
  resetCredits?: { availableCount: number; nextExpiresAt?: string };
};

export type SubscriptionSignIn = {
  id: string;
  state: 'waiting' | 'done' | 'failed' | 'canceled';
  url?: string;
  paste?: 'code' | 'callback';
  error?: string;
};
