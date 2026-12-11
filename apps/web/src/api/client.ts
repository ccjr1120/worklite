import type { AgentRun, AgentRunDetail, ApiRequestLogList, ApiRequestLogQuery, ApiRequestLogStats, ArchitectureConfiguration, CancelConversationRequest, InterruptConversationRequest, QueuedConversationMessage, ChatChannelConfigurationView, ConversationDetail, ConversationSummary, CreateModelProviderRequest, DiscoverModelProviderRequest, DiscoverModelProviderResult, GatewayApiKey, GatewayAttributionFilters, GatewayRequestLogDetail, GatewayRequestLogList, GatewayRequestLogQuery, GatewayStats, GatewayStatsQuery, GatewayView, GeneratedGatewayApiKey, GroupAgentId, LocalClaudeProxyRequest, LocalClaudeProxyView, ModelProviderTestResult, ModelProviderView, SendConversationMessageRequest, SubscriptionAccount, SubscriptionAction, SubscriptionProvider, SubscriptionSignIn, SystemOneTestInput, TestModelProviderRequest, UpdateChatChannelRequest, UpdateModelProviderRequest, UpdateWorkspaceSettingsRequest, WechatLoginView, WorkLiteGuideSection, WorkspaceSettingsView } from '@worklite/contracts';

export class ApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly requestLogId?: string, public readonly testInput?: SystemOneTestInput, public readonly code?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: {
      ...(init?.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });
  if (!response.ok) {
    if (response.status === 401 && response.headers.get('x-worklite-auth') === 'required') {
      window.location.reload();
    }
    let message = `Request failed: ${response.status}`;
    let requestLogId: string | undefined;
    let testInput: SystemOneTestInput | undefined;
    let code: string | undefined;
    try {
      const body = (await response.json()) as { message?: string | string[]; requestLogId?: string; testInput?: SystemOneTestInput; code?: string };
      if (body.message) message = Array.isArray(body.message) ? body.message.join(', ') : body.message;
      requestLogId = body.requestLogId;
      testInput = body.testInput;
      code = typeof body.code === 'string' ? body.code : undefined;
    } catch {
      // Keep the status-based error when the server does not return JSON.
    }
    throw new ApiError(response.status, message, requestLogId, testInput, code);
  }
  if (response.status === 204 || response.headers.get('content-length') === '0') return undefined as T;
  const text = await response.text();
  if (!text.trim()) return undefined as T;
  return JSON.parse(text) as T;
}

// Attribution filters are spelled the same way on statistics and on request details,
// so a view can move one question between the two without rewriting it.
function appendGatewayAttribution(search: URLSearchParams, filters: GatewayAttributionFilters): void {
  const entries: Array<[string, string | undefined]> = [
    ['surface', filters.surface],
    ['conversationId', filters.conversationId],
    ['executor', filters.executor],
  ];
  for (const [name, value] of entries) {
    const trimmed = value?.trim();
    if (trimmed) search.set(name, trimmed);
  }
}

function apiRequestLogSearch(query: ApiRequestLogQuery): string {
  const search = new URLSearchParams();
  if (query.from?.trim()) search.set('from', query.from.trim());
  if (query.to?.trim()) search.set('to', query.to.trim());
  if (query.method?.trim()) search.set('method', query.method.trim());
  if (query.route?.trim()) search.set('route', query.route.trim());
  if (query.minDurationMs !== undefined) search.set('minDurationMs', String(query.minDurationMs));
  if (query.statusClass) search.set('statusClass', query.statusClass);
  if (query.limit) search.set('limit', String(query.limit));
  if (query.cursor?.trim()) search.set('cursor', query.cursor.trim());
  return search.size > 0 ? `?${search.toString()}` : '';
}

function apiGet<T>(path: string): Promise<T> {
  return apiRequest<T>(path);
}

function apiPost<T>(path: string, body?: unknown): Promise<T> {
  return apiRequest<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
}

function apiPatch<T>(path: string, body: unknown): Promise<T> {
  return apiRequest<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
}

function apiDelete<T = void>(path: string): Promise<T> {
  return apiRequest<T>(path, { method: 'DELETE' });
}

const conversationUrl = (id: string) => `/api/conversations/${encodeURIComponent(id)}`;

export const api = {
  architecture: (signal: AbortSignal) => apiRequest<ArchitectureConfiguration>('/api/architecture', { signal, cache: 'no-store' }),
  guide: (signal: AbortSignal) => apiRequest<WorkLiteGuideSection[]>('/api/guide', { signal, cache: 'no-store' }),
  transcribe: (audio: Blob, signal: AbortSignal, target?: { conversationId: string; clientMessageId: string }) => {
    const form = new FormData();
    form.append('audio', audio, 'recording');
    const query = target ? `?${new URLSearchParams(target)}` : '';
    return apiRequest<{ text: string; audioId?: string }>(`/api/asr/transcribe${query}`, { method: 'POST', body: form, signal });
  },
  conversations: () => apiGet<ConversationSummary[]>('/api/conversations?channel=web'),
  createConversation: () => apiPost<ConversationSummary>('/api/conversations', { channel: 'web' }),
  conversation: (id: string, signal: AbortSignal) => apiRequest<ConversationDetail>(conversationUrl(id), { signal }),
  sendMessage: (id: string, message: SendConversationMessageRequest) => apiPost<void>(`${conversationUrl(id)}/messages`, message),
  cancelTurn: (id: string, agent: GroupAgentId, runId: string) => apiPost<void>(`${conversationUrl(id)}/cancel`, { agent, runId } satisfies CancelConversationRequest),
  withdrawQueued: (id: string, agent: GroupAgentId, queuedMessageId: string) => apiPost<{ withdrawn?: QueuedConversationMessage }>(`${conversationUrl(id)}/interrupt`, { agent, queuedMessageId } satisfies InterruptConversationRequest),
  conversationRuns: (id: string, signal?: AbortSignal) => apiRequest<AgentRun[]>(`${conversationUrl(id)}/runs`, { signal }),
  conversationRun: (id: string, runId: string, signal?: AbortSignal) => apiRequest<AgentRunDetail>(`${conversationUrl(id)}/runs/${encodeURIComponent(runId)}`, { signal }),
  conversationEvents: (id: string, after: number) => `${conversationUrl(id)}/events?after=${after}`,
  conversationFile: (id: string, messageId: string, index: number) => `${conversationUrl(id)}/messages/${encodeURIComponent(messageId)}/files/${index}`,
  chatChannelConfiguration: (channelId: string) => apiGet<ChatChannelConfigurationView>(`/api/chat/channels/${encodeURIComponent(channelId)}`),
  updateChatChannel: (channelId: string, input: UpdateChatChannelRequest) => apiPatch<ChatChannelConfigurationView>(`/api/chat/channels/${encodeURIComponent(channelId)}`, input),
  startWechatLogin: () => apiPost<WechatLoginView>('/api/chat/channels/wechat/login'),
  cancelWechatLogin: () => apiDelete<ChatChannelConfigurationView>('/api/chat/channels/wechat/login'),
  disconnectWechat: () => apiPost<ChatChannelConfigurationView>('/api/chat/channels/wechat/disconnect'),
  settings: () => apiGet<WorkspaceSettingsView>('/api/settings'),
  updateSettings: (input: UpdateWorkspaceSettingsRequest) => apiPatch<WorkspaceSettingsView>('/api/settings', input),
  gateway: () => apiGet<GatewayView>('/api/gateway'),
  gatewayKeys: () => apiGet<GatewayApiKey[]>('/api/gateway/api-keys'),
  generateGatewayKey: (name: string) => apiPost<GeneratedGatewayApiKey>('/api/gateway/api-keys', { name }),
  revokeGatewayKey: (id: string) => apiDelete(`/api/gateway/api-keys/${encodeURIComponent(id)}`),
  localClaudeProxy: () => apiGet<LocalClaudeProxyView>('/api/gateway/local-claude-proxy'),
  updateLocalClaudeProxy: (input: LocalClaudeProxyRequest) => apiPatch<LocalClaudeProxyView>('/api/gateway/local-claude-proxy', input),
  gatewayStats: (query: GatewayStatsQuery = {}) => {
    const search = new URLSearchParams();
    if (query.from?.trim()) search.set('from', query.from.trim());
    if (query.to?.trim()) search.set('to', query.to.trim());
    if (query.groupBy) search.set('groupBy', query.groupBy);
    appendGatewayAttribution(search, query);
    const suffix = search.size > 0 ? `?${search.toString()}` : '';
    return apiGet<GatewayStats>(`/api/gateway/stats${suffix}`);
  },
  subscriptionAccounts: () => apiGet<SubscriptionAccount[]>('/api/gateway/subscriptions/accounts'),
  subscriptionAccountAction: (id: string, action: SubscriptionAction) => apiPost<void>('/api/gateway/subscriptions/accounts', { id, action }),
  startSubscriptionSignIn: (provider: SubscriptionProvider) =>
    apiPost<SubscriptionSignIn>('/api/gateway/subscriptions/sign-in', { provider }),
  subscriptionSignIn: (id: string) => apiGet<SubscriptionSignIn>(`/api/gateway/subscriptions/sign-in/${encodeURIComponent(id)}`),
  completeSubscriptionSignIn: (id: string, value: string) => apiPost<void>(`/api/gateway/subscriptions/sign-in/${encodeURIComponent(id)}/complete`, { value }),
  cancelSubscriptionSignIn: (id: string) => apiDelete<void>(`/api/gateway/subscriptions/sign-in/${encodeURIComponent(id)}`),
  modelProviders: (_workspace?: string) => apiGet<ModelProviderView[]>('/api/gateway/providers'),
  saveModelProvider: (_workspace: string | undefined, input: CreateModelProviderRequest) => apiPost<ModelProviderView>('/api/gateway/providers', input),
  updateModelProvider: (_workspace: string | undefined, providerId: string, input: UpdateModelProviderRequest) => apiPatch<ModelProviderView>(`/api/gateway/providers/${encodeURIComponent(providerId)}`, input),
  discoverModelProviderModels: (input: DiscoverModelProviderRequest) => apiPost<DiscoverModelProviderResult>('/api/gateway/model-providers/discover-models', input),
  discoverSavedProviderModels: (providerId: string) => apiPost<DiscoverModelProviderResult>(`/api/gateway/providers/${encodeURIComponent(providerId)}/discover-models`),
  testModelProvider: (_workspace: string | undefined, providerId: string, input: TestModelProviderRequest) => apiPost<ModelProviderTestResult>(`/api/gateway/providers/${encodeURIComponent(providerId)}/test`, input),
  deleteModelProvider: (_workspace: string | undefined, providerId: string) => apiDelete(`/api/gateway/providers/${encodeURIComponent(providerId)}`),
  gatewayRequestLogs: (query: GatewayRequestLogQuery = {}) => {
    const search = new URLSearchParams();
    if (query.from?.trim()) search.set('from', query.from.trim());
    if (query.to?.trim()) search.set('to', query.to.trim());
    if (query.provider?.trim()) search.set('provider', query.provider.trim());
    if (query.model?.trim()) search.set('model', query.model.trim());
    if (query.statusClass) search.set('statusClass', query.statusClass);
    appendGatewayAttribution(search, query);
    if (query.limit) search.set('limit', String(query.limit));
    if (query.cursor?.trim()) search.set('cursor', query.cursor.trim());
    const suffix = search.size > 0 ? `?${search.toString()}` : '';
    return apiGet<GatewayRequestLogList>(`/api/gateway/request-logs${suffix}`);
  },
  apiRequestLogs: (query: ApiRequestLogQuery = {}) => apiGet<ApiRequestLogList>(`/api/api-request-logs${apiRequestLogSearch(query)}`),
  apiRequestLogStats: (query: ApiRequestLogQuery = {}) => apiGet<ApiRequestLogStats>(`/api/api-request-logs/stats${apiRequestLogSearch(query)}`),
  gatewayRequestLog: (requestLogId: string) => apiGet<GatewayRequestLogDetail>(`/api/gateway/request-logs/${encodeURIComponent(requestLogId)}`),
};
