import { LOCAL_CLAUDE_MODEL_ROLES, type LocalClaudeProxyModels } from '@worklite/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { useModelProvidersQuery } from '@/api/queries';
import { ErrorState } from '@/components/error-state';
import { PageContainer, PageHeading } from '@/components/page-heading';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { WorkspaceChrome } from '@/components/workspace/workspace-chrome';

export const Route = createFileRoute('/model-providers_/claude-code')({ component: LocalClaudeProxyPage });

const proxyKey = ['local-claude-proxy'] as const;
const unsetModels: LocalClaudeProxyModels = { default: null, haiku: null, sonnet: null, opus: null, fable: null, subagent: null };
const unsetModelValue = 'unset';

function LocalClaudeProxyPage() {
  const { t } = useTranslation(['settings', 'common']);
  const queryClient = useQueryClient();
  const proxy = useQuery({ queryKey: proxyKey, queryFn: api.localClaudeProxy });
  const providers = useModelProvidersQuery('personal');
  const [draft, setDraft] = useState<Partial<LocalClaudeProxyModels>>({});
  const models = (providers.data ?? [])
    .filter((provider) => provider.protocol === 'anthropic/messages' && provider.status === 'connected')
    .flatMap((provider) => provider.models.map((model) => `${provider.name}/${model}`));
  const selection = { ...unsetModels, ...proxy.data?.models, ...draft };
  const selectionAvailable = selection.default !== null &&
    Object.values(selection).every((model) => model === null || models.includes(model));

  const update = useMutation({
    mutationFn: (models: LocalClaudeProxyModels | null) => api.updateLocalClaudeProxy({ models }),
    onSuccess(result) {
      queryClient.setQueryData(proxyKey, result);
      setDraft({});
      toast.success(t(result.enabled ? 'providers.localClaudeProxy.applied' : 'providers.localClaudeProxy.restored'));
    },
  });

  return (
    <PageContainer width="form">
      <WorkspaceChrome crumbs={[{ label: t('providers.title'), to: '/model-providers' }, { label: t('providers.localClaudeProxy.title') }]} />
      <PageHeading title={t('providers.localClaudeProxy.title')} description={t('providers.localClaudeProxy.description')} />
      {proxy.isPending ? <p role="status" className="text-sm text-muted-foreground">{t('providers.localClaudeProxy.loading')}</p> :
        proxy.isError ? <ErrorState title={t('providers.localClaudeProxy.loadError')} description={proxy.error.message} onAction={() => void proxy.refetch()} /> : (
          <form
            className="grid gap-4 rounded-xl border border-border bg-surface p-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (selectionAvailable && !update.isPending) update.mutate(selection);
            }}
          >
            <p className="text-sm font-medium">{t(proxy.data.enabled ? 'providers.localClaudeProxy.active' : 'providers.localClaudeProxy.inactive')}</p>
            {providers.isError ? <p role="alert" className="text-sm text-danger">{t('providers.localClaudeProxy.modelsError')}</p> : null}
            {providers.isSuccess && models.length === 0 ? <p className="text-sm text-muted-foreground">{t('providers.localClaudeProxy.noModels')}</p> : null}
            <div className="grid gap-4 sm:grid-cols-2">
              {LOCAL_CLAUDE_MODEL_ROLES.map((role) => {
                const fieldId = `local-claude-model-${role}`;
                const value = selection[role];
                const unsetLabel = role === 'fable' || role === 'subagent'
                  ? t('providers.localClaudeProxy.leaveUnset')
                  : t('providers.localClaudeProxy.useDefaultModel');
                return (
                  <Field key={role} label={t(`providers.localClaudeProxy.models.${role}`)} htmlFor={fieldId}>
                    <Select
                      value={value ?? (role === 'default' ? '' : unsetModelValue)}
                      onValueChange={(model) => setDraft((current) => ({ ...current, [role]: model === unsetModelValue ? null : model }))}
                      disabled={update.isPending || models.length === 0}
                    >
                      <SelectTrigger id={fieldId}><SelectValue placeholder={t('providers.localClaudeProxy.selectModel')} /></SelectTrigger>
                      <SelectContent>
                        {role === 'default' ? null : <SelectItem value={unsetModelValue}>{unsetLabel}</SelectItem>}
                        {value && !models.includes(value) ? <SelectItem value={value} disabled>{value}</SelectItem> : null}
                        {models.map((model) => <SelectItem key={model} value={model}>{model}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </Field>
                );
              })}
            </div>
            {update.error ? <p role="alert" className="text-sm text-danger">{update.error.message}</p> : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={!selectionAvailable || update.isPending}>{t('providers.localClaudeProxy.apply')}</Button>
              {proxy.data.enabled ? (
                <Button type="button" variant="secondary" disabled={update.isPending} onClick={() => update.mutate(null)}>
                  {t('providers.localClaudeProxy.restore')}
                </Button>
              ) : null}
            </div>
          </form>
        )}
    </PageContainer>
  );
}
