import { ChevronDown, Clipboard, KeyRound, LoaderCircle } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { GatewayRequestLogList, GatewayRequestLogListItem, GatewayRequestLogStatusClass, GatewaySurface, ModelProviderView } from '@worklite/contracts';
import { EmptyState } from '@/components/empty-state';
import { ErrorState } from '@/components/error-state';
import { StatusBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDateTime, formatTokenCount } from '@/lib/format';
import { useGatewayRequestLogQuery, useGatewayRequestLogsQuery } from '@/api/queries';
import { api } from '@/api/client';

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

const FILTER_LABELS: Record<string, string> = {
  provider: '所有供应商',
  model: '所有模型',
  statusClass: '所有状态',
  surface: '功能',
  conversationId: '对话',
  executor: '执行引擎',
  coderId: 'Coder',
  teamRunId: '执行记录',
  workflowId: 'Workflow',
  workflowRunId: 'Workflow 运行',
  nodeRunId: '节点',
};

type RequestLogFilters = {
  provider?: string;
  model?: string;
  statusClass?: GatewayRequestLogStatusClass;
  surface?: GatewaySurface;
  conversationId?: string;
  executor?: string;
  coderId?: string;
  teamRunId?: string;
  workflowId?: string;
  workflowRunId?: string;
  nodeRunId?: string;
};

// The attribution part of a filter, as chips: these are set by following a usage row
// rather than typed, so they are shown and cleared rather than offered as pickers.
const ATTRIBUTION_FILTER_KEYS = ['surface', 'conversationId', 'executor', 'coderId', 'teamRunId', 'workflowId', 'workflowRunId', 'nodeRunId'] as const;

function capturedBodyText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function requestLogStatusBadge(status: number): 'completed' | 'failed' {
  return status >= 200 && status < 400 ? 'completed' : 'failed';
}

function CapturedBody({ label, body, copyLabel }: { label: string; body: string; copyLabel: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(body);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <Button type="button" variant="ghost" size="compact" onClick={() => void copy()} aria-label={copyLabel}>
          <Clipboard aria-hidden="true" />
          {copied ? '已复制' : ''}
        </Button>
      </div>
      {/* A bounded scroll container must be reachable without a pointer, so it takes focus
          while keeping its non-interactive group role. */}
      <div
        role="group"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        aria-label={label}
        className="mt-1 max-h-72 overflow-auto rounded-md border border-border bg-surface px-2 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45"
      >
        <pre className="whitespace-pre-wrap break-words font-mono text-xs">{body}</pre>
      </div>
    </div>
  );
}

function RequestLogRow({ item, expanded, onToggle, onOpenProvider }: { item: GatewayRequestLogListItem; expanded: boolean; onToggle: () => void; onOpenProvider?: (provider: string) => void }) {
  const detailQuery = useGatewayRequestLogQuery(expanded ? item.id : undefined);
  const detail = detailQuery.data;
  const tokenParts = (format: typeof formatTokenCount) => [
    item.promptTokens !== null ? `未缓存输入: ${format(item.promptTokens)}` : null,
    item.cacheReadTokens !== null ? `缓存读取: ${format(item.cacheReadTokens)}` : null,
    item.cacheCreationTokens !== null ? `缓存写入: ${format(item.cacheCreationTokens)}` : null,
    item.completionTokens !== null ? `输出: ${format(item.completionTokens)}` : null,
    item.totalTokens !== null ? `总计: ${format(item.totalTokens)}` : null,
  ].filter((value): value is string => value !== null);
  const tokenMetrics = tokenParts(formatTokenCount);
  const tokenMetricsExact = tokenParts(formatTokenCount);

  return (
    <li className="rounded-md border border-border bg-surface-subtle">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={`${item.provider} ${item.model}，时间 ${formatDateTime(item.occurredAt)}`}
        className="grid w-full grid-cols-1 gap-2 px-3 py-2 text-left hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45 md:grid-cols-[0.9fr_0.8fr_1fr_1fr_0.5fr_0.5fr] md:items-center md:gap-3"
      >
        <span className="text-[13px] tabular-nums text-muted-foreground">{formatDateTime(item.occurredAt)}</span>
        <span className="truncate font-medium">{item.provider}</span>
        <span className="truncate font-mono text-xs text-muted-foreground">{item.model}</span>
        <span className="truncate font-mono text-xs text-muted-foreground">{item.endpoint}</span>
        <span className="flex items-center gap-1.5"><StatusBadge status={requestLogStatusBadge(item.status)} /><span className="text-xs tabular-nums text-muted-foreground">{item.status}</span></span>
        <span className="flex items-center justify-end gap-1 text-xs tabular-nums text-muted-foreground">
          {item.durationMs} ms
          <ChevronDown className={`ml-1 inline size-4 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
        </span>
      </button>
      {expanded ? (
        <div className="border-t border-border px-3 py-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {item.streaming ? <span>流式</span> : null}
            <span className="font-mono">{SURFACE_LABELS[item.surface]}</span>
            {item.executor ? <span className="font-mono">{item.executor}</span> : null}
            {item.conversationId ? <span className="font-mono">{`对话 ${item.conversationId}`}</span> : null}
            {item.workflowRunId ? <span className="font-mono">{`运行 ${item.workflowRunId}`}</span> : null}
            {item.teamRunId ? <span className="font-mono">{`执行记录 ${item.teamRunId}`}</span> : null}
            {item.nodeRunId ? <span className="font-mono">{`节点 ${item.nodeRunId}`}</span> : null}
            {tokenMetrics.length ? <span className="tabular-nums" title={tokenMetricsExact.join(' · ')}>{tokenMetrics.join(' · ')}</span> : null}
            {onOpenProvider ? <Button type="button" variant="ghost" size="compact" className="ml-auto" onClick={() => onOpenProvider(item.provider)}><KeyRound className="size-4" aria-hidden="true" />打开提供商详情</Button> : null}
          </div>
          {detailQuery.isLoading ? (
            <div role="status" aria-busy="true" className="mt-2 grid gap-2">
              <Skeleton className="h-24 w-full rounded-md" />
              <Skeleton className="h-24 w-full rounded-md" />
            </div>
          ) : detailQuery.isError || !detail ? (
            <p className="mt-2 text-[13px] text-danger" role="alert">无法加载该捕获的请求。</p>
          ) : (
            <div className="mt-2 grid gap-3">
              <CapturedBody label="请求" body={capturedBodyText(detail.request)} copyLabel="复制请求内容" />
              {detail.response.kind === 'unavailable' ? (
                <p className="text-[13px] text-muted-foreground">{`未捕获到响应：${detail.response.reason}`}</p>
              ) : (
                <CapturedBody
                  label={detail.response.kind === 'stream' ? '响应流事件' : '响应'}
                  body={capturedBodyText(detail.response.body)}
                  copyLabel="复制响应内容"
                />
              )}
            </div>
          )}
        </div>
      ) : null}
    </li>
  );
}

function GatewayRequestLogs({ from, to, providers, filters, onFiltersChange, focusedRequestId, onFocusedRequestClear, onOpenProvider, lockProvider = false }: { from: string; to: string; providers: ModelProviderView[]; filters: RequestLogFilters; onFiltersChange: (next: RequestLogFilters) => void; focusedRequestId?: string; onFocusedRequestClear?: () => void; onOpenProvider?: (provider: string) => void; lockProvider?: boolean }) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pages, setPages] = useState<GatewayRequestLogList[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const logsQuery = useGatewayRequestLogsQuery({ ...filters, from, to });
  const focusedQuery = useGatewayRequestLogQuery(focusedRequestId);
  const hasFilters = Boolean(filters.provider || filters.model || filters.statusClass || ATTRIBUTION_FILTER_KEYS.some((key) => filters[key]));
  const availableModels = filters.provider
    ? providers.find((provider) => provider.name === filters.provider)?.models ?? []
    : [...new Set(providers.flatMap((provider) => provider.models))].sort();

  // Accumulated pages describe the previous query, so a new range or filter
  // discards them rather than appending results from a different question.
  useEffect(() => {
    setPages([]);
    setExpandedId(null);
  }, [from, to, filters.provider, filters.model, filters.statusClass, filters.surface, filters.conversationId, filters.executor, filters.coderId, filters.teamRunId, filters.workflowId, filters.workflowRunId, filters.nodeRunId]);

  useEffect(() => {
    setExpandedId(focusedRequestId ?? null);
  }, [focusedRequestId]);

  const items = useMemo(() => focusedRequestId
    ? focusedQuery.data ? [focusedQuery.data] : []
    : [...(logsQuery.data?.items ?? []), ...pages.flatMap((page) => page.items)], [focusedRequestId, focusedQuery.data, logsQuery.data, pages]);
  const nextCursor = pages.at(-1)?.nextCursor ?? logsQuery.data?.nextCursor ?? null;
  const retainedFrom = logsQuery.data?.retainedFrom;
  // Statistics answer the whole range; details only reach back 12 hours. Saying
  // so is the difference between "already expired" and "nothing happened".
  const truncated = Boolean(retainedFrom && from < retainedFrom);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await api.gatewayRequestLogs({ ...filters, from, to, cursor: nextCursor });
      setPages((current) => [...current, page]);
    } catch {
      // The Load more control stays available so the reader can retry.
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section aria-labelledby="gateway-request-logs-title">
      <div>
        <h2 id="gateway-request-logs-title" className="text-base font-semibold">请求日志</h2>
        <p className="mt-1 text-[13px] text-muted-foreground">已捕获的请求与响应保留 12 小时，统计数据长期保留。</p>
        {truncated && retainedFrom ? (
          <p className="mt-1 text-[13px] text-muted-foreground">{`所选范围早于 ${formatDateTime(retainedFrom)} 的部分已过期，此处仅显示保留期内的请求。`}</p>
        ) : null}
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {!lockProvider ? <Select value={filters.provider ?? 'all'} onValueChange={(value) => onFiltersChange({ ...filters, provider: value === 'all' ? undefined : value, model: undefined })}>
          <SelectTrigger className="w-[190px]" aria-label="所有供应商"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">所有供应商</SelectItem>
            {providers.map((provider) => <SelectItem key={provider.id} value={provider.name}>{provider.name}</SelectItem>)}
          </SelectContent>
        </Select> : null}
        <Select value={filters.model ?? 'all'} onValueChange={(value) => onFiltersChange({ ...filters, model: value === 'all' ? undefined : value })}>
          <SelectTrigger className="w-[220px]" aria-label="所有模型"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">所有模型</SelectItem>{availableModels.map((model) => <SelectItem key={model} value={model}>{model}</SelectItem>)}</SelectContent>
        </Select>
        <Select value={filters.statusClass ?? 'all'} onValueChange={(value) => onFiltersChange({ ...filters, statusClass: value === 'all' ? undefined : value as GatewayRequestLogStatusClass })}>
          <SelectTrigger className="w-[190px]" aria-label="所有状态"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">所有状态</SelectItem>
            <SelectItem value="success">成功</SelectItem>
            <SelectItem value="client_error">客户端错误</SelectItem>
            <SelectItem value="server_error">服务端错误</SelectItem>
          </SelectContent>
        </Select>
        {ATTRIBUTION_FILTER_KEYS.flatMap((key) => {
          const value = filters[key];
          return value ? [(
            <span key={key} className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-subtle px-2 py-1 font-mono text-xs">
              {`${FILTER_LABELS[key]}: ${key === 'surface' ? SURFACE_LABELS[value as GatewaySurface] : value}`}
            </span>
          )] : [];
        })}
        {hasFilters ? (
          <Button type="button" variant="ghost" size="compact" onClick={() => onFiltersChange({})}>清除筛选</Button>
        ) : null}
        {focusedRequestId && onFocusedRequestClear ? <Button type="button" variant="ghost" size="compact" onClick={onFocusedRequestClear}>显示全部请求</Button> : null}
      </div>

      <div className="mt-4">
        {focusedRequestId && focusedQuery.isError ? (
          <ErrorState title="请求日志" description="无法加载该捕获的请求。" onAction={() => void focusedQuery.refetch()} />
        ) : focusedRequestId && focusedQuery.isLoading || (!focusedRequestId && logsQuery.isLoading) ? (
          <div role="status" aria-busy="true" aria-live="polite" className="grid gap-2">
            <span className="sr-only">请求日志</span>
            {Array.from({ length: 5 }, (_, index) => <Skeleton key={index} className="h-12 w-full rounded-md" />)}
          </div>
        ) : !focusedRequestId && logsQuery.isError ? (
          <ErrorState title="请求日志" description="无法加载请求日志。" onAction={() => void logsQuery.refetch()} />
        ) : items.length === 0 ? (
          hasFilters
            ? <EmptyState title="没有符合筛选条件的请求" description="清除筛选条件以查看该时间范围内其余已捕获的请求。" actionLabel="清除筛选" onAction={() => onFiltersChange({})} />
            : <EmptyState title="该时间范围内没有捕获到请求" description="供应商请求执行后，捕获的请求会显示在此处，并保留 12 小时。" />
        ) : (
          <>
            <ul className="grid gap-2">
              {items.map((item) => (
                <RequestLogRow
                  key={item.id}
                  item={item}
                  expanded={expandedId === item.id}
                  onToggle={() => setExpandedId(expandedId === item.id ? null : item.id)}
                  onOpenProvider={onOpenProvider}
                />
              ))}
            </ul>
            {!focusedRequestId && nextCursor ? (
              <div className="mt-3">
                <Button type="button" variant="secondary" size="compact" onClick={() => void loadMore()} disabled={loadingMore}>
                  {loadingMore ? <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" /> : null}
                  加载更多
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

export { GatewayRequestLogs };
export type { RequestLogFilters };
