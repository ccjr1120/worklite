import {
  SUBSCRIPTION_PROVIDERS, type SubscriptionSignIn, type SubscriptionAccount,
  type SubscriptionAction, type SubscriptionProvider,
} from '@worklite/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, LoaderCircle, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ApiError, api } from '@/api/client';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { formatNumber } from '@/lib/format';

const accountKey = ['subscription-accounts'] as const;
const MILLISECONDS_PER_DAY = 86_400_000;

const SERVICE_LABELS: Record<SubscriptionProvider, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
};

const SIGN_IN_LABELS: Record<string, string> = {
  waiting: '等待授权',
  done: '账号已连接',
  failed: '登录失败',
  canceled: '登录已取消',
};

type SignIn = { provider: SubscriptionProvider; view?: SubscriptionSignIn };
type AccountAction = { id: string; action: SubscriptionAction };
type AccountError = AccountAction & { message: string };

const signInExpired = (error: unknown) => error instanceof ApiError && error.status === 404;

function SubscriptionQuotaBars({ quota }: { quota: SubscriptionAccount['quota'] }) {
  if (!quota.length) return <p className="text-xs text-muted-foreground">暂无额度数据</p>;

  return (
    <ul className="space-y-1.5">
      {quota.map(({ name, remaining }) => {
        const percentage = formatNumber(remaining);
        const separator = name.lastIndexOf(' · ');
        const prefix = separator < 0 ? '' : name.slice(0, separator + 3);
        const window = name.slice(prefix.length);
        const hours = /^(\d+(?:\.\d+)?)[ _-]*(?:h|hours?)$/i.exec(window);
        const period = /^week(?:ly)?$/i.test(window) ? '每周剩余'
          : hours ? `${hours[1]} 小时剩余` : window;
        const label = `${prefix}${period}`;
        return (
          <li key={name} className="grid grid-cols-[minmax(0,1fr)_clamp(2.5rem,24%,5.5rem)_3.25rem] items-center gap-2 text-xs">
            <span className="min-w-0 break-words text-muted-foreground">{label}</span>
            <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining}
              aria-valuetext={`剩余 ${percentage}%`}
              className="h-1.5 overflow-hidden rounded-full bg-surface-subtle">
              <div className="h-full rounded-full bg-primary motion-safe:transition-[width]" style={{ width: `${remaining}%` }} />
            </div>
            <span className="text-right font-medium tabular-nums">{percentage}%</span>
          </li>
        );
      })}
    </ul>
  );
}

function SubscriptionResetCredits({ credits, observedAt }: { credits: SubscriptionAccount['resetCredits']; observedAt: number }) {
  const date = credits?.nextExpiresAt;
  const days = date ? Math.ceil((Date.parse(date) - observedAt) / MILLISECONDS_PER_DAY) : 0;

  return (
    <dl className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t border-border/75 pt-2.5 text-xs">
      <div className="flex items-baseline gap-1.5">
        <dt className="text-muted-foreground">重置卡</dt>
        <dd className="font-medium tabular-nums">
          {credits ? `${credits.availableCount} 张` : '暂无数据'}
        </dd>
      </div>
      {date && days > 0 ? (
        <div className="flex flex-wrap items-baseline gap-x-1.5">
          <dt className="text-muted-foreground">最近到期</dt>
          <dd className="font-medium tabular-nums"><time dateTime={date}>{`${days} 天内`}</time></dd>
        </div>
      ) : null}
    </dl>
  );
}

export function SubscriptionAccounts() {
  const cache = useQueryClient();
  const [session, setSession] = useState<SignIn>();
  const [authorizationResponse, setAuthorizationResponse] = useState('');
  const [signInBusy, setSignInBusy] = useState(false);
  const [signInError, setSignInError] = useState('');
  const [removing, setRemoving] = useState<SubscriptionAccount>();
  const [accountAction, setAccountAction] = useState<AccountAction>();
  const [accountError, setAccountError] = useState<AccountError>();
  const accounts = useQuery({
    queryKey: accountKey, queryFn: api.subscriptionAccounts, refetchOnMount: 'always',
    refetchInterval: (query) => query.state.data?.some(({ provider, enabled, quota }) =>
      provider === 'antigravity' && enabled && quota.length === 0) ? 10_000 : false,
  });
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
    catch (error) { setSignInError(error instanceof Error ? error.message : '订阅账号操作失败。'); }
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
      setAccountError({ id: account.id, action, message: error instanceof Error ? error.message : '订阅账号操作失败。' });
    } finally {
      setAccountAction(undefined);
    }
  }

  const signInPanel = current ? (
    <div className="space-y-3 rounded-md bg-surface-subtle p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span role="status" className={current.state === 'failed' || signInExpired(progress.error) ? 'text-sm text-danger' : 'text-sm text-muted-foreground'}>
          {signInExpired(progress.error) ? '授权已过期，请重新连接'
            : current.error || SIGN_IN_LABELS[current.state]}
        </span>
        {waiting ? (
          <Button type="button" size="compact" variant="ghost" disabled={signInBusy} onClick={() => void runSignIn(async () => {
            await api.cancelSubscriptionSignIn(current.id);
            setSession(undefined);
            setAuthorizationResponse('');
          })}>取消</Button>
        ) : (
          <Button type="button" size="compact" variant="ghost" onClick={() => { setSession(undefined); setSignInError(''); }}>关闭</Button>
        )}
      </div>
      {waiting && current.url ? (
        <Button render={(props) => <a {...props} href={current.url} target="_blank" rel="noopener noreferrer">{props.children}</a>} size="compact" variant="secondary">
          打开官方授权页面<ExternalLink aria-hidden="true" />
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
          <Field label={current.paste === 'callback' ? '远程授权时粘贴完整回调地址' : 'Google 授权码或完整回调地址'} htmlFor="subscription-response" className="min-w-40 flex-1">
            <Input id="subscription-response" autoComplete="off" value={authorizationResponse} onChange={(event) => setAuthorizationResponse(event.target.value)} disabled={signInBusy} />
          </Field>
          <Button type="submit" disabled={signInBusy || !authorizationResponse.trim()}>提交</Button>
        </form>
      ) : null}
      {progress.isError && !signInExpired(progress.error) ? <p className="text-sm text-danger" role="alert">{progress.error.message}</p> : null}
    </div>
  ) : null;

  return (
    <section aria-labelledby="subscription-accounts-title" className="w-full max-w-3xl space-y-3">
      <h2 id="subscription-accounts-title" className="text-sm font-semibold">账号池</h2>
      {accounts.isPending ? (
        <p className="text-sm text-muted-foreground" role="status">正在加载订阅账号…</p>
      ) : accounts.isError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-danger" role="alert">{accounts.error.message}</p>
          <Button type="button" size="compact" variant="secondary" onClick={() => void accounts.refetch()} disabled={accounts.isFetching}>重试</Button>
        </div>
      ) : null}
      <div className="grid auto-rows-fr grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))] items-stretch gap-3">
        {SUBSCRIPTION_PROVIDERS.map((provider) => {
          const group = (accounts.data ?? []).filter((account) => account.provider === provider);
          const label = SERVICE_LABELS[provider];
          return (
            <section key={provider} id={`subscription-${provider}`} aria-labelledby={`subscription-${provider}-title`} tabIndex={-1}
              className="w-full min-w-0 max-w-sm overflow-hidden rounded-xl border border-border bg-surface shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle/35 px-3.5 py-2.5">
                <h3 id={`subscription-${provider}-title`} className="text-sm font-semibold">{label}</h3>
                <Button type="button" variant="secondary" size="compact" disabled={signInBusy || waiting} onClick={() => connect(provider)}>
                  <Plus aria-hidden="true" />{`连接 ${label}`}
                </Button>
              </div>
              {session?.provider === provider ? (
                <div className="space-y-2 px-3.5 py-3">
                  {signInBusy && !current ? (
                    <p role="status" className="text-sm text-muted-foreground">
                      正在准备授权…
                    </p>
                  ) : null}
                  {signInPanel}
                  {signInError ? <p className="text-sm text-danger" role="alert">{signInError}</p> : null}
                </div>
              ) : null}
              {accounts.isSuccess ? (
                group.length ? (
                  <ul className="divide-y divide-border">
                    {group.map((account) => {
                      const busy = accountAction?.id === account.id;
                      return (
                        <li key={account.id} className="min-w-0 space-y-2.5 px-3.5 py-3" aria-busy={busy}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="min-w-0 text-[13px] font-semibold [overflow-wrap:anywhere]">{account.label}</p>
                            <div className="flex items-center gap-2">
                              {busy ? <LoaderCircle className="size-4 text-muted-foreground motion-safe:animate-spin" aria-hidden="true" /> : null}
                              <span className="whitespace-nowrap text-xs text-muted-foreground">{account.enabled ? '已启用' : '已停用'}</span>
                              <Switch checked={account.enabled} disabled={Boolean(accountAction)} aria-label={`启用 ${account.label}`}
                                onCheckedChange={(enabled) => void changeAccount(account, enabled ? 'enable' : 'disable')} />
                              <Button type="button" size="icon-compact" variant="ghost" aria-label={`移除 ${account.label}`} disabled={Boolean(accountAction)} onClick={() => {
                                setAccountError(undefined);
                                setRemoving(account);
                              }}><Trash2 aria-hidden="true" /></Button>
                            </div>
                          </div>
                          <SubscriptionQuotaBars quota={account.quota} />
                          {account.provider === 'codex' ? <SubscriptionResetCredits credits={account.resetCredits} observedAt={accounts.dataUpdatedAt} /> : null}
                          {accountError?.id === account.id && accountError.action !== 'remove' ? (
                            <p role="alert" className="text-[13px] text-danger">{accountError.message}</p>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : <p className="px-3.5 py-4 text-sm text-muted-foreground">暂无订阅账号。</p>
              ) : null}
            </section>
          );
        })}
      </div>
      <ConfirmDialog open={Boolean(removing)} onOpenChange={(open) => { if (!open) setRemoving(undefined); }}
        title={`移除 ${removing?.label}？`}
        description="移除后需要重新连接此账号。"
        confirmLabel="移除" cancelLabel="取消"
        busy={accountAction?.action === 'remove'} error={accountError?.action === 'remove' ? accountError.message : undefined}
        onConfirm={() => { if (removing) void changeAccount(removing, 'remove'); }} />
    </section>
  );
}
