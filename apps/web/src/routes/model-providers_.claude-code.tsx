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

function LocalClaudeProxyPage() {
  const { t } = useTranslation(['settings', 'common']);
  const queryClient = useQueryClient();
  const proxy = useQuery({ queryKey: proxyKey, queryFn: api.localClaudeProxy });
  const providers = useModelProvidersQuery('personal');
  const [draftModel, setDraftModel] = useState<string | null>(null);
  const models = (providers.data ?? [])
    .filter((provider) => provider.protocol === 'anthropic/messages' && provider.status === 'connected')
    .flatMap((provider) => provider.models.map((model) => `${provider.name}/${model}`));
  const selectedModel = draftModel ?? proxy.data?.appliedModel ?? '';
  const modelAvailable = models.includes(selectedModel);

  const update = useMutation({
    mutationFn: (model: string | null) => api.updateLocalClaudeProxy({ model }),
    onSuccess(result) {
      queryClient.setQueryData(proxyKey, result);
      setDraftModel(null);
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
              if (modelAvailable && !update.isPending) update.mutate(selectedModel);
            }}
          >
            <p className="text-sm font-medium">{t(proxy.data.enabled ? 'providers.localClaudeProxy.active' : 'providers.localClaudeProxy.inactive')}</p>
            <Field
              label={t('providers.localClaudeProxy.model')}
              htmlFor="local-claude-model"
              error={providers.isError ? t('providers.localClaudeProxy.modelsError') : undefined}
              hint={providers.isSuccess && models.length === 0 ? t('providers.localClaudeProxy.noModels') : undefined}
            >
              <Select value={selectedModel} onValueChange={setDraftModel} disabled={update.isPending || models.length === 0}>
                <SelectTrigger id="local-claude-model"><SelectValue placeholder={t('providers.localClaudeProxy.selectModel')} /></SelectTrigger>
                <SelectContent>
                  {selectedModel && !modelAvailable ? <SelectItem value={selectedModel} disabled>{selectedModel}</SelectItem> : null}
                  {models.map((model) => <SelectItem key={model} value={model}>{model}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
            {update.error ? <p role="alert" className="text-sm text-danger">{update.error.message}</p> : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={!modelAvailable || update.isPending}>{t('providers.localClaudeProxy.apply')}</Button>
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
