import {
  SUBSCRIPTION_PROVIDERS, type SubscriptionSignIn, type SubscriptionAccount,
  type SubscriptionAction, type SubscriptionProvider, type SubscriptionSignInMethod,
} from '@worklite/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, ExternalLink, LoaderCircle, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ApiError, api } from '@/api/client';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';

const accountKey = ['subscription-accounts'] as const;

type SignIn = { provider: SubscriptionProvider; method: SubscriptionSignInMethod; view?: SubscriptionSignIn };
type AccountAction = { id: string; action: SubscriptionAction };
type AccountError = AccountAction & { message: string };

const signInExpired = (error: unknown) => error instanceof ApiError && error.status === 404;

export function SubscriptionAccounts() {
  const { t } = useTranslation(['settings', 'common']);
  const cache = useQueryClient();
  const [session, setSession] = useState<SignIn>();
  const [authorizationCode, setAuthorizationCode] = useState('');
  const [signInBusy, setSignInBusy] = useState(false);
  const [signInError, setSignInError] = useState('');
  const [removing, setRemoving] = useState<SubscriptionAccount>();
  const [accountAction, setAccountAction] = useState<AccountAction>();
  const [accountError, setAccountError] = useState<AccountError>();
  const accounts = useQuery({ queryKey: accountKey, queryFn: api.subscriptionAccounts, refetchOnMount: 'always' });
  const signIn = session?.view;
  const progress = useQuery({
    queryKey: ['subscription-sign-in', signIn?.id],
    queryFn: () => api.subscriptionSignIn(signIn!.id),
    initialData: signIn,
    enabled: Boolean(signIn),
    refetchInterval: (query) => query.state.data?.state === 'waiting' && !signInExpired(query.state.error) ? 1_000 : false,
    retry: false,
  });
  const current = progress.data ?? signIn;
  const waiting = current?.state === 'waiting' && !signInExpired(progress.error);

  useEffect(() => {
    if (current?.state !== 'done') return;
    void cache.invalidateQueries({ queryKey: accountKey });
    void cache.invalidateQueries({ queryKey: ['model-providers'] });
  }, [cache, current?.id, current?.state]);

  async function runSignIn(action: () => Promise<void>) {
    if (signInBusy) return;
    setSignInBusy(true);
    setSignInError('');
    try { await action(); }
    catch (error) { setSignInError(error instanceof Error ? error.message : t('providers.subscriptions.actionError')); }
    finally { setSignInBusy(false); }
  }

  function connect(provider: SubscriptionProvider, method: SubscriptionSignInMethod) {
    setSession({ provider, method });
    setAuthorizationCode('');
    void runSignIn(async () => {
      const view = await api.startSubscriptionSignIn(provider, method);
      setSession({ provider, method, view });
    });
  }

  async function changeAccount(account: SubscriptionAccount, action: SubscriptionAction) {
    if (accountAction) return;
    setAccountAction({ id: account.id, action });
    setAccountError(undefined);
    try {
      await api.subscriptionAccountAction(account.id, action);
      await Promise.all([
        cache.invalidateQueries({ queryKey: accountKey }),
        cache.invalidateQueries({ queryKey: ['model-providers'] }),
      ]);
      setRemoving(undefined);
    } catch (error) {
      setAccountError({ id: account.id, action, message: error instanceof Error ? error.message : t('providers.subscriptions.actionError') });
    } finally {
      setAccountAction(undefined);
    }
  }

  async function copyCode(code: string | undefined) {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      toast.success(t('common:copy.copied'));
    } catch {
      toast.error(t('providers.subscriptions.copyFailed'));
    }
  }

  const signInMessage = current?.errorCode
    ? t(`providers.subscriptions.errors.${current.errorCode}`, { command: session?.provider === 'codex' ? 'codex login' : 'agy' })
    : current?.error;
  const cliSignIn = session?.method === 'cli';
  const signInPanel = current ? (
    <div className="space-y-3 rounded-md bg-surface-subtle p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span role="status" className={current.state === 'failed' || signInExpired(progress.error) ? 'text-sm text-danger' : 'text-sm text-muted-foreground'}>
          {signInExpired(progress.error) ? t('providers.subscriptions.expired')
            : signInMessage || t(current.state === 'waiting' && cliSignIn ? 'providers.subscriptions.checkingCli' : `providers.subscriptions.signIn.${current.state}`)}
        </span>
        {waiting ? (
          <Button type="button" size="compact" variant="ghost" disabled={signInBusy} onClick={() => void runSignIn(async () => {
            await api.cancelSubscriptionSignIn(current.id);
            setSession(undefined);
            setAuthorizationCode('');
          })}>{t('common:actions.cancel')}</Button>
        ) : (
          <Button type="button" size="compact" variant="ghost" onClick={() => { setSession(undefined); setSignInError(''); }}>{t('common:actions.close')}</Button>
        )}
      </div>
      {waiting && (current.url || current.code) ? (
        <div className="flex flex-wrap items-center gap-2">
          {current.url ? (
            <Button asChild size="compact" variant="secondary">
              <a href={current.url} target="_blank" rel="noopener noreferrer">{t('providers.subscriptions.authorize')}<ExternalLink aria-hidden="true" /></a>
            </Button>
          ) : null}
          {current.code ? (
            <div className="inline-flex items-center gap-1 rounded-md bg-surface-subtle pl-2 text-sm">
              <span className="text-xs text-muted-foreground">{t('providers.subscriptions.deviceCode')}</span>
              <code className="select-all font-mono">{current.code}</code>
              <Button type="button" size="icon-compact" variant="ghost" aria-label={t('providers.subscriptions.copyCode')} onClick={() => void copyCode(current.code)}><Copy aria-hidden="true" /></Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {waiting && current.paste === 'code' ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          const code = authorizationCode.trim();
          if (!code) return;
          void runSignIn(async () => {
            await api.completeSubscriptionSignIn(current.id, code);
            setAuthorizationCode('');
            await progress.refetch();
          });
        }}>
          <Field label={t('providers.subscriptions.authorizationCode')} htmlFor="subscription-code" className="min-w-40 flex-1">
            <Input id="subscription-code" autoComplete="off" value={authorizationCode} onChange={(event) => setAuthorizationCode(event.target.value)} disabled={signInBusy} />
          </Field>
          <Button type="submit" disabled={signInBusy || !authorizationCode.trim()}>{t('providers.subscriptions.submit')}</Button>
        </form>
      ) : null}
      {progress.isError && !signInExpired(progress.error) ? <p className="text-sm text-danger" role="alert">{progress.error.message}</p> : null}
    </div>
  ) : null;

  return (
    <section aria-labelledby="subscription-accounts-title" className="space-y-3">
      <h2 id="subscription-accounts-title" className="text-sm font-semibold">{t('providers.subscriptions.title')}</h2>
      {accounts.isPending ? (
        <p className="text-sm text-muted-foreground" role="status">{t('providers.subscriptions.loading')}</p>
      ) : accounts.isError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-danger" role="alert">{accounts.error.message}</p>
          <Button type="button" size="compact" variant="secondary" onClick={() => void accounts.refetch()} disabled={accounts.isFetching}>{t('common:actions.retry')}</Button>
        </div>
      ) : null}
      {SUBSCRIPTION_PROVIDERS.map((provider) => {
        const group = (accounts.data ?? []).filter((account) => account.provider === provider);
        const label = t(`providers.subscriptions.services.${provider}`);
        return (
          <section key={provider} id={`subscription-${provider}`} aria-labelledby={`subscription-${provider}-title`} tabIndex={-1}
            className="space-y-3 rounded-xl border border-border bg-surface p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id={`subscription-${provider}-title`} className="text-sm font-semibold">{label}</h3>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="secondary" size="compact" disabled={signInBusy || waiting} onClick={() => connect(provider, 'cli')}>
                  {t('providers.subscriptions.reuseCli')}
                </Button>
                <Button type="button" variant="secondary" size="compact" disabled={signInBusy || waiting} onClick={() => connect(provider, 'authorize')}>
                  <Plus aria-hidden="true" />{t('providers.subscriptions.add', { provider: label })}
                </Button>
              </div>
            </div>
            {session?.provider === provider ? (
              <>
                {signInBusy && !current ? (
                  <p role="status" className="text-sm text-muted-foreground">
                    {t(cliSignIn ? 'providers.subscriptions.checkingCli' : 'providers.subscriptions.starting')}
                  </p>
                ) : null}
                {signInPanel}
                {signInError ? <p className="text-sm text-danger" role="alert">{signInError}</p> : null}
              </>
            ) : null}
            {accounts.isSuccess ? (
              group.length ? (
                <ul className="divide-y divide-border border-t border-border">
                  {group.map((account) => {
                    const busy = accountAction?.id === account.id;
                    return (
                      <li key={account.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3 last:pb-0" aria-busy={busy}>
                        <div className="min-w-0 flex-1">
                          <p className="break-all text-sm font-medium">{account.label}</p>
                          {account.quota.length ? <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                            {account.quota.map(({ name, remaining }) => (
                              <span key={name} className="tabular-nums">{t('providers.subscriptions.remaining', { name, remaining })}</span>
                            ))}
                          </div> : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-3">
                          {busy ? <LoaderCircle className="size-4 text-muted-foreground motion-safe:animate-spin" aria-hidden="true" /> : null}
                          <span className="text-xs text-muted-foreground">{t(account.enabled ? 'providers.subscriptions.enabled' : 'providers.subscriptions.disabled')}</span>
                          <Switch checked={account.enabled} disabled={Boolean(accountAction)} aria-label={t('providers.subscriptions.enableAccount', { account: account.label })}
                            onCheckedChange={(enabled) => void changeAccount(account, enabled ? 'enable' : 'disable')} />
                          <Button type="button" size="icon-compact" variant="ghost" aria-label={t('providers.subscriptions.removeAccount', { account: account.label })} disabled={Boolean(accountAction)} onClick={() => {
                            setAccountError(undefined);
                            setRemoving(account);
                          }}><Trash2 aria-hidden="true" /></Button>
                        </div>
                        {accountError?.id === account.id && accountError.action !== 'remove' ? (
                          <p role="alert" className="basis-full text-[13px] text-danger">{accountError.message}</p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : <p className="text-sm text-muted-foreground">{t('providers.subscriptions.empty')}</p>
            ) : null}
          </section>
        );
      })}
      <ConfirmDialog open={Boolean(removing)} onOpenChange={(open) => { if (!open) setRemoving(undefined); }}
        title={t('providers.subscriptions.removeTitle', { account: removing?.label })}
        description={t('providers.subscriptions.removeDescription')}
        confirmLabel={t('providers.subscriptions.remove')} cancelLabel={t('common:actions.cancel')}
        busy={accountAction?.action === 'remove'} error={accountError?.action === 'remove' ? accountError.message : undefined}
        onConfirm={() => { if (removing) void changeAccount(removing, 'remove'); }} />
    </section>
  );
}
