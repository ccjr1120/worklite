import { useQuery } from '@tanstack/react-query';
import type { GatewayApiKey } from '@worklite/contracts';
import { useState, type FormEvent } from 'react';
import { toast } from '@/components/ui/toast';
import { api } from '@/api/client';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';

export function GatewayKeys() {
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
      setGenerateError('生成密钥失败。');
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
      setRevokeError('撤销密钥失败。');
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!generatedKey) return;
    try {
      await navigator.clipboard.writeText(generatedKey);
      toast.success('已复制');
    } catch {
      toast.error('复制失败，请手动选择并复制密钥。');
    }
  }

  return (
    <section aria-labelledby="gateway-keys-title" className="mt-4 border-t border-border pt-3">
      <h3 id="gateway-keys-title" className="text-sm font-semibold">Gateway API 密钥</h3>
      <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(event) => void generate(event)}>
        <Field className="w-full max-w-72" htmlFor="gateway-key-name" label="密钥名称">
          <Input id="gateway-key-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={64} required />
        </Field>
        <Button type="submit" variant="secondary" disabled={busy || !name.trim()}>
          生成密钥
        </Button>
      </form>
      {generateError ? <p className="mt-2 text-sm text-danger" role="alert">{generateError}</p> : null}
      {keys.isPending ? <p className="mt-2 text-sm text-muted-foreground" role="status">正在加载密钥…</p> : null}
      {keys.isError ? <p className="mt-2 text-sm text-danger" role="alert">无法加载 Gateway API 密钥。</p> : null}
      {keys.data?.length ? (
        <ul className="mt-3 divide-y divide-border rounded-md border border-border">
          {keys.data.map((key) => (
            <li key={key.id} className="flex items-center justify-between gap-2 px-3 py-1.5">
              <span className="min-w-0 break-all text-sm">{key.name}</span>
              <Button type="button" variant="ghost" size="compact" disabled={busy} onClick={() => {
                setRevokeError('');
                setPendingRevoke(key);
              }}>撤销</Button>
            </li>
          ))}
        </ul>
      ) : null}
      <Dialog open={generatedKey !== null} onOpenChange={(open) => { if (!open) setGeneratedKey(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>已生成 Gateway API 密钥</DialogTitle>
            <DialogDescription>完整密钥仅在生成时显示，请立即保存。</DialogDescription>
          </DialogHeader>
          <code className="select-all break-all rounded-md border border-border p-3 text-sm">{generatedKey}</code>
          <DialogFooter>
            <Button type="button" onClick={() => void copy()}>复制密钥</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={pendingRevoke !== null}
        onOpenChange={(open) => { if (!open) setPendingRevoke(null); }}
        title={`撤销「${pendingRevoke?.name}」？`}
        description="使用此密钥发起的新模型请求将被拒绝。"
        confirmLabel="撤销"
        cancelLabel="取消"
        busy={busy}
        error={revokeError}
        onConfirm={() => void revoke()}
      />
    </section>
  );
}
