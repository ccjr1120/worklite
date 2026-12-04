import { createFileRoute } from '@tanstack/react-router';
import { api } from '@/api/client';
import { ArchitectureCanvas } from '@/features/architecture/architecture-canvas';

export const Route = createFileRoute('/architecture')({
  loader: ({ abortController }) => api.architecture(abortController.signal),
  component: ArchitecturePage,
});

function ArchitecturePage() {
  return <ArchitectureCanvas initialData={Route.useLoaderData()} />;
}
