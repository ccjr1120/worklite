import { createFileRoute } from '@tanstack/react-router';
import type { ArchitectureConfiguration } from '@worklite/contracts';
import { apiRequest } from '@/api/client';
import { architectureDocument } from '@/features/architecture/diagram';

export const Route = createFileRoute('/architecture')({
  loader: ({ abortController }) => apiRequest<ArchitectureConfiguration>('/api/architecture', {
    signal: abortController.signal,
    cache: 'no-store',
  }),
  component: ArchitecturePage,
});

function ArchitecturePage() {
  const configuration = Route.useLoaderData();
  return <iframe title="Chat 与 coder 实例钩子装配图" className="block h-dvh w-full border-0" sandbox="allow-scripts" srcDoc={architectureDocument(configuration)} />;
}
