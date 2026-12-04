import { ChevronDown, ScrollText } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { GatewayStats } from '@worklite/contracts';
import { EmptyState } from '@/components/empty-state';
import { ErrorState } from '@/components/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { formatNumber, formatTokenCount } from '@/lib/format';
import { useGatewayStatsQuery } from '@/api/queries';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

function Metric({ label, value, title }: { label: string; value: string; title?: string }) {
  return <div className="rounded-xl border border-border bg-surface p-3 shadow-xs"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-lg font-semibold tabular-nums" title={title}>{value}</p></div>;
}

function Detail({ label, value, title }: { label: string; value: string; title?: string }) {
  return <div><p className="text-xs font-medium text-muted-foreground">{label}</p><p className="mt-1 break-words font-mono text-xs" title={title}>{value}</p></div>;
}

function BreakdownRow({ row, open, onToggle, onViewRequests, metricValue, tokenValue, tokenExact }: { row: GatewayStats['breakdown'][number]; open: boolean; onToggle: () => void; onViewRequests: () => void; metricValue: (value: number | null, suffix?: string) => string; tokenValue: (value: number | null) => string; tokenExact: (value: number | null) => string }) {
  const tokenLine = (format: (value: number | null) => string) => `未缓存输入: ${format(row.promptTokens)} · 缓存读取: ${format(row.cacheReadTokens)} · 缓存写入: ${format(row.cacheCreationTokens)} · 输出: ${format(row.completionTokens)} · 总计: ${format(row.totalTokens)}`;
  const rate = row.requests ? Math.round((row.successful / row.requests) * 1000) / 10 : null;
  return (
    <div className="border-b border-border last:border-b-0">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="grid w-full grid-cols-1 gap-2 px-4 py-3 text-left hover:bg-surface-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45 md:grid-cols-[1.2fr_1.4fr_0.7fr_0.8fr_0.9fr] md:items-center md:gap-3"
      >
        <span className="font-medium">{row.provider}</span>
        <span className="break-all font-mono text-xs text-muted-foreground">{row.model}</span>
        <span className="text-[13px] tabular-nums">{formatNumber(row.requests)}</span>
        <span className="text-[13px] tabular-nums">{rate === null ? '不可用' : `${rate}%`}</span>
        <span className="text-[13px] tabular-nums text-muted-foreground">
          {metricValue(row.averageLatencyMs, ' ms')}
          <ChevronDown className={`ml-1 inline size-4 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
        </span>
      </button>
      {open ? (
        <div className="grid gap-4 border-t border-border bg-surface-subtle px-4 py-4 text-[13px] sm:grid-cols-2 lg:grid-cols-4">
          <Detail label="接口" value={row.endpoints.map((item) => `${item.endpoint} (${item.requests})`).join(', ') || '不可用'} />
          <Detail label="状态码" value={row.statuses.map((item) => `${item.status} (${item.requests})`).join(', ') || '不可用'} />
          <Detail label="Token 用量" value={tokenLine(tokenValue)} title={tokenLine(tokenExact)} />
          <Button type="button" variant="secondary" size="compact" className="w-fit" aria-label={`查看 ${row.provider} / ${row.model} 的请求`} onClick={onViewRequests}><ScrollText className="size-4" aria-hidden="true" />查看请求</Button>
        </div>
      ) : null}
    </div>
  );
}

function GatewayStatistics({ from, to, filters = {}, onFiltersChange, onViewRequests }: { from: string; to: string; filters?: { provider?: string; model?: string }; onFiltersChange?: (next: { provider?: string; model?: string }) => void; onViewRequests?: (provider: string, model: string) => void }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const statsQuery = useGatewayStatsQuery({ from, to });
  const stats = statsQuery.data;
  const summary = stats?.summary;
  const metricValue = (value: number | null, suffix = '') => value === null ? '不可用' : `${formatNumber(value)}${suffix}`;
  const tokenValue = (value: number | null) => value === null ? '不可用' : formatTokenCount(value);
  const tokenExact = tokenValue;
  const providers = [...new Set((stats?.breakdown ?? []).map((row) => row.provider))].sort();
  const filteredBreakdown = (stats?.breakdown ?? []).filter((row) => (!filters.provider || row.provider === filters.provider) && (!filters.model || row.model === filters.model));
  const sumKnown = (values: Array<number | null>) => values.some((value) => value !== null) ? values.reduce<number>((total, value) => total + (value ?? 0), 0) : null;
  const successful = filteredBreakdown.reduce((total, row) => total + row.successful, 0);
  const requests = filteredBreakdown.reduce((total, row) => total + row.requests, 0);
  const scopedSummary = filters.provider || filters.model
    ? {
        requests,
        successRate: requests ? Math.round((successful / requests) * 1_000) / 10 : null,
        averageLatencyMs: requests ? Math.round(filteredBreakdown.reduce((total, row) => total + (row.averageLatencyMs ?? 0) * row.requests, 0) / requests) : null,
        totalTokens: sumKnown(filteredBreakdown.map((row) => row.totalTokens)),
      }
    : summary;

  // A row key from one period does not identify a row in another, so a range
  // change closes whatever was open instead of leaving a stale key expanded.
  useEffect(() => {
    setExpanded(null);
  }, [from, to, filters.provider, filters.model]);

  if (statsQuery.isLoading) {
    return (
      <div className="space-y-3" role="status" aria-busy="true" aria-live="polite">
        <span className="sr-only">正在加载 Gateway 统计...</span>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-[70px]" />)}</div>
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }

  if (statsQuery.isError) {
    return <ErrorState title="统计" description="无法加载 Gateway 统计。" onAction={() => void statsQuery.refetch()} />;
  }

  if (!stats || stats.summary.requests === 0) {
    return <EmptyState title="该时间范围内没有请求" description="通过 WorkLite Gateway 的请求会显示在这里。" />;
  }

  return (
    <div className="space-y-5">
      {onFiltersChange ? <div className="flex flex-wrap gap-2">
        <Select value={filters.provider ?? 'all'} onValueChange={(value) => onFiltersChange({ provider: value === 'all' ? undefined : value, model: undefined })}>
          <SelectTrigger className="w-[190px]" aria-label="所有供应商"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">所有供应商</SelectItem>{providers.map((provider) => <SelectItem key={provider} value={provider}>{provider}</SelectItem>)}</SelectContent>
        </Select>
        {filters.provider ? <Select value={filters.model ?? 'all'} onValueChange={(value) => onFiltersChange({ ...filters, model: value === 'all' ? undefined : value })}>
          <SelectTrigger className="w-[220px]" aria-label="所有模型"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">所有模型</SelectItem>{[...new Set((stats?.breakdown ?? []).filter((row) => row.provider === filters.provider).map((row) => row.model))].sort().map((model) => <SelectItem key={model} value={model}>{model}</SelectItem>)}</SelectContent>
        </Select> : null}
        {filters.provider || filters.model ? <Button type="button" variant="ghost" size="compact" onClick={() => onFiltersChange({})}>清除筛选</Button> : null}
      </div> : null}
      {(filters.provider || filters.model) && filteredBreakdown.length === 0 ? onFiltersChange ? (
        <EmptyState title="没有符合筛选条件的统计" description="清除筛选条件以查看此时间范围内的其他模型。" actionLabel="清除筛选" onAction={() => onFiltersChange({})} />
      ) : <EmptyState title="该时间范围内没有请求" description="通过 WorkLite Gateway 的请求会显示在这里。" /> : <>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Metric label="请求数" value={formatNumber(scopedSummary?.requests ?? 0)} />
        <Metric label="成功率" value={scopedSummary?.successRate === null || scopedSummary?.successRate === undefined ? '不可用' : `${scopedSummary.successRate}%`} />
        <Metric label="平均延迟" value={metricValue(scopedSummary?.averageLatencyMs ?? null, ' ms')} />
        <Metric label="Token 总量" value={tokenValue(scopedSummary?.totalTokens ?? null)} title={tokenExact(scopedSummary?.totalTokens ?? null)} />
      </div>
      <p className="text-xs text-muted-foreground">新记录总量 = 未缓存输入 + 缓存读取 + 缓存写入 + 输出（推理 token 已计入输出）。</p>
      <div className="overflow-hidden rounded-lg border border-border bg-surface">
        <div className="hidden grid-cols-[1.2fr_1.4fr_0.7fr_0.8fr_0.9fr] gap-3 border-b border-border bg-background px-4 py-2 text-xs font-medium text-muted-foreground md:grid">
          <span>提供商</span>
          <span>模型</span>
          <span>请求数</span>
          <span>成功率</span>
          <span>平均延迟</span>
        </div>
        {filteredBreakdown.map((row) => {
          const key = `${row.provider}\u0000${row.model}`;
          return <BreakdownRow key={key} row={row} open={expanded === key} onToggle={() => setExpanded(expanded === key ? null : key)} onViewRequests={() => onViewRequests?.(row.provider, row.model)} metricValue={metricValue} tokenValue={tokenValue} tokenExact={tokenExact} />;
        })}
      </div>
      </>}
    </div>
  );
}

export { GatewayStatistics };
