import { useState, type ReactNode } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '@/api/client';
import { Link } from '@tanstack/react-router';
import { Copy, Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useChatConversationRecordsQuery, usePortkeyGatewayStatsQuery } from '@/api/queries';
import { Button } from '@/components/ui/button';
import { CoderRunDialog } from '@/features/coders/coder-run-detail';
import { Skeleton } from '@/components/ui/skeleton';
import { useLocale } from '@/components/locale-provider';
import { formatCurrency, formatDateTime, formatNumber, formatTokenCount } from '@/i18n/format';
import type { ChatConversationRecords, ChatConversationRecordSection, AgentExecutionView, ChatTaskReference, GatewayAttributionGroup } from '@worklite/contracts';

// Gateway statistics are retained indefinitely, so a conversation's lifetime total
// starts at the epoch. The upper bound is left out on purpose: it defaults to the
// current instant server-side, and sending one would change the query key on every
// render and refetch forever.
const USAGE_FROM = new Date(0).toISOString();

function NativeUsage({ usage }: { usage: NonNullable<AgentExecutionView['usage']> }) {
  const { t } = useTranslation('assistant');
  const { locale } = useLocale();
  return <section aria-labelledby="chat-conversation-native-usage" className="mt-2 rounded-md border border-border bg-surface-subtle p-3">
    <h3 id="chat-conversation-native-usage" className="text-sm font-medium">{t('usage.nativeTitle')}</h3>
    <dl className="mt-2 grid gap-3 text-[13px] sm:grid-cols-2">
      <div><dt className="text-muted-foreground">{t('usage.nativeTokens')}</dt><dd className="tabular-nums">{formatTokenCount(usage.inputTokens + usage.outputTokens, locale)}</dd></div>
      <div><dt className="text-muted-foreground">{t('usage.requests')}</dt><dd className="tabular-nums">{formatNumber(usage.requests, locale)}</dd></div>
      {usage.reasoningTokens > 0 ? <div><dt className="text-muted-foreground">{t('usage.reasoningTokens')}</dt><dd className="tabular-nums">{formatTokenCount(usage.reasoningTokens, locale)}</dd></div> : null}
      {usage.cacheReadTokens > 0 ? <div><dt className="text-muted-foreground">{t('usage.cacheReadTokens')}</dt><dd className="tabular-nums">{formatTokenCount(usage.cacheReadTokens, locale)}</dd></div> : null}
      <div><dt className="text-muted-foreground">{t('usage.estimatedCost')}</dt><dd className="tabular-nums">{usage.costUsd === null ? t('usage.unavailable') : formatCurrency(usage.costUsd, locale)}</dd></div>
    </dl>
    <p className="mt-2 text-[13px] text-muted-foreground">{t('usage.nativeCaveat')}</p>
  </section>;
}

function ConversationUsage({ conversationId }: { conversationId: string }) {
  const { t } = useTranslation('assistant');
  const { locale } = useLocale();
  const query = usePortkeyGatewayStatsQuery({ from: USAGE_FROM, groupBy: 'conversation', conversationId });
  const groups: GatewayAttributionGroup[] = query.data?.attribution.groups ?? [];
  // The conversation's own model loop and its project executors are separate surfaces
  // on purpose; the total is their sum and each is also shown on its own. A group whose
  // provider reported no usage stays out of the sum rather than counting as zero.
  const counted = groups.map((group) => group.totalTokens).filter((value): value is number => value !== null);
  const tokens = counted.length ? counted.reduce((sum, value) => sum + value, 0) : null;
  const requests = groups.reduce((sum, group) => sum + group.requests, 0);
  const surfaceParts = (format: typeof formatNumber) => groups.map((group) => `${t(`usage.surfaces.${group.surface ?? 'unattributed'}` as never)}: ${group.totalTokens === null ? t('usage.unavailable') : format(group.totalTokens, locale)}`);
  const perSurface = surfaceParts(formatTokenCount);
  const perSurfaceExact = surfaceParts(formatTokenCount);
  return <section aria-labelledby="chat-conversation-usage" className="rounded-md border border-border bg-surface-subtle p-3">
    <h3 id="chat-conversation-usage" className="text-sm font-medium">{t('usage.title')}</h3>
    {query.isLoading ? <Skeleton className="mt-2 h-12 w-full" /> : query.isError ? (
      <p role="alert" className="mt-2 text-[13px] text-danger">{t('usage.loadFailed')}</p>
    ) : <>
      <dl className="mt-2 grid gap-3 text-[13px] sm:grid-cols-2">
        <div><dt className="text-muted-foreground">{t('usage.totalTokens')}</dt><dd className="tabular-nums" title={tokens === null ? undefined : formatTokenCount(tokens, locale)}>{tokens === null ? t('usage.unavailable') : formatTokenCount(tokens, locale)}</dd></div>
        <div><dt className="text-muted-foreground">{t('usage.requests')}</dt><dd className="tabular-nums">{formatNumber(requests, locale)}</dd></div>
      </dl>
      {perSurface.length ? <p className="mt-2 text-[13px] text-muted-foreground" title={perSurfaceExact.join(' · ')}>{perSurface.join(' · ')}</p> : null}
      <p className="mt-2 text-[13px] text-muted-foreground">{t('usage.caveat')}</p>
    </>}
  </section>;
}

export function TaskLink({ reference }: { reference: ChatTaskReference | null }) {
  const { t } = useTranslation('assistant');
  if (reference?.kind === 'workflow') return <Link className="text-[13px] text-brand-text underline underline-offset-4" to="/runs/$runId" params={{ runId: reference.runId }}>{t('records.openTask')}</Link>;
  if (reference?.kind === 'coder') return <CoderRunDialog runId={reference.runId}><button type="button" className="text-[13px] text-brand-text underline underline-offset-4">{t('records.openTask')}</button></CoderRunDialog>;
  return null;
}

function RawRecord({ value }: { value: unknown }) {
  const { t } = useTranslation('assistant');
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const text = JSON.stringify(value, null, 2) ?? '';
  return <div className="relative mt-2 rounded-md border border-border bg-surface-subtle p-3"><div className="mb-2 flex items-center justify-end gap-2"><Button variant="ghost" size="compact" onClick={() => { void navigator.clipboard.writeText(text).then(() => setState('copied')).catch(() => setState('failed')); }}><Copy className="size-3.5" />{t(state === 'copied' ? 'records.copied' : 'records.copy')}</Button>{state === 'failed' ? <span role="alert" className="text-xs text-danger">{t('records.copyFailed')}</span> : null}</div><pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all text-xs leading-5">{text}</pre></div>;
}

// Native <details> hides content visually but still mounts it. Mount expensive JSON only on demand.
function RecordDetails({ summary, children, open = false }: { summary: ReactNode; children: ReactNode; open?: boolean }) {
  const [expanded, setExpanded] = useState(open);
  return <details open={expanded} onToggle={(event) => { if (event.target === event.currentTarget) setExpanded(event.currentTarget.open); }}>
    <summary className="cursor-pointer break-all text-[13px] font-medium">{summary}</summary>
    {expanded ? children : null}
  </details>;
}

function RecordList<K extends ChatConversationRecordSection>({ conversationId, section, renderItem }: { conversationId: string; section: K; renderItem: (item: ChatConversationRecords[K][number]) => ReactNode }) {
  const { t } = useTranslation('assistant');
  const query = useInfiniteQuery({
    queryKey: ['chat-conversation-record-page', conversationId, section],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.chatConversationRecordPage(conversationId, section, pageParam),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchOnWindowFocus: false,
  });
  const items = query.data?.pages.flatMap<ChatConversationRecords[K][number]>((page) => page.items as ChatConversationRecords[K][number][]) ?? [];
  return <div className="mt-2 max-h-[32rem] space-y-3 overflow-auto" onScroll={(event) => {
    const host = event.currentTarget;
    if (host.scrollHeight - host.scrollTop - host.clientHeight < 120 && query.hasNextPage && !query.isFetching && !query.isFetchNextPageError) void query.fetchNextPage();
  }}>
    {items.map((item) => renderItem(item))}
    {query.isFetching ? <Skeleton className="h-12 w-full" /> : null}
    {query.isError ? <p role="alert" className="text-sm text-danger">{t('records.loadFailed')}</p> : null}
    {query.hasNextPage || query.isError ? <Button variant="secondary" size="compact" disabled={query.isFetching} onClick={() => { if (query.isError && !query.isFetchNextPageError) void query.refetch(); else void query.fetchNextPage(); }}>{t(query.isError ? 'history.retry' : 'records.loadMore')}</Button> : null}
  </div>;
}

function ExecutionRecord({ conversationId }: { conversationId: string }) {
  const { t } = useTranslation('assistant');
  const query = useQuery({ queryKey: ['chat-record-execution', conversationId], queryFn: () => api.chatConversation(conversationId), refetchOnWindowFocus: false });
  return query.isLoading ? <Skeleton className="h-40 w-full" /> : query.isError ? <div><p role="alert" className="text-sm text-danger">{t('records.loadFailed')}</p><Button variant="secondary" size="compact" onClick={() => void query.refetch()}>{t('history.retry')}</Button></div> : <RawRecord value={query.data?.execution} />;
}

export function ConversationRecords({ conversationId }: { conversationId: string }) {
  const { t } = useTranslation('assistant');
  const { locale } = useLocale();
  const query = useChatConversationRecordsQuery(conversationId);
  const data = query.data;
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  async function download() {
    setDownloading(true); setDownloadFailed(false);
    try {
      // Export walks the same bounded pages; opening the panel never fetches the full log.
      const full = await api.chatConversation(conversationId);
      const record: ChatConversationRecords = { conversation: full.conversation, execution: full.execution, submissions: [], events: [], receipts: [], receiptsTotal: 0, deliveries: [] };
      for (const section of ['submissions', 'events', 'receipts', 'deliveries'] as const) {
        let cursor: string | undefined;
        do {
          const page = await api.chatConversationRecordPage(conversationId, section, cursor);
          // Each list has its own item type; assign the accumulated list after fetching it.
          Object.assign(record, { [section]: [...record[section], ...page.items] });
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
      }
      record.receiptsTotal = record.receipts.length;
      const href = URL.createObjectURL(new Blob([JSON.stringify(record, null, 2)], { type: 'application/json;charset=utf-8' }));
      try { const link = document.createElement('a'); link.href = href; link.download = `worklite-chat-${conversationId}.json`; link.click(); } finally { URL.revokeObjectURL(href); }
    } catch { setDownloadFailed(true); } finally { setDownloading(false); }
  }
  return <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4 md:p-6">
    <div className="flex items-center justify-between gap-2"><h2 className="text-sm font-medium">{t('records.title')}</h2><Button variant="secondary" size="compact" onClick={() => void download()} disabled={!data || downloading}><Download className="size-4" />{t('records.download')}</Button></div>
    {downloadFailed ? <p role="alert" className="text-sm text-danger">{t('records.loadFailed')}</p> : null}
    {query.isLoading ? <Skeleton className="h-40 w-full" /> : null}
    {query.isError ? <div className="space-y-2"><p role="alert" className="text-sm text-danger">{t('records.loadFailed')}</p><Button variant="secondary" size="compact" onClick={() => void query.refetch()}>{t('history.retry')}</Button></div> : null}
    {data ? <div key={conversationId} className="space-y-4">
      <ConversationUsage conversationId={conversationId} />
      {data.execution?.usage ? <NativeUsage usage={data.execution.usage} /> : null}
      <dl className="grid gap-3 text-[13px] sm:grid-cols-2"><div><dt className="text-muted-foreground">{t('records.conversationId')}</dt><dd className="break-all font-mono">{data.conversation.id}</dd></div><div><dt className="text-muted-foreground">{t('history.channel')}</dt><dd>{data.conversation.channel}</dd></div>{data.conversation.channelConversationId ? <div><dt className="text-muted-foreground">{t('records.channelConversationId')}</dt><dd className="break-all font-mono">{data.conversation.channelConversationId}</dd></div> : null}</dl>
      {data.execution ? <RecordDetails summary={t('records.execution')}><ExecutionRecord conversationId={conversationId} /></RecordDetails> : null}
      <RecordDetails open summary={t('records.submissions')}><RecordList conversationId={conversationId} section="submissions" renderItem={(submission) => <RecordDetails key={submission.id} summary={`${formatDateTime(submission.createdAt, locale)} · ${submission.id} · ${t(submission.error ? 'status.failed' : data.conversation.channel === 'web' ? submission.reference ? 'records.accepted' : 'records.processing' : submission.settled ? 'records.settled' : submission.outputMessageId ? 'records.delivered' : 'records.pending')}`}><TaskLink reference={submission.reference} /><RawRecord value={submission} /></RecordDetails>} /></RecordDetails>
      <RecordDetails summary={t('records.channelEvents')}><RecordList conversationId={conversationId} section="receipts" renderItem={(receipt) => <RecordDetails key={receipt.id} summary={`${formatDateTime(receipt.createdAt, locale)} · ${t(receipt.payload.direction === 'outbound' ? 'records.outbound' : 'records.inbound')} · ${t(`records.status.${receipt.status}`)} · ${receipt.id}`}>{receipt.error ? <p className="mt-2 text-[13px] text-danger">{receipt.error}</p> : null}<RawRecord value={receipt} /></RecordDetails>} /></RecordDetails>
      <RecordDetails summary={t('records.agentEvents')}><RecordList conversationId={conversationId} section="events" renderItem={(event) => <RecordDetails key={event.sequence} summary={`#${event.sequence} · ${formatDateTime(event.createdAt, locale)} · ${event.data.kind}`}><RawRecord value={event} /></RecordDetails>} /></RecordDetails>
      <RecordDetails summary={t('records.deliveries')}><RecordList conversationId={conversationId} section="deliveries" renderItem={(delivery) => <RecordDetails key={delivery.id} summary={delivery.id}><RawRecord value={delivery} /></RecordDetails>} /></RecordDetails>
      <p className="text-[13px] text-muted-foreground">{t('records.retainedFields')}</p>
    </div> : null}
  </div>;
}
