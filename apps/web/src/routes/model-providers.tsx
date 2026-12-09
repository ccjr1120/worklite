import { ModelParametersFields } from '@/components/model-parameters-fields';
import { type ModelParameters } from '@worklite/contracts';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { BarChart3, Bot, ChevronDown, Copy, KeyRound, LoaderCircle, Plus, ScrollText } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from '@/components/ui/toast';
import type { ModelProviderTestResult, ModelProviderView, SystemOneTestInput } from '@worklite/contracts';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CollectionTable, CollectionHeader, CollectionRow } from '@/components/collection-table';
import { CollectionToolbar } from '@/components/collection-toolbar';
import { CollectionLoading } from '@/components/collection-loading';
import { Field } from '@/components/ui/field';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/status-badge';
import { WorkspaceChrome } from '@/components/workspace/workspace-chrome';
import { useModelProvidersQuery, useGatewayQuery } from '@/api/queries';
import { ApiError, api } from '@/api/client';
import { queryClient } from '@/lib/query-client';
import { formatList } from '@/lib/format';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { SubscriptionAccounts } from '@/features/model-providers/subscription-accounts';
import { ProviderEditor } from '@/features/model-providers/provider-editor';
import { GatewayKeys } from '@/features/model-providers/gateway-keys';
import { GatewayStatistics } from '@/features/logs/gateway-statistics';
import { GatewayRequestLogs, type RequestLogFilters } from '@/features/logs/request-logs';

const providerColumns = 'md:grid-cols-[minmax(0,1.3fr)_minmax(0,6rem)_minmax(0,1fr)_13rem]';

const PROVIDER_COLUMN_LABELS: Record<'provider' | 'status' | 'models' | 'actions', string> = {
  provider: '提供商',
  status: '状态',
  models: '模型',
  actions: '操作',
};

type ProviderActivity = { provider: ModelProviderView; from: string; to: string; model?: string; statusClass?: RequestLogFilters['statusClass'] };

type ModelProvidersSearch = {
  provider?: string;
};

export const Route = createFileRoute('/model-providers')({
  validateSearch: (search: Record<string, unknown>): ModelProvidersSearch => ({
    provider: typeof search.provider === 'string' && search.provider.trim() ? search.provider.trim() : undefined,
  }),
  component: ModelProvidersPage,
});

type ProviderDialog =
  | { mode: 'create' }
  | { mode: 'edit'; provider: ModelProviderView };

type ProviderTestDialog =
  | { provider: ModelProviderView; model: string; status: 'idle' }
  | { provider: ModelProviderView; model: string; status: 'loading'; startedAt: number; elapsedSeconds: number }
  | { provider: ModelProviderView; model: string; status: 'success'; result: ModelProviderTestResult; elapsedSeconds: number }
  | { provider: ModelProviderView; model: string; status: 'error'; message: string; requestLogId?: string; testInput?: SystemOneTestInput; elapsedSeconds: number };

const CHAT_PROVIDER_TEST_PROMPT = '\u4f60\u597d';
const SYSTEM_ONE_TEST_INPUT: SystemOneTestInput = {
  state: { message: 'WorkLite provider connection test' },
  questions: { connection: { type: 'noul', instructions: 'Does `message` contain text?' } },
};
const PROVIDER_TEST_MODEL_KEY = 'worklite.provider-test-model.';

function formatTestValue(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? '';
}

function ModelProvidersPage() {
  const workspaceSlug = 'personal';
  const { provider: requestedProvider } = Route.useSearch();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [testDialog, setTestDialog] = useState<ProviderTestDialog | null>(null);
  const [testParameters, setTestParameters] = useState<ModelParameters>({});
  const [testParametersValid, setTestParametersValid] = useState(true);
  const [providerActivity, setProviderActivity] = useState<ProviderActivity | null>(null);
  const [providerActivityTab, setProviderActivityTab] = useState<'statistics' | 'requests'>('statistics');
  const [dialog, setDialog] = useState<ProviderDialog | null>(null);
  const [deleteProvider, setDeleteProvider] = useState<ModelProviderView | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const { data: modelProviders = [], isLoading, isError, refetch } = useModelProvidersQuery(workspaceSlug);
  const columns = (['provider', 'status', 'models', 'actions'] as const).map((column) => PROVIDER_COLUMN_LABELS[column]);
  const items = useMemo(
    () => modelProviders.filter((provider) => `${provider.name} ${provider.models.join(' ')}`.toLowerCase().includes(search.trim().toLowerCase())),
    [modelProviders, search],
  );

  const openProviderActivity = useCallback((provider: ModelProviderView) => {
    const to = new Date().toISOString();
    setProviderActivity({ provider, from: new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString(), to });
    setProviderActivityTab('statistics');
  }, []);

  useEffect(() => {
    if (!requestedProvider || isLoading || isError) return;
    const provider = modelProviders.find((item) => item.name === requestedProvider);
    if (provider) openProviderActivity(provider);
    void navigate({ to: '/model-providers', search: () => ({ provider: undefined }), replace: true });
  }, [requestedProvider, isLoading, isError, modelProviders, navigate, openProviderActivity]);

  useEffect(() => {
    if (testDialog?.status !== 'loading') return;
    const interval = window.setInterval(() => {
      setTestDialog((current) => current?.status === 'loading' ? { ...current, elapsedSeconds: Math.floor((Date.now() - current.startedAt) / 1_000) } : current);
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [testDialog?.status, testDialog?.provider.id]);

  function openCreate() {
    setDialog({ mode: 'create' });
  }

  function openEdit(provider: ModelProviderView) {
    setDialog({ mode: 'edit', provider });
  }

  function closeProviderDialog() {
    setDialog(null);
  }

  function providerSaved() {
    closeProviderDialog();
    void queryClient.invalidateQueries({ queryKey: ['model-providers'] });
  }

  async function removeProvider() {
    if (!deleteProvider) return;
    setDeleteBusy(true);
    setDeleteError('');
    try {
      await api.deleteModelProvider(workspaceSlug, deleteProvider.id);
      closeProviderDialog();
      setDeleteProvider(null);
      toast.success('提供商已删除');
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: ['model-providers'] }),
      ]).catch(() => undefined);
    } catch (error: unknown) {
      setDeleteError(error instanceof Error ? error.message : '无法删除模型提供商。');
    } finally {
      setDeleteBusy(false);
    }
  }

  function openProviderTest(provider: ModelProviderView) {
    setTestParameters({});
    const remembered = window.localStorage.getItem(`${PROVIDER_TEST_MODEL_KEY}${provider.id}`);
    const model = remembered && provider.models.includes(remembered) ? remembered : provider.models[0] ?? '';
    setTestDialog({ provider, model, status: 'idle' });
  }

  function selectTestModel(model: string) {
    setTestParameters({});
    setTestDialog((current) => current ? { provider: current.provider, model, status: 'idle' } : current);
    if (testDialog) window.localStorage.setItem(`${PROVIDER_TEST_MODEL_KEY}${testDialog.provider.id}`, model);
  }

  function startProviderTest(provider: ModelProviderView, model: string) {
    window.localStorage.setItem(`${PROVIDER_TEST_MODEL_KEY}${provider.id}`, model);
    const startedAt = Date.now();
    setTestDialog({ provider, model, status: 'loading', startedAt, elapsedSeconds: 0 });
    void api.testModelProvider(workspaceSlug, provider.id, { model, modelParameters: testParameters }).then((result) => {
      setTestDialog((current) => current?.provider.id === provider.id ? { provider, model, status: 'success', result, elapsedSeconds: Math.floor((Date.now() - startedAt) / 1_000) } : current);
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : '提供商测试失败。';
      const requestLogId = error instanceof Error && 'requestLogId' in error && typeof error.requestLogId === 'string' ? error.requestLogId : undefined;
      const testInput = provider.protocol === 'typesafe/systemone'
        ? error instanceof ApiError && error.testInput ? error.testInput : SYSTEM_ONE_TEST_INPUT
        : undefined;
      setTestDialog((current) => current?.provider.id === provider.id ? { provider, model, status: 'error', message, requestLogId, testInput, elapsedSeconds: Math.floor((Date.now() - startedAt) / 1_000) } : current);
    });
  }

  function runProviderTest() {
    if (!testDialog || !testDialog.model || !testParametersValid || testDialog.status === 'loading') return;
    startProviderTest(testDialog.provider, testDialog.model);
  }

  return (
    <div className="mx-auto w-full max-w-[1440px] px-4 py-6 md:px-6 md:py-8">
      <WorkspaceChrome crumbs={[{ label: '模型提供商' }]} />
      <div className="space-y-6">
        <GatewayPanel providers={modelProviders} />
        <SubscriptionAccounts />
        <section aria-labelledby="provider-list-title" className="space-y-3">
          <h2 id="provider-list-title" className="text-sm font-semibold">提供商列表</h2>
          <CollectionToolbar
            search={search}
            onSearchChange={setSearch}
            placeholder="搜索提供商"
            actions={<Button onClick={openCreate}><Plus aria-hidden="true" />创建提供商</Button>}
          />
          {isLoading ? (
            <CollectionLoading label="正在加载提供商..." rows={4} columns={columns} headerClassName={providerColumns} rowClassName={providerColumns} />
          ) : isError ? (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-surface p-4">
              <p className="text-sm text-danger" role="alert">无法加载提供商。</p>
              <Button type="button" size="compact" variant="secondary" onClick={() => void refetch()}>重试</Button>
            </div>
          ) : items.length === 0 ? (
            <p className="rounded-xl border border-border bg-surface px-4 py-8 text-center text-sm text-muted-foreground">
              {modelProviders.length ? '没有匹配的提供商' : '还没有提供商'}
            </p>
          ) : (
            <CollectionTable>
              <CollectionHeader className={`${providerColumns} [&>span:last-child]:text-right`} columns={columns} />
              {items.map((provider) => {
                const subscription = provider.protocol === 'cli/responses';
                const models = formatList(provider.models);
                return (
                  <CollectionRow key={provider.id} className={`grid-cols-[minmax(0,1fr)_auto] ${providerColumns}`}>
                    <button type="button" onClick={() => openProviderActivity(provider)} aria-label={`查看 ${provider.name} 的表现和请求`} className="flex min-w-0 items-center gap-2 rounded-sm text-left font-medium hover:text-brand-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45">
                      <KeyRound className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 truncate">
                        <span className="block truncate">{provider.name}</span>
                        <span className="block truncate text-xs font-normal text-muted-foreground">{provider.protocol}</span>
                      </span>
                    </button>
                    <div className="justify-self-end md:justify-self-start">
                      {provider.status === 'connected' ? <span className="whitespace-nowrap text-xs text-muted-foreground">已配置</span> : <StatusBadge status={provider.status} />}
                    </div>
                    <span className="min-w-0 truncate text-[13px] text-muted-foreground" title={models || undefined}>{models || '暂无已配置模型。'}</span>
                    <div className="flex items-center justify-end gap-1">
                      <Button type="button" variant="ghost" size="compact" onClick={() => openProviderTest(provider)} disabled={!provider.models.length}>
                        测试连接
                      </Button>
                      {subscription ? (
                        <Button type="button" variant="secondary" size="compact" onClick={() => document.getElementById(`subscription-${provider.name}`)?.focus()}>管理账号</Button>
                      ) : (
                        <Button type="button" variant="secondary" size="compact" onClick={() => openEdit(provider)}>编辑</Button>
                      )}
                    </div>
                  </CollectionRow>
                );
              })}
            </CollectionTable>
          )}
        </section>
      </div>

      <Dialog open={Boolean(providerActivity)} onOpenChange={(open) => !open && setProviderActivity(null)}>
        <DialogContent className="max-h-[90vh] max-w-6xl overflow-y-auto">
          <DialogHeader>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <DialogTitle>{providerActivity?.provider.name}</DialogTitle>
                <DialogDescription>{providerActivity?.provider.protocol} · 最近 24 小时</DialogDescription>
              </div>
              {providerActivity ? <div className="flex items-center gap-2">{providerActivity.provider.status === 'connected' ? <span className="text-xs text-muted-foreground">已配置</span> : <StatusBadge status={providerActivity.provider.status} />}{providerActivity.provider.protocol !== 'cli/responses' ? <Button type="button" variant="secondary" size="compact" onClick={() => { const provider = providerActivity.provider; setProviderActivity(null); openEdit(provider); }}>编辑</Button> : null}</div> : null}
            </div>
          </DialogHeader>
          {providerActivity ? <>
            {providerActivity.provider.models.length ? <div className="flex flex-wrap gap-1.5" aria-label="模型">
              {providerActivity.provider.models.map((model) => <span key={model} className="max-w-full truncate rounded-md border border-border bg-surface-subtle px-2 py-1 font-mono text-xs">{model}</span>)}
            </div> : null}
            <Tabs value={providerActivityTab} onValueChange={(value) => { if (value === 'statistics' || value === 'requests') setProviderActivityTab(value); }}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <TabsList variant="segmented">
                  <TabsTrigger variant="segmented" value="statistics"><BarChart3 className="size-4" aria-hidden="true" />统计</TabsTrigger>
                  <TabsTrigger variant="segmented" value="requests"><ScrollText className="size-4" aria-hidden="true" />请求</TabsTrigger>
                </TabsList>
                <Button type="button" variant="ghost" size="compact" onClick={() => {
                  const activity = providerActivity;
                  setProviderActivity(null);
                  void navigate({ to: '/logs', search: { tab: 'statistics', from: activity.from, to: activity.to, provider: activity.provider.name, model: activity.model } });
                }}>在日志中查看</Button>
              </div>
              <TabsContent value="statistics">
                <GatewayStatistics
                  from={providerActivity.from}
                  to={providerActivity.to}
                  filters={{ provider: providerActivity.provider.name }}
                  onViewRequests={(_, model) => { setProviderActivity((current) => current ? { ...current, model } : current); setProviderActivityTab('requests'); }}
                />
              </TabsContent>
              <TabsContent value="requests">
                <GatewayRequestLogs
                  from={providerActivity.from}
                  to={providerActivity.to}
                  providers={[providerActivity.provider]}
                  filters={{ provider: providerActivity.provider.name, model: providerActivity.model, statusClass: providerActivity.statusClass }}
                  onFiltersChange={(next: RequestLogFilters) => setProviderActivity((current) => current ? { ...current, model: next.model, statusClass: next.statusClass } : current)}
                  lockProvider
                />
              </TabsContent>
            </Tabs>
          </> : null}
        </DialogContent>
      </Dialog>

      {dialog ? (
        <ProviderEditor
          provider={dialog.mode === 'edit' ? dialog.provider : undefined}
          workspaceSlug={workspaceSlug}
          open={!deleteProvider}
          onClose={closeProviderDialog}
          onSaved={providerSaved}
          onDelete={dialog.mode === 'edit' ? () => { setDeleteError(''); setDeleteProvider(dialog.provider); } : undefined}
        />
      ) : null}

      <Dialog open={Boolean(testDialog)} onOpenChange={(open) => !open && setTestDialog(null)}>
        <DialogContent className="max-w-xl" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{`测试 ${testDialog?.provider.name}`}</DialogTitle>
          </DialogHeader>
          <Field label="模型" htmlFor="provider-test-model">
            <Select value={testDialog?.model ?? ''} onValueChange={selectTestModel} disabled={testDialog?.status === 'loading'}>
              <SelectTrigger id="provider-test-model"><SelectValue placeholder="请选择模型" /></SelectTrigger>
              <SelectContent>{testDialog?.provider.models.map((model) => <SelectItem key={model} value={model}>{model}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
          {testDialog ? <ModelParametersFields key={`${testDialog.provider.id}:${testDialog.model}`} value={testParameters} onChange={setTestParameters} onValidityChange={setTestParametersValid} protocol={testDialog.provider.protocol} disabled={testDialog.status === 'loading'} /> : null}
          {testDialog && testDialog.status !== 'idle' ? testDialog.provider.protocol === 'typesafe/systemone' ? <div className="flex min-h-52 flex-col gap-4 py-2">
            <div className="rounded-md border border-border bg-surface-subtle px-4 py-3 text-sm">
              <p className="text-xs font-medium text-muted-foreground">System One 输入</p>
              <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">{formatTestValue(testDialog.status === 'success' && testDialog.result.protocol === 'typesafe/systemone' ? testDialog.result.input : testDialog.status === 'error' && testDialog.testInput ? testDialog.testInput : SYSTEM_ONE_TEST_INPUT)}</pre>
            </div>
            <div className="rounded-md border border-border bg-surface-subtle px-4 py-3 text-sm">
              <p className="text-xs font-medium text-muted-foreground">System One 输出</p>
              {testDialog.status === 'loading' ? (
                <div className="mt-3 flex items-center gap-2 text-muted-foreground"><LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /><span className="sr-only">正在等待模型回复。</span><span aria-hidden="true" className="tabular-nums">{`正在等待模型回复 · ${testDialog.elapsedSeconds} 秒`}</span></div>
              ) : testDialog.status === 'success' ? (
                <div aria-live="polite"><pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">{formatTestValue(testDialog.result.protocol === 'typesafe/systemone' ? testDialog.result.output : {})}</pre><p className="mt-3 border-t border-border pt-2 text-xs tabular-nums text-muted-foreground">{`耗时：${testDialog.elapsedSeconds} 秒`}</p></div>
                ) : (
                  <><p role="alert" className="mt-3 break-words text-danger">{testDialog.message}</p>{testDialog.requestLogId ? <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-2"><Button type="button" variant="ghost" size="compact" onClick={() => { const provider = testDialog.provider.name; const model = testDialog.model; const requestLogId = testDialog.requestLogId; setTestDialog(null); void navigate({ to: '/logs', search: { tab: 'requests', range: '24h', provider, model, requestLogId } }); }}>查看请求日志</Button></div> : null}<p className="mt-3 border-t border-border pt-2 text-xs tabular-nums text-muted-foreground">{`耗时：${testDialog.elapsedSeconds} 秒`}</p></>
              )}
            </div>
          </div> : <div className="flex min-h-52 flex-col gap-5 py-2">
            <div className="flex justify-end">
              <div className="wl-enter max-w-[80%] rounded-2xl rounded-br-md bg-brand-subtle px-4 py-3 text-sm text-foreground">
                <p className="sr-only">测试消息</p>
                <p className="whitespace-pre-wrap">{testDialog.status === 'success' && testDialog.result.protocol !== 'typesafe/systemone' ? testDialog.result.prompt : CHAT_PROVIDER_TEST_PROMPT}</p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <div className="flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-brand shadow-xs" aria-hidden="true"><Bot className="size-4" /></div>
              <div className="wl-enter min-w-0 flex-1 rounded-2xl rounded-tl-md border border-border bg-surface-subtle px-4 py-3 text-sm">
                <p className="sr-only">模型回复</p>
                {testDialog.status === 'loading' ? (
                  <div className="flex items-center gap-2 text-muted-foreground"><LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /><span className="sr-only">正在等待模型回复。</span><span aria-hidden="true" className="tabular-nums">{`正在等待模型回复 · ${testDialog.elapsedSeconds} 秒`}</span></div>
                ) : testDialog.status === 'success' ? (
                  <div aria-live="polite"><p className="whitespace-pre-wrap break-words">{testDialog.result.protocol === 'typesafe/systemone' ? '' : testDialog.result.response}</p><p className="mt-3 border-t border-border pt-2 text-xs tabular-nums text-muted-foreground">{`耗时：${testDialog.elapsedSeconds} 秒`}</p></div>
                ) : (
                  <><p role="alert" className="break-words text-danger">{testDialog.message}</p>{testDialog.requestLogId ? <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-2"><Button type="button" variant="ghost" size="compact" onClick={() => { const provider = testDialog.provider.name; const model = testDialog.model; const requestLogId = testDialog.requestLogId; setTestDialog(null); void navigate({ to: '/logs', search: { tab: 'requests', range: '24h', provider, model, requestLogId } }); }}>查看请求日志</Button></div> : null}<p className="mt-3 border-t border-border pt-2 text-xs tabular-nums text-muted-foreground">{`耗时：${testDialog.elapsedSeconds} 秒`}</p></>
                )}
              </div>
            </div>
          </div> : null}
          <DialogFooter><Button variant="secondary" onClick={() => setTestDialog(null)}>关闭</Button><Button onClick={runProviderTest} disabled={!testDialog?.model || !testParametersValid || testDialog?.status === 'loading'}>{testDialog?.status === 'loading' ? <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> : null}运行测试</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteProvider)}
        onOpenChange={(nextOpen) => { if (!nextOpen) { setDeleteProvider(null); setDeleteError(''); } }}
        title={`删除 ${deleteProvider?.name}？`}
        description="此提供商的模型和凭据将从 WorkLite 移除。"
        confirmLabel="删除提供商"
        cancelLabel="取消"
        busyLabel="删除提供商"
        error={deleteError}
        busy={deleteBusy}
        onConfirm={() => void removeProvider()}
      />
    </div>
  );
}

function GatewayPanel({ providers }: { providers: ModelProviderView[] }) {
  const { data: gateway } = useGatewayQuery();
  const status = gateway?.status ?? 'starting';
  const running = status === 'running';
  const remote = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const publicBaseUrl = `${typeof window === 'undefined' ? '' : window.location.origin}/api/gateway/v1`;
  const namespacedModels = providers.flatMap((provider) => provider.models.map((model) => `${provider.name}/${model}`));
  const exampleModel = namespacedModels[0] ?? '<providerName>/<modelId>';
  const configExample = JSON.stringify({ base_url: publicBaseUrl, api_key: remote ? '<gateway-api-key>' : 'not-required', model: exampleModel }, null, 2);
  async function copyValue(value: string) { if (!navigator.clipboard) return; await navigator.clipboard.writeText(value); toast.success('已复制'); }
  return <section aria-labelledby="gateway-title" className="w-full rounded-xl border border-border bg-surface p-4 shadow-xs">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="gateway-title" className="text-sm font-semibold">WorkLite Gateway</h2>
        <StatusBadge status={running ? 'gateway_running' : status} />
      </div>
      <Button render={<Link to="/model-providers/claude-code" />} variant="secondary" size="compact">
        本机 Claude Code 代理
      </Button>
    </div>
    <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
      <span>Gateway 端口 <code className="font-mono text-foreground">{gateway?.port ?? 23392}</code></span>
      <span className="font-mono">{gateway ? `http://${gateway.host}:${gateway.port}` : '正在加载 Gateway 状态...'}</span>
    </div>
    {gateway?.error ? <p className="text-[13px] text-danger" role="alert">{gateway.error}</p> : null}
    {remote ? <GatewayKeys /> : null}
    <details className="group mt-4 border-t border-border pt-3">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-sm font-semibold marker:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40">
        在其他代理中使用此 Gateway
        <ChevronDown className="size-4 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <GatewayCodeBlock label="Base URL" value={publicBaseUrl} copyLabel="复制 Gateway Base URL" onCopy={copyValue} />
        <GatewayCodeBlock label="连接示例" value={configExample} copyLabel="复制示例" onCopy={copyValue} />
      </div>
    </details>
  </section>;
}
function GatewayCodeBlock({ label, value, copyLabel, onCopy }: { label: string; value: string; copyLabel: string; onCopy: (value: string) => void }) {
  return <div className="rounded-md border border-border bg-background p-3"><div className="flex items-center justify-between gap-3"><p className="text-xs font-medium text-muted-foreground">{label}</p><Button variant="ghost" size="icon" aria-label={copyLabel} onClick={() => void onCopy(value)}><Copy className="size-4" /></Button></div><pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-foreground">{value}</pre></div>;
}
