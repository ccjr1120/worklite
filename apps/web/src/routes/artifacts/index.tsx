import { createFileRoute } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { WorkspaceChrome } from '@/components/workspace/workspace-chrome';

export const Route = createFileRoute('/artifacts/')({
  component: ArtifactsIndexPage,
});

function ArtifactsIndexPage() {
  const { t } = useTranslation('artifacts');

  return <WorkspaceChrome crumbs={[{ label: t('title') }]} />;
}
