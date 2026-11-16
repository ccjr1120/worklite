import { keepPreviousData, useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import type { ApiRequestLogQuery, ArtifactListQuery, GatewayRequestLogQuery, PortkeyGatewayStatsQuery, UpdateChatMemoryRequest } from '@worklite/contracts';

export const chatConversationsQueryKey = ['chat-conversations'] as const;

export function useChatChannelsQuery() {
  return useQuery({ queryKey: ['chat-channels'], queryFn: api.chatChannels });
}

const chatMemoriesQueryKey = ['chat-memories'] as const;

export function useChatMemoriesQuery(enabled: boolean) {
  return useQuery({ queryKey: chatMemoriesQueryKey, queryFn: api.chatMemories, enabled });
}

export function useDeleteChatMemoryMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (memoryId: string) => api.deleteChatMemory(memoryId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: chatMemoriesQueryKey }),
  });
}

export function useUpdateChatMemoryMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ memoryId, input }: { memoryId: string; input: UpdateChatMemoryRequest }) => api.updateChatMemory(memoryId, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: chatMemoriesQueryKey }),
  });
}

export function useChatConversationsQuery() {
  return useInfiniteQuery({
    queryKey: chatConversationsQueryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.chatConversations({ cursor: pageParam }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: 5_000,
  });
}

export function useChatConversationRecordsQuery(id: string | null) {
  return useQuery({
    queryKey: ['chat-conversation-records', id, 'overview'],
    queryFn: () => api.chatConversationRecords(id!, 'overview'),
    enabled: Boolean(id),
    // A settled conversation's records no longer change, so only a live one is polled.
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return 5_000;
      const live = (status: string | undefined) => status === 'running' || status === 'waiting_for_input';
      return live(data.conversation.status) || live(data.execution?.status) ? 5_000 : false;
    },
  });
}

export function useChatProjectOperationQuery(taskId: string, operationKey: string, enabled: boolean) {
  return useQuery({
    queryKey: ['chat-codex-operation', taskId, operationKey],
    queryFn: () => api.chatProjectOperation(taskId, operationKey),
    enabled: Boolean(taskId && operationKey && enabled),
    retry: false,
    staleTime: Infinity,
  });
}

export function useWorkliteUpgradeQuery(id: string) {
  return useQuery({
    queryKey: ['worklite-upgrade', id],
    queryFn: () => api.workliteUpgrade(id),
    enabled: Boolean(id),
    refetchInterval: (query) => ['proposed', 'succeeded', 'rolled_back', 'failed'].includes(query.state.data?.phase ?? '') ? false : 5_000,
  });
}
const workflowsQueryKey = () => ['workflows'] as const;
export const mcpServersQueryKey = () => ['mcp-servers'] as const;
export const artifactsQueryKey = () => ['artifacts'] as const;
export const coderRunStatusCountsQueryKey = () => ['coder-run-status-counts'] as const;
export const agentTeamGroupQueryKey = (groupId: string) => ['agent-team-group', groupId] as const;
export const agentTeamRunQueryKey = (runId: string) => ['agent-team-run', runId] as const;

export function useWorkflowsQuery(workspace?: string, options?: { refetchInterval?: number | false }) {
  return useQuery({ queryKey: workflowsQueryKey(), queryFn: () => api.workflows(workspace), refetchInterval: options?.refetchInterval });
}

export function useAgentQuery(workspace: string | undefined, agentId: string) {
  return useQuery({ queryKey: ['agent', agentId] as const, queryFn: () => api.agent(workspace, agentId), enabled: Boolean(agentId && agentId !== 'new') });
}

export function useChatChannelConfigurationQuery(channelId: string) {
  return useQuery({ queryKey: ['chat-channel-configuration', channelId] as const, queryFn: () => api.chatChannelConfiguration(channelId), refetchInterval: 2_000 });
}

export function useRunQuery(workspace: string | undefined, runId: string, enabled = true) {
  return useQuery({ queryKey: ['run', runId] as const, queryFn: () => api.run(workspace, runId), enabled: Boolean(runId) && enabled, refetchInterval: 3_000 });
}

export const skillsQueryKey = (_workspace?: string) => ['skills'] as const;

export function useSkillsQuery(workspace?: string) {
  return useQuery({ queryKey: skillsQueryKey(workspace), queryFn: () => api.skills(workspace), staleTime: 0 });
}

export function useSkillQuery(workspace: string | undefined, skillId: string) {
  return useQuery({ queryKey: ['skill', skillId] as const, queryFn: () => api.skill(workspace, skillId), enabled: Boolean(skillId) });
}

export function useCodersQuery() {
  return useQuery({ queryKey: ['coders'] as const, queryFn: () => api.executors() });
}

/** Queued and active Run counts for every Coder; one shared request however many cards render. */
export function useCoderRunStatusCountsQuery() {
  return useQuery({ queryKey: coderRunStatusCountsQueryKey(), queryFn: api.coderRunStatusCounts, refetchInterval: 5_000 });
}

export function useAgentTeamQuery(coderId: string) {
  return useQuery({ queryKey: ['coder', coderId] as const, queryFn: () => api.executor(coderId), enabled: Boolean(coderId) });
}

export function useAgentTeamMemoriesQuery(coderId: string) {
  return useQuery({ queryKey: ['coder-memories', coderId] as const, queryFn: () => api.coderMemories(coderId), enabled: Boolean(coderId) });
}

export function useAgentTeamGroupQuery(groupId: string) {
  return useQuery({ queryKey: agentTeamGroupQueryKey(groupId), queryFn: () => api.agentTeamGroup(groupId), enabled: Boolean(groupId), refetchInterval: 5_000 });
}

export function useAgentTeamRunQuery(workspace: string | undefined, runId: string) {
  return useQuery({
    queryKey: agentTeamRunQueryKey(runId),
    queryFn: () => api.agentTeamRun(runId),
    enabled: Boolean(workspace && runId),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === 'succeeded' || status === 'failed' || status === 'cancelled' ? false : 3_000;
    },
  });
}

function agentTeamRunListQueryKey(coderIds?: string[]) {
  const sorted = coderIds ? [...coderIds].sort() : [];
  return ['agent-team-run-list', ...sorted] as const;
}

export function useAgentTeamRunListQuery(coderIds?: string[]) {
  return useInfiniteQuery({
    queryKey: agentTeamRunListQueryKey(coderIds),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.agentTeamRunList({ coderIds, cursor: pageParam }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: (query) => query.state.data?.pages.some((page) =>
      page.items.some((run) => !['succeeded', 'failed', 'cancelled'].includes(run.status)),
    ) ? 5_000 : 30_000,
  });
}

const RUN_NODES_BATCH_SIZE = 50;

// Batch reads of the node trees for the expanded Runs: one request per 50 Runs (the server
// limit), so a page of Runs is one request. The ids are sorted so expanding in a different
// order reuses the cache; trees refresh while any expanded Run is in progress.
export function useAgentTeamRunNodesQuery(runIds: string[], refresh: boolean) {
  const sorted = [...new Set(runIds)].sort();
  const batches: string[][] = [];
  for (let index = 0; index < sorted.length; index += RUN_NODES_BATCH_SIZE) batches.push(sorted.slice(index, index + RUN_NODES_BATCH_SIZE));
  return useQueries({
    queries: batches.map((batch) => ({
      queryKey: ['agent-team-run-nodes', ...batch] as const,
      queryFn: () => api.agentTeamRunNodes(batch),
      placeholderData: keepPreviousData,
      refetchInterval: refresh ? 5_000 : false as const,
    })),
    combine: (results) => ({
      nodesByRun: new Map(results.flatMap((result) => result.data?.runs.map((run) => [run.runId, run.nodes] as const) ?? [])),
      // Older servers omit the Run total; callers treat a missing entry as not reported.
      totalTokensByRun: new Map(results.flatMap((result) => result.data?.runs.flatMap((run) => run.totalTokens ? [[run.runId, run.totalTokens] as const] : []) ?? [])),
      retentionHours: results.find((result) => result.data)?.data?.requestLogRetentionHours ?? 12,
      // Placeholder data is the previous batch, which lacks a newly expanded Run.
      loading: results.some((result) => result.isPending || result.isPlaceholderData),
      isError: results.some((result) => result.isError && !result.data),
    }),
  });
}

export function useMcpServersQuery(workspace?: string) {
  return useQuery({ queryKey: mcpServersQueryKey(), queryFn: () => api.mcpServers(workspace) });
}

export function useMcpServerQuery(workspace: string | undefined, serverId: string) {
  return useQuery({ queryKey: ['mcp-server', serverId] as const, queryFn: () => api.mcpServer(workspace, serverId), enabled: Boolean(serverId && serverId !== 'new') });
}

export function useModelProvidersQuery(workspace?: string) {
  return useQuery({ queryKey: ['model-providers'] as const, queryFn: () => api.modelProviders(workspace) });
}

export function usePortkeyGatewayQuery() {
  return useQuery({ queryKey: ['portkey-gateway'] as const, queryFn: api.portkeyGateway });
}

export function useCodexAuthQuery() {
  return useQuery({ queryKey: ['codex-auth'] as const, queryFn: api.codexAuthStatus, refetchInterval: 2_000 });
}

export function useCodexAccountUsagesQuery(enabled: boolean) {
  return useQuery({ queryKey: ['codex-account-usages'] as const, queryFn: api.codexAccountUsages, enabled, refetchInterval: 60_000 });
}

// Attribution filters are part of the question, so they are part of the cache key;
// leaving them out would serve a Chat-only answer for a Coder-only request.
function attributionKey(query: { surface?: string; conversationId?: string; projectTaskId?: string; executor?: string; coderId?: string; teamRunId?: string; workflowId?: string; workflowRunId?: string; nodeRunId?: string }) {
  return [query.surface ?? '', query.conversationId ?? '', query.projectTaskId ?? '', query.executor ?? '', query.coderId ?? '', query.teamRunId ?? '', query.workflowId ?? '', query.workflowRunId ?? '', query.nodeRunId ?? ''] as const;
}

export function usePortkeyGatewayStatsQuery(query: PortkeyGatewayStatsQuery) {
  return useQuery({
    queryKey: ['portkey-gateway-stats', query.from ?? '', query.to ?? '', query.groupBy ?? '', ...attributionKey(query)] as const,
    queryFn: () => api.portkeyGatewayStats(query),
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

export function useArtifactListQuery(workspace: string | undefined, query: ArtifactListQuery) {
  return useQuery({
    queryKey: ['artifacts', query] as const,
    queryFn: () => api.artifacts(workspace, query),
    placeholderData: keepPreviousData,
  });
}

export function useArtifactQuery(workspace: string | undefined, artifactId: string) {
  return useQuery({ queryKey: ['artifact', artifactId] as const, queryFn: () => api.artifact(workspace, artifactId), enabled: Boolean(artifactId) });
}

export function useUsageQuery(workspace?: string) {
  return useQuery({ queryKey: ['usage'] as const, queryFn: () => api.usage(workspace) });
}

export function useAuditLogsQuery(workspace?: string) {
  return useQuery({ queryKey: ['audit-logs'] as const, queryFn: () => api.auditLogs(workspace) });
}

export function useWorkspaceSettingsQuery() {
  return useQuery({ queryKey: ['settings'] as const, queryFn: api.settings });
}

export function useAgentsQuery() { return useQuery({ queryKey: ['agents'], queryFn: api.agents }); }
