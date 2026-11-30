import type { ModelProviderProtocol, ModelProviderView } from '@worklite/contracts';
import { ChevronDown, GripVertical, LoaderCircle, RefreshCw, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { PasswordInput } from '@/components/password-input';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

function parseHeaders(value: string): Record<string, string> | undefined {
  if (!value.trim()) return undefined;
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.values(parsed).some((item) => typeof item !== 'string')) throw new Error('invalid');
  const headers = Object.fromEntries(Object.entries(parsed).map(([headerName, headerValue]) => [headerName.trim(), headerValue])) as Record<string, string>;
  if (Object.keys(headers).some((headerName) => !headerName)) throw new Error('invalid');
  return headers;
}

type ModelListProps = {
  id: string;
  value: string[];
  onChange: (value: string[]) => void;
  removeLabel: (model: string) => string;
  editLabel: (model: string) => string;
  addPlaceholder: string;
  emptyLabel: string;
  disabled?: boolean;
};

function ModelList({ id, value, onChange, removeLabel, editLabel, addPlaceholder, emptyLabel, disabled = false }: ModelListProps) {
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState('');
  function moveModel(targetIndex: number) {
    if (draggedIndex === null || draggedIndex === targetIndex) return;
    const next = [...value];
    const [moved] = next.splice(draggedIndex, 1);
    if (moved) next.splice(targetIndex, 0, moved);
    onChange(next);
    setDraggedIndex(null);
  }
  function addModel() {
    const model = draft.trim();
    // An empty or duplicate entry is dropped so the list stays de-duplicated and
    // the field is ready for the next id without reporting a failure.
    if (model && !value.includes(model)) onChange([...value, model]);
    setDraft('');
  }
  function startEditing(index: number) {
    if (disabled) return;
    setEditingIndex(index);
    setEditDraft(value[index] ?? '');
  }
  function commitEditing(index: number) {
    const model = editDraft.trim();
    const current = value[index];
    // Clearing the text or reusing another id cancels the edit: removal has its own
    // control, and a silent merge would drop a row the user did not ask to remove.
    if (model && model !== current && !value.includes(model)) onChange(value.map((item, itemIndex) => itemIndex === index ? model : item));
    setEditingIndex(null);
    setEditDraft('');
  }
  function cancelEditing() {
    setEditingIndex(null);
    setEditDraft('');
  }
  return (
    <div className="grid gap-2 rounded-xl border border-border bg-surface p-2">
      <Input
        id={id}
        autoComplete="off"
        className="font-mono text-[13px]"
        placeholder={addPlaceholder}
        value={draft}
        disabled={disabled}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={addModel}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          // The dialog's default submit would save the provider instead of
          // committing the id being typed.
          event.preventDefault();
          addModel();
        }}
      />
      {value.length === 0 ? (
        <p className="px-2 py-3 text-sm text-muted-foreground">{emptyLabel}</p>
      ) : (
        <div className="grid max-h-52 gap-1.5 overflow-y-auto">
          {value.map((model, index) => (
            <div key={model} draggable={!disabled && editingIndex !== index} onDragStart={() => setDraggedIndex(index)} onDragOver={(event) => event.preventDefault()} onDrop={() => moveModel(index)} onDragEnd={() => setDraggedIndex(null)} className={`flex items-center gap-2 rounded-md border px-2.5 py-2 ${draggedIndex === index ? 'border-brand bg-brand-subtle' : 'border-border bg-surface-subtle'}`}>
              <GripVertical className="size-4 shrink-0 cursor-grab text-muted-foreground" aria-hidden="true" />
              {editingIndex === index ? (
                <Input
                  autoComplete="off"
                  // Focus follows the activation that opened this field, so the row the user just chose to
                  // edit is the one receiving input. This is not a page-load focus steal.
                  // eslint-disable-next-line jsx-a11y/no-autofocus
                  autoFocus
                  aria-label={editLabel(model)}
                  className="h-7 min-w-0 flex-1 font-mono text-sm"
                  value={editDraft}
                  onChange={(event) => setEditDraft(event.target.value)}
                  onBlur={() => commitEditing(index)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      commitEditing(index);
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      cancelEditing();
                    }
                  }}
                />
              ) : (
                // A real button rather than a clickable span so the edit affordance is
                // reachable by keyboard and announced to assistive technology.
                <button type="button" aria-label={editLabel(model)} className="min-w-0 flex-1 truncate rounded-sm text-left font-mono text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40" onClick={() => startEditing(index)} disabled={disabled}>
                  {model}
                </button>
              )}
              <button type="button" className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-surface hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40" aria-label={removeLabel(model)} onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))} disabled={disabled}>
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

type ProviderEditorProps = {
  provider?: ModelProviderView;
  workspaceSlug: string;
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  onDelete?: () => void;
};

export function ProviderEditor({ provider, workspaceSlug, open, onClose, onSaved, onDelete }: ProviderEditorProps) {
  const { t } = useTranslation(['settings', 'common']);
  const [name, setName] = useState(provider?.name ?? '');
  const [protocol, setProtocol] = useState<ModelProviderProtocol | ''>(provider?.protocol ?? '');
  const [baseURL, setBaseURL] = useState(provider?.baseURL ?? '');
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState(provider?.models ?? []);
  const [advanced, setAdvanced] = useState(false);
  const [headersText, setHeadersText] = useState('');
  const [saveError, setSaveError] = useState('');
  const [modelsError, setModelsError] = useState('');
  const [headersError, setHeadersError] = useState('');
  const [protocolError, setProtocolError] = useState('');
  const [baseURLError, setBaseURLError] = useState('');
  const [pending, setPending] = useState<'save' | 'discover'>();

  function connection() {
    if (!protocol) {
      setProtocolError(t('providers.protocolRequired'));
      return;
    }
    const url = baseURL.trim();
    if (!url) {
      setBaseURLError(t('providers.baseURLRequired'));
      return;
    }
    try {
      return { protocol, baseURL: url, headers: parseHeaders(headersText), apiKey: apiKey.trim() || undefined };
    } catch {
      setHeadersError(t('providers.headersError'));
      setAdvanced(true);
    }
  }

  async function save() {
    if (pending || !name.trim()) return;
    const settings = connection();
    if (!settings) return;
    const input = { ...settings, name: name.trim(), models };
    setSaveError('');
    setPending('save');
    try {
      if (provider) await api.updateModelProvider(workspaceSlug, provider.id, input);
      else await api.saveModelProvider(workspaceSlug, input);
      toast.success(t(provider ? 'providers.saved' : 'providers.created'));
      onSaved();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t('providers.saveFailed'));
    } finally {
      setPending(undefined);
    }
  }

  async function discover() {
    if (pending) return;
    setModelsError('');
    const settings = connection();
    if (!settings) return;
    const stored = provider && !settings.apiKey && !settings.headers && settings.baseURL === provider.baseURL && settings.protocol === provider.protocol;
    if (!stored && !settings.apiKey) {
      setModelsError(t('providers.modelsApiKeyRequired'));
      return;
    }
    setPending('discover');
    try {
      const result = stored
        ? await api.discoverSavedProviderModels(provider.id)
        : await api.discoverModelProviderModels(settings);
      const additions = [...new Set(result.models)].filter((model) => !models.includes(model));
      setModels([...models, ...additions]);
      toast.success(additions.length ? t('providers.modelsFetched', { count: additions.length }) : t('providers.noNewModels'));
    } catch (error) {
      setModelsError(error instanceof Error ? error.message : t('providers.modelsFetchFailed'));
    } finally {
      setPending(undefined);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen && !pending) onClose(); }}>
      <DialogContent className="max-w-2xl" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t(provider ? 'providers.editTitle' : 'providers.createTitle')}</DialogTitle>
        </DialogHeader>
        <form className="grid gap-5" onSubmit={(event) => { event.preventDefault(); void save(); }} aria-busy={Boolean(pending)}>
          {saveError ? <p className="text-[13px] text-danger" role="alert">{saveError}</p> : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('providers.name')} htmlFor="provider-name">
              <Input id="provider-name" autoComplete="off" placeholder={t('providers.namePlaceholder')} value={name} onChange={(event) => setName(event.target.value)} disabled={Boolean(pending)} />
            </Field>
            <Field label={t('providers.protocol')} htmlFor="provider-protocol" error={protocolError}>
              <Select value={protocol} onValueChange={(value) => { setProtocol(value as ModelProviderProtocol); setProtocolError(''); }} disabled={Boolean(pending)}>
                <SelectTrigger id="provider-protocol" aria-invalid={Boolean(protocolError)}><SelectValue placeholder={t('providers.protocolPlaceholder')} /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="openai/chat">openai/chat</SelectItem>
                  <SelectItem value="openai/responses">openai/responses</SelectItem>
                  <SelectItem value="anthropic/messages">anthropic/messages</SelectItem>
                  <SelectItem value="typesafe/systemone">typesafe/systemone</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>
          <Field label={t('providers.baseURL')} htmlFor="provider-base-url" error={baseURLError}>
            <Input id="provider-base-url" autoComplete="off" placeholder={t('providers.baseURLPlaceholder')} value={baseURL} aria-invalid={Boolean(baseURLError)} onChange={(event) => { setBaseURL(event.target.value); setBaseURLError(''); }} disabled={Boolean(pending)} />
          </Field>
          <Field label={t('providers.apiKey')} htmlFor="provider-api-key" hint={provider?.maskedKey ? t('providers.keepApiKey') : undefined}>
            <PasswordInput id="provider-api-key" autoComplete="off" placeholder={provider?.maskedKey || t('providers.secretPlaceholder')} value={apiKey} onChange={(event) => setApiKey(event.target.value)} disabled={Boolean(pending)} />
          </Field>
          <Field label={t('providers.models')} htmlFor="provider-models" error={modelsError}>
            <ModelList id="provider-models" value={models} onChange={(value) => { setModels(value); setModelsError(''); }} removeLabel={(model) => t('providers.removeModel', { model })} editLabel={(model) => t('providers.editModel', { model })} addPlaceholder={t('providers.addModelPlaceholder')} emptyLabel={t('providers.emptyModels')} disabled={Boolean(pending)} />
            <div className="flex items-center justify-between gap-3">
              <Button type="button" variant="secondary" size="compact" onClick={() => void discover()} disabled={Boolean(pending) || protocol === 'typesafe/systemone'}>
                {pending === 'discover' ? <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
                {t(pending === 'discover' ? 'providers.fetchingModels' : 'providers.fetchModels')}
              </Button>
              <span className="text-xs tabular-nums text-muted-foreground">{t('providers.modelCount', { count: models.length })}</span>
            </div>
          </Field>
          <div className="border-t border-border pt-2">
            <Button type="button" variant="ghost" size="compact" className="w-full justify-between px-0" aria-expanded={advanced} aria-controls="provider-advanced" onClick={() => setAdvanced(!advanced)}>
              {t('providers.advanced')}<ChevronDown aria-hidden="true" className={advanced ? 'rotate-180' : undefined} />
            </Button>
            <div id="provider-advanced" className="pt-2" hidden={!advanced}>
              <Field label={t('providers.headers')} htmlFor="provider-headers" error={headersError}>
                <Textarea id="provider-headers" autoComplete="off" className="min-h-24 font-mono text-[13px]" placeholder={t('providers.headersPlaceholder')} value={headersText} aria-invalid={Boolean(headersError)} onChange={(event) => { setHeadersText(event.target.value); setHeadersError(''); }} disabled={Boolean(pending)} />
              </Field>
            </div>
          </div>
          <DialogFooter>
            {onDelete ? (
              <Button type="button" variant="ghost" className="text-danger sm:mr-auto" onClick={onDelete} disabled={Boolean(pending)}>
                <Trash2 aria-hidden="true" />{t('providers.delete')}
              </Button>
            ) : null}
            <Button type="button" variant="secondary" onClick={onClose} disabled={Boolean(pending)}>{t('common:actions.cancel')}</Button>
            <Button type="submit" disabled={Boolean(pending) || !name.trim()}>
              {pending === 'save' ? <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" /> : null}
              {t(provider ? 'providers.editAction' : 'providers.createAction')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
