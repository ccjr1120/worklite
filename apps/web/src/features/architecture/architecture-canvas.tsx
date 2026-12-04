import { useQuery } from '@tanstack/react-query';
import type { ArchitectureConfiguration } from '@worklite/contracts';
import { api } from '@/api/client';
import { architectureDocument } from './diagram';

export function ArchitectureCanvas({ initialData }: { initialData: ArchitectureConfiguration }) {
  const { data } = useQuery({
    queryKey: ['architecture'],
    queryFn: ({ signal }) => api.architecture(signal),
    initialData,
    refetchInterval: 5_000,
    staleTime: 5_000,
    refetchOnWindowFocus: true,
  });
  return (
    <iframe
      title="Agent 运行架构图"
      className="block h-dvh w-full border-0"
      sandbox="allow-scripts"
      srcDoc={architectureDocument(data)}
    />
  );
}
