import { useState } from 'react';
import { CollectionToolbar } from '@/components/collection-toolbar';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Plus, Network } from 'lucide-react';
import { useAgentsQuery } from '@/api/queries';
import { Button } from '@/components/ui/button';
import { WorkspaceChrome } from '@/components/workspace/workspace-chrome';
import { PageHeading } from '@/components/page-heading';
import { ErrorState } from '@/components/error-state';
import { EmptyState } from '@/components/empty-state';

export const Route = createFileRoute('/agents/')({ component: AgentsPage });

function AgentsPage() {
  const { t } = useTranslation('agents');
  const [search, setSearch] = useState('');
  const query = useAgentsQuery();
  const agents = (query.data ?? []).filter((agent) => agent.kind === 'custom');
  const children = new Set(agents.flatMap((agent) => agent.collaboration?.subAgentIds ?? []));
  const topLevelAgents = agents.filter((agent) => !children.has(agent.id));
  const term = search.trim().toLocaleLowerCase();
  const visible = topLevelAgents.filter((agent) => !term || `${agent.name} ${agent.responsibility ?? ''}`.toLocaleLowerCase().includes(term));
  return <div className="mx-auto w-full max-w-5xl px-4 py-6 md:px-6">
    <WorkspaceChrome crumbs={[{ label: t('title') }]} actions={<>
      <Button asChild variant="secondary" size="compact">
        <Link to="/agents/architecture"><Network className="size-4" />架构图</Link>
      </Button>
      <Button asChild size="compact">
        <Link to="/agents/$agentId" params={{ agentId: 'new' }}><Plus className="size-4" />{t('create')}</Link>
      </Button>
    </>} />
    <PageHeading className="wl-directory-title" title="这件事，交给谁？" />
    <CollectionToolbar className="mt-6" search={search} onSearchChange={setSearch} placeholder={t('search')} />
    {query.isError ? <ErrorState title={t('title')} description={t('loadFailed')} onAction={() => void query.refetch()} /> : query.isLoading ? <p className="mt-6 text-sm text-muted-foreground">{t('loading')}</p> : !topLevelAgents.length ? <EmptyState title={t('empty')} description={t('emptyDescription')} /> : !visible.length ? <EmptyState className="mt-6" title={t('noMatches')} description={t('noMatchesDescription')} /> : <ul className="wl-agent-directory">{visible.map((agent) => (
      <li key={agent.id}>
        <Link to="/agents/$agentId" params={{ agentId: agent.id }} className="wl-agent-name">{agent.name}</Link>
        <p>{agent.responsibility?.trim() || t('noResponsibility')}</p>
        <Link to="/chat" search={{ view: 'conversation', agentId: agent.id }} className="wl-delegate" aria-label={'委派给 ' + agent.name}>
          委派任务 <ArrowUpRight size={16} aria-hidden="true" />
        </Link>
      </li>
    ))}</ul>}
  </div>;
}
