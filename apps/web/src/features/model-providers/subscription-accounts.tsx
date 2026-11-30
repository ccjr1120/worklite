import {
  MAGPIE_SUBSCRIPTION_PROVIDERS, type MagpieSignIn, type MagpieSubscriptionAccount,
  type MagpieSubscriptionAction, type MagpieSubscriptionProvider,
} from '@worklite/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '@/api/client';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

const accountKey = ['magpie-subscriptions'] as const;
const pending = (session?: MagpieSignIn) => session?.state === 'waiting' || session?.state === 'installing';

export function SubscriptionAccounts({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation(['settings', 'common']);
  const cache = useQueryClient();
  const [provider, setProvider] = useState<MagpieSubscriptionProvider>('codex');
  const [session, setSession] = useState<MagpieSignIn>();
  const [callback, setCallback] = useState('');
  const [removing, setRemoving] = useState<MagpieSubscriptionAccount>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const accounts = useQuery({ queryKey: accountKey, queryFn: api.magpieAccounts, refetchOnMount: 'always' });
  const progress = useQuery({
    queryKey: ['magpie-sign-in', session?.id],
    queryFn: () => api.magpieSignIn(session!.id),
    initialData: session,
    enabled: Boolean(session),
    refetchInterval: (query) => pending(query.state.data) ? 1_000 : false,
    retry: false,
  });
  const current = progress.data ?? session;

  useEffect(() => {
    if (current?.state !== 'done') return;
    void cache.invalidateQueries({ queryKey: accountKey });
    void cache.invalidateQueries({ queryKey: ['model-providers'] });
  }, [cache, current?.id, current?.state]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : t('providers.subscriptions.actionError')); }
    finally { setBusy(false); }
  }

  function change(account: MagpieSubscriptionAccount, action: MagpieSubscriptionAction) {
    void run(async () => {
      await api.magpieAccountAction(account.id, action);
      setRemoving(undefined);
      await Promise.all([
        cache.invalidateQueries({ queryKey: accountKey }),
        cache.invalidateQueries({ queryKey: ['model-providers'] }),
      ]);
    });
  }

  function close() {
    if (busy) return;
    if (current && pending(current)) void api.cancelMagpieSignIn(current.id).catch(() => undefined);
    onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('providers.subscriptions.title')}</DialogTitle>
          <DialogDescription>{t('providers.subscriptions.description')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-end gap-2">
          <Field label={t('providers.subscriptions.service')} htmlFor="magpie-sign-in-provider" className="min-w-40 flex-1">
            <Select value={provider} onValueChange={(value) => setProvider(value as MagpieSubscriptionProvider)} disabled={busy || pending(current)}>
              <SelectTrigger id="magpie-sign-in-provider"><SelectValue /></SelectTrigger>
              <SelectContent>
                {MAGPIE_SUBSCRIPTION_PROVIDERS.map((item) => <SelectItem key={item} value={item}>{t(`providers.subscriptions.services.${item}`)}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
          <Button disabled={busy || pending(current)} onClick={() => void run(async () => {
            setCallback('');
            setSession(await api.startMagpieSignIn(provider));
          })}>{t('providers.subscriptions.add')}</Button>
        </div>
        {current ? <div className="space-y-2 rounded-md border border-border p-3">
          <p className="text-sm" role="status">{current.error || t(`providers.subscriptions.signIn.${current.state}`)}</p>
          {pending(current) && current.url ? <Button asChild variant="secondary" size="compact">
            <a href={current.url} target="_blank" rel="noopener noreferrer">{t('providers.subscriptions.authorize')}</a>
          </Button> : null}
          {pending(current) && current.code ? <p className="text-sm">{t('providers.subscriptions.deviceCode')} <code className="select-all">{current.code}</code></p> : null}
          {pending(current) && current.paste ? <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await api.completeMagpieSignIn(current.id, callback);
              setCallback('');
              await progress.refetch();
            });
          }}>
            <Field label={t(`providers.subscriptions.paste.${current.paste}`)} htmlFor="magpie-callback" className="min-w-40 flex-1">
              <Input id="magpie-callback" autoComplete="off" value={callback} onChange={(event) => setCallback(event.target.value)} />
            </Field>
            <Button type="submit" size="compact" disabled={busy || !callback.trim()}>{t('providers.subscriptions.submit')}</Button>
          </form> : null}
          {pending(current) ? <Button size="compact" variant="ghost" disabled={busy} onClick={() => void run(async () => {
            try { await api.cancelMagpieSignIn(current.id); }
            finally { setSession(undefined); }
          })}>{t('common:actions.cancel')}</Button> : null}
          {progress.isError ? <p className="text-sm text-danger" role="alert">{progress.error.message}</p> : null}
        </div> : null}
        {accounts.isPending ? <p className="text-sm text-muted-foreground">{t('providers.subscriptions.loading')}</p> :
          accounts.isError ? <p className="text-sm text-danger" role="alert">{accounts.error.message}</p> :
          !accounts.data.length ? <p className="text-sm text-muted-foreground">{t('providers.subscriptions.empty')}</p> :
          <ul className="divide-y divide-border">
            {accounts.data.map((account) => (
              <li key={account.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                <div className="min-w-0">
                  <p className="break-all text-sm font-medium">{account.label}</p>
                  <p className="text-xs text-muted-foreground">{t(`providers.subscriptions.services.${account.provider}`)} · {t(account.enabled ? 'providers.subscriptions.enabled' : 'providers.subscriptions.disabled')}</p>
                  {account.quota.length ? <p className="text-xs text-muted-foreground">{account.quota.map(({ name, remaining }) =>
                    t('providers.subscriptions.remaining', { name, remaining })).join(' · ')}</p> : null}
                </div>
                <div className="flex gap-2">
                  <Button size="compact" variant="secondary" disabled={busy} onClick={() => change(account, account.enabled ? 'disable' : 'enable')}>{t(account.enabled ? 'providers.subscriptions.disable' : 'providers.subscriptions.enable')}</Button>
                  <Button size="compact" variant="ghost" disabled={busy} onClick={() => setRemoving(account)}>{t('providers.subscriptions.remove')}</Button>
                </div>
              </li>
            ))}
          </ul>}
        {!removing && error ? <p className="text-sm text-danger" role="alert">{error}</p> : null}
        <ConfirmDialog open={Boolean(removing)} onOpenChange={(open) => { if (!open) setRemoving(undefined); }}
          title={t('providers.subscriptions.removeTitle')}
          description={t('providers.subscriptions.removeDescription', { account: removing?.label })}
          confirmLabel={t('providers.subscriptions.remove')} cancelLabel={t('common:actions.cancel')}
          busy={busy} error={error} onConfirm={() => { if (removing) change(removing, 'remove'); }} />
      </DialogContent>
    </Dialog>
  );
}
