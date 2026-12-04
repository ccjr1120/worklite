import { useQuery } from '@tanstack/react-query';
import { api } from './client';
import type { ApiRequestLogQuery, GatewayRequestLogQuery, GatewayStatsQuery } from '@worklite/contracts';

export function useChatChannelConfigurationQuery(channelId: string) {
  return useQuery({ queryKey: ['chat-channel-configuration', channelId] as const, queryFn: () => api.chatChannelConfiguration(channelId), refetchInterval: 2_000 });
}

export function useModelProvidersQuery(workspace?: string) {
  return useQuery({ queryKey: ['model-providers'] as const, queryFn: () => api.modelProviders(workspace) });
}

export function useGatewayQuery() {
  return useQuery({ queryKey: ['gateway'] as const, queryFn: api.gateway });
}

// Attribution filters are part of the question, so they are part of the cache key;
// leaving them out would serve a Chat-only answer for a Coder-only request.
function attributionKey(query: { surface?: string; conversationId?: string; executor?: string; coderId?: string; teamRunId?: string; workflowId?: string; workflowRunId?: string; nodeRunId?: string }) {
  return [query.surface ?? '', query.conversationId ?? '', query.executor ?? '', query.coderId ?? '', query.teamRunId ?? '', query.workflowId ?? '', query.workflowRunId ?? '', query.nodeRunId ?? ''] as const;
}

export function useGatewayStatsQuery(query: GatewayStatsQuery) {
  return useQuery({
    queryKey: ['gateway-stats', query.from ?? '', query.to ?? '', query.groupBy ?? '', ...attributionKey(query)] as const,
    queryFn: () => api.gatewayStats(query),
    refetchInterval: 30_000,
  });
}

export function useGatewayRequestLogsQuery(query: GatewayRequestLogQuery) {
  return useQuery({
    queryKey: ['gateway-request-logs', query.from ?? '', query.to ?? '', query.provider ?? '', query.model ?? '', query.statusClass ?? '', ...attributionKey(query)] as const,
    queryFn: () => api.gatewayRequestLogs(query),
    refetchInterval: 30_000,
  });
}

export function useApiRequestLogStatsQuery(query: ApiRequestLogQuery) {
  return useQuery({
    queryKey: ['api-request-log-stats', query.from ?? '', query.to ?? '', query.method ?? ''] as const,
    queryFn: () => api.apiRequestLogStats(query),
    refetchInterval: 30_000,
  });
}

export function useApiRequestLogsQuery(query: ApiRequestLogQuery) {
  return useQuery({
    queryKey: ['api-request-logs', query.from ?? '', query.to ?? '', query.method ?? '', query.route ?? '', query.minDurationMs ?? '', query.statusClass ?? ''] as const,
    queryFn: () => api.apiRequestLogs(query),
    refetchInterval: 30_000,
  });
}

export function useGatewayRequestLogQuery(requestLogId?: string) {
  return useQuery({
    queryKey: ['gateway-request-log', requestLogId ?? ''] as const,
    queryFn: () => api.gatewayRequestLog(requestLogId as string),
    enabled: Boolean(requestLogId),
  });
}

export function useWorkspaceSettingsQuery() {
  return useQuery({ queryKey: ['settings'] as const, queryFn: api.settings });
}
