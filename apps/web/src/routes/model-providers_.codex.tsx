import type { CodexAccountUsageSnapshot, CodexAuthStatus, CodexRateLimitWindow } from '@worklite/contracts';
import { createFileRoute } from '@tanstack/react-router';
import { LoaderCircle, LogIn, RefreshCw, Trash2, Upload } from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { useCodexAccountUsagesQuery, useCodexAuthQuery } from '@/api/queries';
import { EmptyState } from '@/components/empty-state';
import { useLocale } from '@/components/locale-provider';
import { PageContainer, PageHeading } from '@/components/page-heading';
import { ProviderNavigation } from '@/components/provider-navigation';
import { StatusBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { WorkspaceChrome } from '@/components/workspace/workspace-chrome';
import { formatDateTime } from '@/i18n/format';
import type { AppLocale } from '@/i18n/locale';
import { queryClient } from '@/lib/query-client';

export const Route = createFileRoute('/model-providers_/codex')({ component: CodexAccountsPage });

function CodexAccountsPage() {
  const { t } = useTranslation(['settings', 'common']);
  const { locale } = useLocale();
  const codexAuthQuery = useCodexAuthQuery();
  const codexUsageQuery = useCodexAccountUsagesQuery(true);
  const [codexAuthBusy, setCodexAuthBusy] = useState(false);
  const [busyCodexAccountIds, setBusyCodexAccountIds] = useState<Set<string>>(() => new Set());
  const [codexAccountErrors, setCodexAccountErrors] = useState<Record<string, string>>({});
  const codexImportRef = useRef<HTMLInputElement>(null);

  const codexAccountState = codexAuthQuery.data?.accounts.map((account) => `${account.id}:${account.enabled}`).join('|') ?? '';

  useEffect(() => {
    if (codexAuthQuery.data?.status === 'connected' || codexAuthQuery.data?.status === 'disconnected' || codexAuthQuery.data?.status === 'error') {
      void queryClient.invalidateQueries({ queryKey: ['model-providers'] }).catch(() => undefined);
      void queryClient.invalidateQueries({ queryKey: ['codex-account-usages'] }).catch(() => undefined);
    }
  }, [codexAuthQuery.data?.status, codexAccountState]);

  async function startCodexAuth() {
    setCodexAuthBusy(true);
    const popup = window.open('about:blank', 'worklite-codex-login', 'popup,width=520,height=720');
    try {
      const result = await api.startCodexLogin();
      if (popup) popup.location.href = result.authorizationUrl;
      else window.location.assign(result.authorizationUrl);
      toast.success(t('providers.gateway.codex.loginStarted'));
    } catch (error) {
      popup?.close();
      toast.error(error instanceof Error ? error.message : t('providers.gateway.codex.loginFailed'));
    } finally {
      setCodexAuthBusy(false);
    }
  }

  async function importCodexAccounts(file: File) {
    setCodexAuthBusy(true);
    try {
      const document: unknown = JSON.parse(await file.text());
      await api.importCodexAccounts(document);
      await codexAuthQuery.refetch();
      await codexUsageQuery.refetch();
      await queryClient.invalidateQueries({ queryKey: ['model-providers'] });
      toast.success(t('providers.gateway.codex.imported'));
    } catch (error) { toast.error(error instanceof Error ? error.message : t('providers.gateway.codex.importFailed')); }
    finally { setCodexAuthBusy(false); if (codexImportRef.current) codexImportRef.current.value = ''; }
  }

  async function setCodexAccountEnabled(accountId: string, enabled: boolean) {
    setBusyCodexAccountIds((current) => new Set(current).add(accountId));
    setCodexAccountErrors((current) => ({ ...current, [accountId]: '' }));
    try { await api.updateCodexAccount(accountId, enabled); await codexAuthQuery.refetch(); await codexUsageQuery.refetch(); await queryClient.invalidateQueries({ queryKey: ['model-providers'] }); }
    catch (error) { setCodexAccountErrors((current) => ({ ...current, [accountId]: error instanceof Error ? error.message : t('providers.gateway.codex.updateFailed') })); }
    finally { setBusyCodexAccountIds((current) => { const next = new Set(current); next.delete(accountId); return next; }); }
  }

  async function refreshCodexAccount(accountId: string) {
    setBusyCodexAccountIds((current) => new Set(current).add(accountId));
    setCodexAccountErrors((current) => ({ ...current, [accountId]: '' }));
    try { await api.refreshCodexAccount(accountId); await codexAuthQuery.refetch(); await codexUsageQuery.refetch(); toast.success(t('providers.gateway.codex.refreshed')); }
    catch (error) { setCodexAccountErrors((current) => ({ ...current, [accountId]: error instanceof Error ? error.message : t('providers.gateway.codex.refreshFailed') })); }
    finally { setBusyCodexAccountIds((current) => { const next = new Set(current); next.delete(accountId); return next; }); }
  }

  async function deleteCodexAccount(accountId: string) {
    setBusyCodexAccountIds((current) => new Set(current).add(accountId));
    setCodexAccountErrors((current) => ({ ...current, [accountId]: '' }));
    try { await api.deleteCodexAccount(accountId); await codexAuthQuery.refetch(); await codexUsageQuery.refetch(); await queryClient.invalidateQueries({ queryKey: ['model-providers'] }); toast.success(t('providers.gateway.codex.removed')); }
    catch (error) { setCodexAccountErrors((current) => ({ ...current, [accountId]: error instanceof Error ? error.message : t('providers.gateway.codex.removeFailed') })); }
    finally { setBusyCodexAccountIds((current) => { const next = new Set(current); next.delete(accountId); return next; }); }
  }


  return (
    <PageContainer>
      <WorkspaceChrome crumbs={[{ label: t('providers.title'), to: '/model-providers' }, { label: t('providers.codexPool.title') }]} />
      <ProviderNavigation />
      <PageHeading title={t('providers.codexPool.title')} description={t('providers.codexPool.description')} />
      <CodexAccountPool auth={codexAuthQuery.data} usage={codexUsageQuery.data} usageLoading={codexUsageQuery.isLoading} usageError={codexUsageQuery.isError} authBusy={codexAuthBusy} busyAccountIds={busyCodexAccountIds} accountErrors={codexAccountErrors} onLogin={() => void startCodexAuth()} importRef={codexImportRef} onImport={(file) => void importCodexAccounts(file)} onToggleAccount={(accountId, enabled) => void setCodexAccountEnabled(accountId, enabled)} onRefreshAccount={(accountId) => void refreshCodexAccount(accountId)} onDeleteAccount={(accountId) => void deleteCodexAccount(accountId)} locale={locale} t={(key) => t(key as never)} />
    </PageContainer>
  );
}

type CodexAccountPoolProps = {
  auth?: CodexAuthStatus;
  usage?: CodexAccountUsageSnapshot;
  usageLoading: boolean;
  usageError: boolean;
  authBusy: boolean;
  busyAccountIds: Set<string>;
  accountErrors: Record<string, string>;
  onLogin: () => void;
  importRef: RefObject<HTMLInputElement | null>;
  onImport: (file: File) => void;
  onToggleAccount: (accountId: string, enabled: boolean) => void;
  onRefreshAccount: (accountId: string) => void;
  onDeleteAccount: (accountId: string) => void;
  locale: AppLocale;
  t: (key: string, options?: Record<string, unknown>) => string;
};

function CodexAccountPool({ auth, usage, usageLoading, usageError, authBusy, busyAccountIds, accountErrors, onLogin, importRef, onImport, onToggleAccount, onRefreshAccount, onDeleteAccount, locale, t }: CodexAccountPoolProps) {
  const usageByAccountId = new Map((usage?.accounts ?? []).map((item) => [item.accountId, item]));
  const accounts = auth?.accounts ?? [];
  const enabledAccounts = accounts.filter((account) => account.enabled).length;
  const authStatus = auth?.status === 'connected' ? 'connected' : auth?.status === 'login_pending' ? 'pending' : auth?.status === 'error' ? 'invalid' : 'unconfigured';
  return <section className="space-y-5" aria-label={t('providers.codexPool.title')}>
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div><div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-muted-foreground">
        <StatusBadge status={authStatus} />
        <span>{t('providers.codexPool.authMethod')}: {auth?.authMethod === 'oauth' ? t('providers.codexPool.oauth') : auth?.authMethod === 'environment' ? t('providers.codexPool.environment') : t('common:empty.dash')}</span>
        <span>{t('providers.codexPool.enabledAccounts', { enabled: enabledAccounts, total: accounts.length })}</span>
      </div></div>
      <div className="flex flex-wrap gap-2">
        <Button size="compact" onClick={onLogin} disabled={authBusy}><LogIn className="size-4" />{auth?.status === 'login_pending' ? t('providers.gateway.codex.loginPending') : t('providers.gateway.codex.addAccount')}</Button>
        <input ref={importRef} className="sr-only" type="file" accept="application/json,.json" onChange={(event) => { const file = event.target.files?.[0]; if (file) onImport(file); }} />
        <Button variant="secondary" size="compact" onClick={() => importRef.current?.click()} disabled={authBusy}><Upload className="size-4" />{t('providers.gateway.codex.import')}</Button>
      </div>
    </div>
    {auth?.error ? <p className="text-[13px] text-danger" role="alert">{auth.error}</p> : null}
    {usageError ? <p className="text-[13px] text-danger" role="alert">{t('providers.codexPool.usageError')}</p> : null}
    {usageLoading && accounts.length > 0 ? <p className="text-sm text-muted-foreground" role="status">{t('providers.codexPool.loading')}</p> : null}
    {accounts.length === 0 ? <EmptyState title={t('providers.codexPool.emptyTitle')} description={t('providers.codexPool.emptyDescription')} /> : <div className="grid gap-4 xl:grid-cols-2">
      {accounts.map((account) => {
        const accountUsage = usageByAccountId.get(account.id);
        return <CodexAccountCard key={account.id} account={account} usage={accountUsage} authBusy={authBusy} accountBusy={busyAccountIds.has(account.id)} actionError={accountErrors[account.id]} locale={locale} t={t} onToggle={onToggleAccount} onRefresh={onRefreshAccount} onDelete={onDeleteAccount} />;
      })}
    </div>}
    {usage?.fetchedAt ? <p className="text-xs text-muted-foreground">{t('providers.codexPool.fetchedAt')}: {formatDateTime(usage.fetchedAt, locale)}</p> : null}
  </section>;
}

function CodexAccountCard({ account, usage, authBusy, accountBusy, actionError, locale, t, onToggle, onRefresh, onDelete }: { account: CodexAuthStatus['accounts'][number]; usage?: CodexAccountUsageSnapshot['accounts'][number]; authBusy: boolean; accountBusy: boolean; actionError?: string; locale: AppLocale; t: (key: string, options?: Record<string, unknown>) => string; onToggle: (accountId: string, enabled: boolean) => void; onRefresh: (accountId: string) => void; onDelete: (accountId: string) => void }) {
  const status = usage?.status ?? account.status;
  const statusBadge = status === 'disabled' ? 'disabled' : status === 'expired' ? 'invalid' : status === 'error' ? 'error' : status === 'unavailable' ? 'missing' : status === 'connected' ? 'connected' : 'unconfigured';
  const accountLabel = account.email || account.name;
  const identity = account.accountId || account.id;
  return <article className="rounded-xl border border-border bg-surface p-4 shadow-xs">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0"><p className="truncate text-sm font-semibold">{accountLabel}</p><p className="mt-1 break-all font-mono text-xs text-muted-foreground">{t('providers.codexPool.accountId')}: {maskAccountId(identity)}</p></div>
      <StatusBadge status={statusBadge} />
    </div>
    <div className="mt-4 grid gap-3 text-[13px] sm:grid-cols-2 lg:grid-cols-4">
      <Detail label={t('providers.codexPool.plan')} value={account.planType || usage?.planType || t('providers.gateway.codex.unknownPlan')} />
      <Detail label={t('providers.gateway.codex.concurrency')} value={String(account.concurrency)} />
      <Detail label={t('providers.gateway.codex.priority')} value={String(account.priority)} />
      <Detail label={t('providers.codexPool.expiresAt')} value={account.expiresAt ? formatDateTime(account.expiresAt, locale) : t('providers.codexPool.quotaUnavailable')} />
    </div>
    {account.error ? <p className="mt-3 text-xs text-danger" role="alert">{account.error}</p> : null}
    {usage?.error ? <p className="mt-3 text-xs text-danger" role="alert">{usage.error}</p> : null}
    {actionError ? <p className="mt-3 text-xs text-danger" role="alert">{actionError}</p> : null}
    <div className="mt-4 grid gap-3 sm:grid-cols-2">
      <CodexQuotaWindow title={t('providers.codexPool.primary')} window={usage?.primary ?? null} locale={locale} t={t} />
      <CodexQuotaWindow title={t('providers.codexPool.secondary')} window={usage?.secondary ?? null} locale={locale} t={t} />
    </div>
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
      <div className="flex items-center gap-2"><span className="text-xs text-muted-foreground">{accountBusy ? t('providers.gateway.codex.updating') : account.enabled ? t('providers.gateway.codex.enabled') : t('providers.gateway.codex.disabled')}</span><Switch checked={account.enabled} disabled={authBusy || accountBusy} aria-label={`${account.enabled ? t('providers.gateway.codex.disable') : t('providers.gateway.codex.enable')} ${accountLabel}`} onCheckedChange={(enabled) => onToggle(account.id, enabled)} /></div>
      <div className="flex items-center gap-1"><Button variant="ghost" size="icon" aria-label={`${t('providers.gateway.codex.refresh')} ${accountLabel}`} onClick={() => onRefresh(account.id)} disabled={authBusy || accountBusy || !account.enabled}>{accountBusy ? <LoaderCircle className="size-4 motion-safe:animate-spin" /> : <RefreshCw className="size-4" />}</Button><Button variant="ghost" size="icon" aria-label={`${t('providers.gateway.codex.remove')} ${accountLabel}`} onClick={() => onDelete(account.id)} disabled={authBusy || accountBusy}><Trash2 className="size-4" /></Button></div>
    </div>
    {usage?.fetchedAt ? <p className="mt-2 text-right text-xs text-muted-foreground">{t('providers.codexPool.fetchedAt')}: {formatDateTime(usage.fetchedAt, locale)}</p> : null}
  </article>;
}

function CodexQuotaWindow({ title, window, locale, t }: { title: string; window: CodexRateLimitWindow | null; locale: AppLocale; t: (key: string, options?: Record<string, unknown>) => string }) {
  if (!window) return <div className="rounded-md border border-border bg-surface-subtle p-3"><p className="text-xs font-medium text-muted-foreground">{title}</p><p className="mt-2 text-xs text-muted-foreground">{t('providers.codexPool.quotaUnavailable')}</p></div>;
  const used = Math.min(100, Math.max(0, Math.round(window.usedPercent)));
  const remaining = 100 - used;
  return <div className="rounded-md border border-border bg-surface-subtle p-3">
    <div className="flex items-center justify-between gap-3"><p className="text-xs font-medium text-muted-foreground">{title}</p><span className="text-xs font-semibold tabular-nums">{remaining}% {t('providers.codexPool.remaining')}</span></div>
    <div className="mt-2 h-2 overflow-hidden rounded-full bg-border" role="progressbar" aria-label={`${title} ${t('providers.codexPool.remaining')}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining}><div className="h-full rounded-full bg-brand transition-[width] motion-reduce:transition-none" style={{ width: `${remaining}%` }} /></div>
    <div className="mt-2 flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground"><span>{used}% {t('providers.codexPool.used')}</span><span>{t('providers.codexPool.resets')}: {formatDateTime(window.resetsAt, locale)}</span></div>
  </div>;
}

function maskAccountId(value: string): string {
  if (value.length <= 8) return value;
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function Detail({ label, value }: { label: string; value: string }) {
  return <div><p className="text-xs font-medium text-muted-foreground">{label}</p><p className="mt-1 break-words font-mono text-xs">{value}</p></div>;
}
