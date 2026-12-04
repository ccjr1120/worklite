import { useQuery } from '@tanstack/react-query';
import type { ArchitectureConfiguration } from '@worklite/contracts';
import { useEffect, useRef } from 'react';
import { api } from '@/api/client';
import { architectureDocument, architectureViewport, viewportKey, viewportMessage, type ArchitectureViewport } from './diagram';

function readViewport(): ArchitectureViewport | undefined {
  try { return architectureViewport(JSON.parse(localStorage.getItem(viewportKey) ?? 'null')); }
  catch { /* Storage can be disabled, or contain invalid data. */ }
}

export function ArchitectureCanvas({ initialData }: { initialData: ArchitectureConfiguration }) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const lastViewport = useRef<ArchitectureViewport | undefined>(undefined);
  const { data } = useQuery({
    queryKey: ['architecture'],
    queryFn: ({ signal }) => api.architecture(signal),
    initialData,
    refetchInterval: 5_000,
    staleTime: 5_000,
    refetchOnWindowFocus: true,
  });

  useEffect(() => {
    const frame = iframe.current;
    if (!frame) return;
    function saveViewport(event: MessageEvent) {
      if (!event.source || event.source !== frame?.contentWindow || event.origin !== 'null' || event.data?.type !== viewportMessage) return;
      const viewport = architectureViewport(event.data.viewport);
      if (!viewport) return;
      lastViewport.current = viewport;
      try { localStorage.setItem(viewportKey, JSON.stringify(viewport)); }
      catch { /* Keep the current view across configuration refreshes in this tab. */ }
    }

    window.addEventListener('message', saveViewport);
    frame.srcdoc = architectureDocument(data, lastViewport.current ?? readViewport());
    return () => window.removeEventListener('message', saveViewport);
  }, [data]);

  return (
    <iframe
      ref={iframe}
      title="Agent 运行架构图"
      className="block h-dvh w-full border-0"
      sandbox="allow-scripts"
    />
  );
}
