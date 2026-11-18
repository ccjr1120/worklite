import { createFileRoute } from '@tanstack/react-router';
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isLocalAntigravityProxy } from '@worklite/contracts';
import { api } from '@/api/client';
import { useModelProvidersQuery } from '@/api/queries';
import { AntigravityLogin } from '@/components/antigravity-login';
import { PageContainer, PageHeading } from '@/components/page-heading';
import { ProviderNavigation } from '@/components/provider-navigation';
import { Button } from '@/components/ui/button';
import { WorkspaceChrome } from '@/components/workspace/workspace-chrome';
import { queryClient } from '@/lib/query-client';

export const Route = createFileRoute('/model-providers_/antigravity')({ component: AntigravityAccountsPage });

function AntigravityAccountsPage() {
  const { t } = useTranslation('settings');
  const [syncing, setSyncing] = useState(false);
  const [result, setResult] = useState<{ count: number } | { error: string }>();
  const { data: providers = [] } = useModelProvidersQuery('personal');
  const models = providers.find((provider) => provider.name === 'antigravity' && isLocalAntigravityProxy(provider))?.models ?? [];

  async function syncModels() {
    setSyncing(true);
    setResult(undefined);
    try {
      const response = await api.syncAntigravityModels();
      await queryClient.invalidateQueries({ queryKey: ['model-providers'] });
      setResult({ count: response.models.length });
    } catch (error) {
      setResult({ error: error instanceof Error ? error.message : t('providers.modelsFetchFailed') });
    } finally {
      setSyncing(false);
    }
  }

  return (
    <PageContainer>
      <WorkspaceChrome crumbs={[{ label: t('providers.title'), to: '/model-providers' }, { label: t('providers.antigravity.title') }]} />
      <ProviderNavigation />
      <PageHeading title={t('providers.antigravity.title')} description={t('providers.antigravity.description')} />
      <AntigravityLogin />
      <section aria-labelledby="antigravity-models" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="antigravity-models" className="text-base font-semibold">{t('providers.models')}</h2>
          <Button variant="secondary" size="compact" onClick={() => void syncModels()} disabled={syncing}>
            <RefreshCw className={syncing ? 'size-4 motion-safe:animate-spin' : 'size-4'} aria-hidden="true" />
            {syncing ? t('providers.fetchingModels') : t('providers.antigravity.syncModels')}
          </Button>
        </div>
        {result && ('error' in result
          ? <p role="alert" className="text-sm text-danger">{result.error}</p>
          : <p role="status" className="text-sm text-muted-foreground">{t('providers.antigravity.modelsSynced', { count: result.count })}</p>)}
        {models.length ? (
          <ul className="divide-y divide-border rounded-md border border-border">
            {models.map((model) => <li key={model} className="break-all px-3 py-2 font-mono text-sm">{model}</li>)}
          </ul>
        ) : null}
      </section>
    </PageContainer>
  );
}
