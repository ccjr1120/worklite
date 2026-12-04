import { useQuery } from '@tanstack/react-query';
import type { GatewayApiKey } from '@worklite/contracts';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';

export function GatewayKeys() {
  const { t } = useTranslation(['settings', 'common']);
  const keys = useQuery({ queryKey: ['gateway-api-keys'], queryFn: api.gatewayKeys });
  const [name, setName] = useState('');
  const [generatedKey, setGeneratedKey] = useState<string | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<GatewayApiKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [generateError, setGenerateError] = useState('');
  const [revokeError, setRevokeError] = useState('');

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setGenerateError('');
    try {
      const created = await api.generateGatewayKey(name.trim());
      setName('');
      setGeneratedKey(created.key);
      void keys.refetch();
    } catch {
      setGenerateError(t('providers.gateway.keys.generateFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!pendingRevoke || busy) return;
    setBusy(true);
    setRevokeError('');
    try {
      await api.revokeGatewayKey(pendingRevoke.id);
      setPendingRevoke(null);
      void keys.refetch();
    } catch {
      setRevokeError(t('providers.gateway.keys.revokeFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!generatedKey) return;
    try {
      await navigator.clipboard.writeText(generatedKey);
      toast.success(t('providers.gateway.copied'));
    } catch {
      toast.error(t('providers.gateway.keys.copyFailed'));
    }
  }

  return (
    <section aria-labelledby="gateway-keys-title" className="mt-4 border-t border-border pt-3">
      <h3 id="gateway-keys-title" className="text-sm font-semibold">{t('providers.gateway.keys.title')}</h3>
      <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(event) => void generate(event)}>
        <Field className="w-full max-w-72" htmlFor="gateway-key-name" label={t('providers.gateway.keys.name')}>
          <Input id="gateway-key-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={64} required />
        </Field>
        <Button type="submit" variant="secondary" disabled={busy || !name.trim()}>
          {t('providers.gateway.keys.generate')}
        </Button>
      </form>
      {generateError ? <p className="mt-2 text-sm text-danger" role="alert">{generateError}</p> : null}
      {keys.isPending ? <p className="mt-2 text-sm text-muted-foreground" role="status">{t('providers.gateway.keys.loading')}</p> : null}
      {keys.isError ? <p className="mt-2 text-sm text-danger" role="alert">{t('providers.gateway.keys.loadFailed')}</p> : null}
      {keys.data?.length ? (
        <ul className="mt-3 divide-y divide-border rounded-md border border-border">
          {keys.data.map((key) => (
            <li key={key.id} className="flex items-center justify-between gap-2 px-3 py-1.5">
              <span className="min-w-0 break-all text-sm">{key.name}</span>
              <Button type="button" variant="ghost" size="compact" disabled={busy} onClick={() => {
                setRevokeError('');
                setPendingRevoke(key);
              }}>{t('providers.gateway.keys.revoke')}</Button>
            </li>
          ))}
        </ul>
      ) : null}
      <Dialog open={generatedKey !== null} onOpenChange={(open) => { if (!open) setGeneratedKey(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('providers.gateway.keys.generated')}</DialogTitle>
            <DialogDescription>{t('providers.gateway.keys.saveNow')}</DialogDescription>
          </DialogHeader>
          <code className="select-all break-all rounded-md border border-border p-3 text-sm">{generatedKey}</code>
          <DialogFooter>
            <Button type="button" onClick={() => void copy()}>{t('providers.gateway.keys.copy')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={pendingRevoke !== null}
        onOpenChange={(open) => { if (!open) setPendingRevoke(null); }}
        title={t('providers.gateway.keys.revokeTitle', { name: pendingRevoke?.name })}
        description={t('providers.gateway.keys.revokeDescription')}
        confirmLabel={t('providers.gateway.keys.revoke')}
        cancelLabel={t('common:actions.cancel')}
        busy={busy}
        error={revokeError}
        onConfirm={() => void revoke()}
      />
    </section>
  );
}
