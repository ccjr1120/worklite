import {
  SUBSCRIPTION_PROVIDERS, type SubscriptionSignIn, type SubscriptionAccount,
  type SubscriptionAction, type SubscriptionProvider,
} from '@worklite/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, LoaderCircle, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api } from '@/api/client';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { useLocale } from '@/components/locale-provider';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { formatDateTime, formatNumber } from '@/i18n/format';

const accountKey = ['subscription-accounts'] as const;

type SignIn = { provider: SubscriptionProvider; view?: SubscriptionSignIn };
type AccountAction = { id: string; action: SubscriptionAction };
type AccountError = AccountAction & { message: string };

const signInExpired = (error: unknown) => error instanceof ApiError && error.status === 404;

function SubscriptionQuotaBars({ quota }: { quota: SubscriptionAccount['quota'] }) {
  const { t } = useTranslation('settings');
  const { locale } = useLocale();
  if (!quota.length) return <p className="text-xs text-muted-foreground">{t('providers.subscriptions.quotaUnavailable')}</p>;

  return (
    <ul className="space-y-3">
      {quota.map(({ name, remaining }) => {
        const percentage = t('providers.subscriptions.remaining', { remaining: formatNumber(remaining, locale) });
        const separator = name.lastIndexOf(' · ');
        const prefix = separator < 0 ? '' : name.slice(0, separator + 3);
        const window = name.slice(prefix.length);
        const hours = /^(\d+(?:\.\d+)?)[ _-]*(?:h|hours?)$/i.exec(window);
        const period = /^week(?:ly)?$/i.test(window) ? t('providers.subscriptions.weeklyQuota')
          : hours ? t('providers.subscriptions.hourlyQuota', { hours: hours[1] }) : window;
        const label = `${prefix}${period}`;
        return (
          <li key={name} className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-3 text-xs">
              <span className="font-medium">{label}</span>
              <span className="shrink-0 text-muted-foreground tabular-nums">{percentage}</span>
            </div>
            <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining} aria-valuetext={percentage}
              className="h-1.5 overflow-hidden rounded-full bg-surface-subtle">
              <div className="h-full rounded-full bg-primary motion-safe:transition-[width]" style={{ width: `${remaining}%` }} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function SubscriptionResetCredits({ credits }: { credits: SubscriptionAccount['resetCredits'] }) {
  const { t } = useTranslation('settings');
  const { locale } = useLocale();
  const expirations = new Map<string | null, number>();
  for (const date of credits?.expirations ?? []) expirations.set(date, (expirations.get(date) ?? 0) + 1);
  const dates = [...expirations].sort(([left], [right]) => (left ?? 'no-expiry').localeCompare(right ?? 'no-expiry'));
  const unavailable = credits ? credits.availableCount - credits.expirations.length : 0;

  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2 rounded-lg bg-surface-subtle/55 px-3 py-2.5 text-xs">
      <dt className="font-medium">{t('providers.subscriptions.resetCredits')}</dt>
      <dd className="text-right font-medium tabular-nums">
        {credits ? t('providers.subscriptions.resetCreditCount', { count: credits.availableCount }) : t('providers.subscriptions.resetCreditsUnavailable')}
      </dd>
      {credits && credits.availableCount > 0 ? (
        <>
          <dt className="text-muted-foreground">{t('providers.subscriptions.resetExpiry')}</dt>
          <dd className="space-y-1 text-right text-muted-foreground tabular-nums">
            {dates.map(([date, count]) => (
              <div key={date ?? 'no-expiry'} className="flex flex-wrap justify-end gap-x-2">
                {date ? <time dateTime={date}>{formatDateTime(date, locale)}</time> : <span>{t('providers.subscriptions.noResetExpiry')}</span>}
                {dates.length > 1 || unavailable > 0 ? <span>{t('providers.subscriptions.resetExpiryCount', { count })}</span> : null}
              </div>
            ))}
            {unavailable > 0 ? <div>{dates.length ? t('providers.subscriptions.partialResetExpiry', { count: unavailable })
              : t('providers.subscriptions.resetExpiryUnavailable')}</div> : null}
          </dd>
        </>
      ) : null}
    </dl>
  );
}

export function SubscriptionAccounts() {
  const { t } = useTranslation(['settings', 'common']);
  const cache = useQueryClient();
  const [session, setSession] = useState<SignIn>();
  const [authorizationResponse, setAuthorizationResponse] = useState('');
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

  function connect(provider: SubscriptionProvider) {
    setSession({ provider });
    setAuthorizationResponse('');
    void runSignIn(async () => {
      const view = await api.startSubscriptionSignIn(provider);
      setSession({ provider, view });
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

  const signInPanel = current ? (
    <div className="space-y-3 rounded-md bg-surface-subtle p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span role="status" className={current.state === 'failed' || signInExpired(progress.error) ? 'text-sm text-danger' : 'text-sm text-muted-foreground'}>
          {signInExpired(progress.error) ? t('providers.subscriptions.expired')
            : current.error || t(`providers.subscriptions.signIn.${current.state}`)}
        </span>
        {waiting ? (
          <Button type="button" size="compact" variant="ghost" disabled={signInBusy} onClick={() => void runSignIn(async () => {
            await api.cancelSubscriptionSignIn(current.id);
            setSession(undefined);
            setAuthorizationResponse('');
          })}>{t('common:actions.cancel')}</Button>
        ) : (
          <Button type="button" size="compact" variant="ghost" onClick={() => { setSession(undefined); setSignInError(''); }}>{t('common:actions.close')}</Button>
        )}
      </div>
      {waiting && current.url ? (
        <Button asChild size="compact" variant="secondary">
          <a href={current.url} target="_blank" rel="noopener noreferrer">{t('providers.subscriptions.authorize')}<ExternalLink aria-hidden="true" /></a>
        </Button>
      ) : null}
      {waiting && current.paste ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          const response = authorizationResponse.trim();
          if (!response) return;
          void runSignIn(async () => {
            await api.completeSubscriptionSignIn(current.id, response);
            setAuthorizationResponse('');
            await progress.refetch();
          });
        }}>
          <Field label={t(current.paste === 'callback' ? 'providers.subscriptions.remoteCallback' : 'providers.subscriptions.googleResponse')} htmlFor="subscription-response" className="min-w-40 flex-1">
            <Input id="subscription-response" autoComplete="off" value={authorizationResponse} onChange={(event) => setAuthorizationResponse(event.target.value)} disabled={signInBusy} />
          </Field>
          <Button type="submit" disabled={signInBusy || !authorizationResponse.trim()}>{t('providers.subscriptions.submit')}</Button>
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
            className="space-y-4 rounded-xl border border-border bg-surface-subtle/40 p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <h3 id={`subscription-${provider}-title`} className="text-[15px] font-semibold tracking-tight">{label}</h3>
              <Button type="button" variant="secondary" size="compact" disabled={signInBusy || waiting} onClick={() => connect(provider)}>
                <Plus aria-hidden="true" />{t('providers.subscriptions.add', { provider: label })}
              </Button>
            </div>
            {session?.provider === provider ? (
              <>
                {signInBusy && !current ? (
                  <p role="status" className="text-sm text-muted-foreground">
                    {t('providers.subscriptions.starting')}
                  </p>
                ) : null}
                {signInPanel}
                {signInError ? <p className="text-sm text-danger" role="alert">{signInError}</p> : null}
              </>
            ) : null}
            {accounts.isSuccess ? (
              group.length ? (
                <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,22rem),1fr))] gap-3">
                  {group.map((account) => {
                    const busy = accountAction?.id === account.id;
                    return (
                      <li key={account.id} className="min-w-0 space-y-3 rounded-xl border border-border bg-surface p-4 shadow-xs" aria-busy={busy}>
                        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                          <p className="min-w-0 break-all text-sm font-semibold">{account.label}</p>
                          <div className="flex items-center gap-2.5">
                            {busy ? <LoaderCircle className="size-4 text-muted-foreground motion-safe:animate-spin" aria-hidden="true" /> : null}
                            <span className="whitespace-nowrap text-xs text-muted-foreground">{t(account.enabled ? 'providers.subscriptions.enabled' : 'providers.subscriptions.disabled')}</span>
                            <Switch checked={account.enabled} disabled={Boolean(accountAction)} aria-label={t('providers.subscriptions.enableAccount', { account: account.label })}
                              onCheckedChange={(enabled) => void changeAccount(account, enabled ? 'enable' : 'disable')} />
                            <Button type="button" size="icon-compact" variant="ghost" aria-label={t('providers.subscriptions.removeAccount', { account: account.label })} disabled={Boolean(accountAction)} onClick={() => {
                              setAccountError(undefined);
                              setRemoving(account);
                            }}><Trash2 aria-hidden="true" /></Button>
                          </div>
                        </div>
                        <div className="border-t border-border pt-3"><SubscriptionQuotaBars quota={account.quota} /></div>
                        {account.provider === 'codex' ? <SubscriptionResetCredits credits={account.resetCredits} /> : null}
                        {accountError?.id === account.id && accountError.action !== 'remove' ? (
                          <p role="alert" className="text-[13px] text-danger">{accountError.message}</p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : <p className="rounded-lg border border-dashed border-border bg-surface/60 px-3 py-4 text-sm text-muted-foreground">{t('providers.subscriptions.empty')}</p>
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
