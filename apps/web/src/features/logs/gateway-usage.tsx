import { ChevronDown, ScrollText } from 'lucide-react';
import { useEffect, useState } from 'react';
import { GATEWAY_STATS_GROUP_BYS, type GatewayAttributionGroup, type GatewayStatsGroupBy, type GatewaySurface } from '@worklite/contracts';
import { EmptyState } from '@/components/empty-state';
import { ErrorState } from '@/components/error-state';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { formatNumber, formatTokenCount } from '@/lib/format';
import { useGatewayStatsQuery } from '@/api/queries';
import type { RequestLogFilters } from './request-logs';

const SURFACE_LABELS: Record<GatewaySurface, string> = {
  chat: 'Chat 主对话',
  chat_investigation: 'Chat 调查',
  agent: '独立 Agent',
  workflow: 'Workflow 节点',
  coder: 'Coder 角色',
  coder_project_task: 'Coder 角色（执行引擎）',
  provider_test: '供应商连接测试',
  external: '外部直连',
  unattributed: '未归因',
};

const GROUP_BY_LABELS: Record<string, string> = {
  surface: '按功能',
  conversation: '按对话',
  executor: '按执行引擎',
  coder: '按 Coder',
  workflow: '按 Workflow',
  team_run: '按执行记录',
  node_run: '按节点',
};

const DETAIL_COLUMN_LABELS: Record<string, string> = {
  surface: '说明',
  conversation: '对话 ID',
  executor: '执行引擎',
  coder: '运行 ID',
  workflow: '运行 ID',
  team_run: '说明',
  node_run: '节点 ID',
};

/**
 * The identity of a group, as text a reader can act on. Grouping by surface shows the
 * surface alone; the finer dimensions show the surface plus the id they group on, so a
 * conversation row stays distinguishable from that conversation's project tasks.
 */
function groupLabel(group: GatewayAttributionGroup, groupBy: GatewayStatsGroupBy, surfaceLabel: (surface: GatewaySurface | null) => string): { title: string; detail: string | null } {
  if (groupBy === 'conversation') return { title: surfaceLabel(group.surface), detail: group.conversationId };
  if (groupBy === 'executor') return { title: surfaceLabel(group.surface), detail: group.executor };
  if (groupBy === 'coder') return { title: group.coderId ?? '', detail: group.teamRunId };
  if (groupBy === 'workflow') return { title: group.workflowId ?? '', detail: group.workflowRunId };
  if (groupBy === 'team_run') return { title: group.teamRunId ?? '', detail: null };
  if (groupBy === 'node_run') return { title: group.teamRunId ?? group.workflowRunId ?? '', detail: group.nodeRunId };
  return { title: surfaceLabel(group.surface), detail: null };
}

/** The request-log filter that narrows the list to exactly this group. */
function groupRequestFilters(group: GatewayAttributionGroup, groupBy: GatewayStatsGroupBy): RequestLogFilters {
  if (groupBy === 'conversation') return { surface: group.surface ?? undefined, conversationId: group.conversationId ?? undefined };
  if (groupBy === 'executor') return { surface: group.surface ?? undefined, executor: group.executor ?? undefined };
  if (groupBy === 'coder') return { coderId: group.coderId ?? undefined, teamRunId: group.teamRunId ?? undefined };
  if (groupBy === 'workflow') return { workflowId: group.workflowId ?? undefined, workflowRunId: group.workflowRunId ?? undefined };
  if (groupBy === 'team_run') return { teamRunId: group.teamRunId ?? undefined };
  if (groupBy === 'node_run') return { teamRunId: group.teamRunId ?? undefined, workflowRunId: group.workflowRunId ?? undefined, nodeRunId: group.nodeRunId ?? undefined };
  return { surface: group.surface ?? undefined };
}

function UsageRow({ group, groupBy, open, onToggle, onViewRequests, metricValue, tokenValue, tokenExact, surfaceLabel }: {
  group: GatewayAttributionGroup;
  groupBy: GatewayStatsGroupBy;
  open: boolean;
  onToggle: () => void;
  onViewRequests: () => void;
  metricValue: (value: number | null, suffix?: string) => string;
  tokenValue: (value: number | null) => string;
  tokenExact: (value: number | null) => string;
  surfaceLabel: (surface: GatewaySurface | null) => string;
}) {
  const { title, detail } = groupLabel(group, groupBy, surfaceLabel);
  const rate = group.requests ? Math.round((group.successful / group.requests) * 1000) / 10 : null;
  const tokenLine = (format: (value: number | null) => string) => `未缓存输入: ${format(group.promptTokens)} · 缓存读取: ${format(group.cacheReadTokens)} · 缓存写入: ${format(group.cacheCreationTokens)} · 输出: ${format(group.completionTokens)}`;
  return (
    <div className="border-b border-border last:border-b-0">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="grid w-full grid-cols-1 gap-2 px-4 py-3 text-left hover:bg-surface-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45 md:grid-cols-[1.1fr_1.5fr_0.7fr_0.9fr_0.8fr] md:items-center md:gap-3"
      >
        <span className="font-medium">{title}</span>
        <span className="break-all font-mono text-xs text-muted-foreground">{detail ?? '—'}</span>
        <span className="text-[13px] tabular-nums">{formatNumber(group.requests)}</span>
        <span className="text-[13px] tabular-nums" title={tokenExact(group.totalTokens)}>{tokenValue(group.totalTokens)}</span>
        <span className="text-[13px] tabular-nums text-muted-foreground">
          {rate === null ? '不可用' : `${rate}%`}
          <ChevronDown className={`ml-1 inline size-4 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
        </span>
      </button>
      {open ? (
        <div className="grid gap-4 border-t border-border bg-surface-subtle px-4 py-4 text-[13px] sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <p className="text-xs font-medium text-muted-foreground">Token 用量</p>
            <p className="mt-1 break-words font-mono text-xs" title={tokenLine(tokenExact)}>
              {tokenLine(tokenValue)}
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-muted-foreground">请求情况</p>
            <p className="mt-1 break-words font-mono text-xs">
              {`失败: ${formatNumber(group.failed)} · 含用量数据: ${formatNumber(group.usageRequests)} · 平均延迟: ${metricValue(group.averageLatencyMs, ' ms')}`}
            </p>
          </div>
          <Button type="button" variant="secondary" size="compact" className="w-fit" onClick={onViewRequests}>
            <ScrollText className="size-4" aria-hidden="true" />
            查看请求
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function GatewayUsage({ from, to, groupBy, onGroupByChange, onViewRequests }: {
  from: string;
  to: string;
  groupBy: GatewayStatsGroupBy;
  onGroupByChange: (next: GatewayStatsGroupBy) => void;
  onViewRequests: (filters: RequestLogFilters) => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const statsQuery = useGatewayStatsQuery({ from, to, groupBy });
  const groups = statsQuery.data?.attribution.groups ?? [];
  const metricValue = (value: number | null, suffix = '') => value === null ? '不可用' : `${formatNumber(value)}${suffix}`;
  const tokenValue = (value: number | null) => value === null ? '不可用' : formatTokenCount(value);
  const tokenExact = tokenValue;
  const surfaceLabel = (surface: GatewaySurface | null) => surface ? SURFACE_LABELS[surface] : '未归因';

  // A group key identifies a row within one period and grouping only, so changing
  // either closes whatever was open rather than leaving a stale key expanded.
  useEffect(() => {
    setExpanded(null);
  }, [from, to, groupBy]);

  if (statsQuery.isLoading) {
    return (
      <div className="space-y-3" role="status" aria-busy="true" aria-live="polite">
        <span className="sr-only">正在加载 Gateway 统计...</span>
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }

  if (statsQuery.isError) {
    return <ErrorState title="按功能用量" description="无法加载 Gateway 统计。" onAction={() => void statsQuery.refetch()} />;
  }

  return (
    <section aria-labelledby="gateway-usage-title" className="space-y-4">
      <div>
        <h2 id="gateway-usage-title" className="text-base font-semibold">按功能/来源的用量</h2>
        <p className="mt-1 text-[13px] text-muted-foreground">统计数据长期保留，因此这里的 token 与请求数在请求明细过期后依然可查。</p>
        <p className="mt-1 text-[13px] text-muted-foreground">口径说明：仅统计经过 Gateway 的调用。未指定模型的 Codex 任务走本机 Codex 配置、完全不经 Gateway，其 token 无法被采集，因此 Coder 用量并不完整。「未归因」表示该请求到达 Gateway 时没有携带归因信息，不会被并入其他功能。</p>
      </div>
      <Select value={groupBy} onValueChange={(value) => onGroupByChange(value as GatewayStatsGroupBy)}>
        <SelectTrigger className="w-[220px]" aria-label="分组维度"><SelectValue /></SelectTrigger>
        <SelectContent>
          {GATEWAY_STATS_GROUP_BYS.filter((option) => !['coder', 'workflow', 'team_run', 'node_run', 'agent_run'].includes(option)).map((option) => <SelectItem key={option} value={option}>{GROUP_BY_LABELS[option]}</SelectItem>)}
        </SelectContent>
      </Select>
      {groups.length === 0 ? (
        <EmptyState title="该时间范围内没有可归因的用量" description="切换分组维度或扩大时间范围；按对话、执行引擎、Coder、Workflow 分组只统计带有对应标识的请求。" />
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-surface">
          <div className="hidden grid-cols-[1.1fr_1.5fr_0.7fr_0.9fr_0.8fr] gap-3 border-b border-border bg-background px-4 py-2 text-xs font-medium text-muted-foreground md:grid">
            <span>功能</span>
            <span>{DETAIL_COLUMN_LABELS[groupBy]}</span>
            <span>请求数</span>
            <span>Token 总量</span>
            <span>成功率</span>
          </div>
          {groups.map((group) => (
            <UsageRow
              key={group.key}
              group={group}
              groupBy={groupBy}
              open={expanded === group.key}
              onToggle={() => setExpanded(expanded === group.key ? null : group.key)}
              onViewRequests={() => onViewRequests(groupRequestFilters(group, groupBy))}
              metricValue={metricValue}
              tokenValue={tokenValue}
              tokenExact={tokenExact}
              surfaceLabel={surfaceLabel}
            />
          ))}
        </div>
      )}
      <p className="text-xs text-muted-foreground">新记录总量 = 未缓存输入 + 缓存读取 + 缓存写入 + 输出（推理 token 已计入输出）。</p>
    </section>
  );
}

export { GatewayUsage };
