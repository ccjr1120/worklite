import { useQuery } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/api/client';
import { queryClient } from '@/lib/query-client';
import { cn } from '@/lib/utils';
import { ChatPane } from './chat-pane';
import { SettingsDialog, type SettingsSection } from './settings-dialog';
import { isSettled } from './terminal-format';
import { TerminalSidebar } from './terminal-sidebar';

const codersQueryKey = ['chat-coders'] as const;
// The CLI shows its task sidebar from 100 columns and the task detail column from 140.
const SIDEBAR_MIN_WIDTH = 780;
const DETAILS_MIN_WIDTH = 1100;

const settingsSection = (view: unknown): SettingsSection | null => view === 'channels' || view === 'configuration' || view === 'memories' ? view : null;

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Chat laid out as the WorkLite CLI: task sidebar on the left, one or two stacked chat panes on the right. */
function ChatWorkspace() {
  const navigate = useNavigate();
  const locationSearch = useRouterState({ select: (state) => state.location.search as Record<string, unknown> });
  const [rootRef, width] = useWidth();
  const coders = useQuery({ queryKey: codersQueryKey, queryFn: api.chatCoders, refetchInterval: 2_000 });
  const refreshCoders = useCallback(async () => (await queryClient.fetchQuery({ queryKey: codersQueryKey, queryFn: api.chatCoders, staleTime: 0 })).items, []);
  const [selectedCoderId, setSelectedCoderId] = useState<string>();
  const [split, setSplit] = useState(false);
  const [lowerMounted, setLowerMounted] = useState(false);
  const [active, setActive] = useState<'Upper' | 'Lower'>('Upper');
  const [sessions, setSessions] = useState<{ Upper: string | null; Lower: string | null }>({ Upper: null, Lower: null });
  const viewSection = settingsSection(locationSearch.view);
  const [section, setSection] = useState<SettingsSection>(viewSection ?? 'configuration');

  useEffect(() => { if (viewSection) setSection(viewSection); }, [viewSection]);

  const navigateSettings = useCallback((view: SettingsSection | 'conversation') => void navigate({ to: '/chat', search: (previous: Record<string, unknown>) => ({ ...previous, view }) as never }), [navigate]);
  const openSettings = useCallback(() => navigateSettings(section), [navigateSettings, section]);
  const onUpperSession = useCallback((id: string | null) => setSessions((current) => ({ ...current, Upper: id })), []);
  const onLowerSession = useCallback((id: string | null) => setSessions((current) => ({ ...current, Lower: id })), []);
  const openSplit = useCallback(() => { setLowerMounted(true); setSplit(true); setActive('Lower'); }, []);
  const closeSplit = useCallback(() => { setSplit(false); setActive('Upper'); }, []);

  const running = (coders.data?.items ?? []).filter((coder) => !isSettled(coder.status));
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'F6' && split) {
        event.preventDefault();
        setActive((current) => current === 'Upper' ? 'Lower' : 'Upper');
        return;
      }
      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown') && running.length) {
        event.preventDefault();
        const index = Math.max(0, running.findIndex((coder) => coder.id === selectedCoderId));
        const next = running[Math.max(0, Math.min(running.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)))];
        if (next) setSelectedCoderId(next.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [split, running, selectedCoderId]);

  const showSidebar = Boolean(coders.data) && width >= SIDEBAR_MIN_WIDTH;
  const pane = (side: 'Upper' | 'Lower') => ({
    side, split, focused: active === side, onFocus: () => setActive(side),
    otherSessionId: sessions[side === 'Upper' ? 'Lower' : 'Upper'],
    onSplit: openSplit, onUnsplit: closeSplit, onOpenSettings: openSettings, refreshCoders,
  });

  return (
    <div ref={rootRef} className="wl-terminal flex h-full min-h-0 select-text">
      {showSidebar ? <TerminalSidebar coders={coders.data?.items ?? []} selectedId={selectedCoderId} onSelect={setSelectedCoderId} wide={width >= DETAILS_MIN_WIDTH} /> : null}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className={cn('flex min-h-0 flex-1 flex-col', !split && active !== 'Upper' && 'hidden')}><ChatPane {...pane('Upper')} primary onSessionChange={onUpperSession} /></div>
        {lowerMounted ? (
          <div className={cn('flex min-h-0 flex-1 flex-col', split && 'border-t', !split && active !== 'Lower' && 'hidden')}>
            <ChatPane {...pane('Lower')} primary={false} onSessionChange={onLowerSession} />
          </div>
        ) : null}
      </div>
      <SettingsDialog open={Boolean(viewSection)} section={section}
        onOpenChange={(open) => { if (!open) navigateSettings('conversation'); }}
        onSectionChange={(next) => { setSection(next); navigateSettings(next); }} />
    </div>
  );
}

export { ChatWorkspace };
