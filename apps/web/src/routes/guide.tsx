import { createFileRoute, Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { api } from '@/api/client';
import { StreamingMarkdown } from '@/components/ai/streaming-markdown';
import { PageContainer, PageHeading } from '@/components/page-heading';
import { focusRingInset } from '@/components/ui/interaction';
import { WorkspaceChrome } from '@/components/workspace/workspace-chrome';
import { cn } from '@/lib/utils';

export const Route = createFileRoute('/guide')({
  validateSearch: (search: Record<string, unknown>): { section?: string } => ({
    section: typeof search.section === 'string' ? search.section : undefined,
  }),
  loader: ({ abortController }) => api.guide(abortController.signal),
  component: GuidePage,
});

function GuidePage() {
  const { t } = useTranslation('workspace');
  const sections = Route.useLoaderData();
  const { section } = Route.useSearch();
  const selected = sections.find(({ id }) => id === section) ?? sections[0];
  const title = t('nav.guide');

  return (
    <PageContainer width="detail">
      <WorkspaceChrome crumbs={[{ label: t('nav.documentation') }, { label: title }]} />
      <PageHeading title={title} />
      {selected ? (
        <div className="grid min-w-0 gap-6 md:grid-cols-[13rem_minmax(0,1fr)] md:gap-8">
          <nav aria-label="指南目录" className="min-w-0 border-b border-border pb-3 md:border-b-0 md:border-r md:pb-0 md:pr-4">
            <ul className="flex flex-wrap gap-1 md:flex-col">
              {sections.map(({ id, title: sectionTitle }) => {
                const active = id === selected.id;
                return (
                  <li key={id} className="min-w-0">
                    <Link
                      to="/guide"
                      search={{ section: id }}
                      aria-current={active ? 'page' : undefined}
                      className={cn(
                        'block break-words rounded-md px-3 py-2 text-sm',
                        active ? 'bg-surface-subtle font-medium text-foreground' : 'text-muted-foreground hover:bg-surface-subtle hover:text-foreground',
                        focusRingInset,
                      )}
                    >
                      {sectionTitle}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
          <article aria-label={selected.title} className="min-w-0 max-w-[80ch]">
            <StreamingMarkdown content={selected.markdown} className="[&_h2:first-child]:mt-0" />
          </article>
        </div>
      ) : <p className="text-sm text-muted-foreground">暂无指南内容。</p>}
    </PageContainer>
  );
}
