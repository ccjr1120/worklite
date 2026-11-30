import { useQuery } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/api/client';
import { queryClient } from '@/lib/query-client';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';
import { ChatPane } from './chat-pane';
import { SettingsDialog, type SettingsSection } from './settings-dialog';
import { isSettled } from './terminal-format';
import { TerminalSidebar } from './terminal-sidebar';

const codersQueryKey = ['chat-coders'] as const;
const settingsSection = (view: unknown): SettingsSection | null => view === 'channels' || view === 'configuration' || view === 'memories' ? view : null;

function ChatWorkspace() {
  const navigate = useNavigate();
  const locationSearch = useRouterState({ select: (state) => state.location.search as Record<string, unknown> });
  const [tasksOpen, setTasksOpen] = useState(false);
  const [taskFocusTarget, setTaskFocusTarget] = useState<HTMLElement | null>(null);
  function openTasks() {
    setTaskFocusTarget(document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setTasksOpen(true);
  }
  const coders = useQuery({ queryKey: codersQueryKey, queryFn: api.chatCoders, refetchInterval: tasksOpen ? 2_000 : 5_000 });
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
      if (event.key === 'F6' && split && !tasksOpen) {
        event.preventDefault();
        setActive((current) => current === 'Upper' ? 'Lower' : 'Upper');
        return;
      }
      if (tasksOpen && event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown') && running.length) {
        event.preventDefault();
        const index = Math.max(0, running.findIndex((coder) => coder.id === selectedCoderId));
        const next = running[Math.max(0, Math.min(running.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)))];
        if (next) setSelectedCoderId(next.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [split, running, selectedCoderId, tasksOpen]);

  function openTaskConversation(id: string) {
    const inLowerPane = sessions.Lower === id && lowerMounted;
    const editor = document.getElementById(inLowerPane ? 'chat-input-Lower' : 'chat-input-Upper');
    if (tasksOpen) setTaskFocusTarget(editor);
    else editor?.focus();
    setTasksOpen(false);
    if (inLowerPane) { setSplit(true); setActive('Lower'); return; }
    setActive('Upper');
    void navigate({ to: '/chat', search: { view: 'conversation', conversation: id } });
  }
  const waiting = running.filter((coder) => coder.status === 'waiting_for_input' && coder.conversationId);
  const pane = (side: 'Upper' | 'Lower') => ({
    side, split, focused: active === side, onFocus: () => setActive(side),
    otherSessionId: sessions[side === 'Upper' ? 'Lower' : 'Upper'],
    onOpenTasks: openTasks, needsReply: waiting.length > 0,
    onOpenAttention: () => {
      const owners = new Set(waiting.map((coder) => coder.conversationId));
      const [id] = owners;
      if (owners.size === 1 && id) openTaskConversation(id); else openTasks();
    },
    onSplit: openSplit, onUnsplit: closeSplit, onOpenSettings: openSettings, refreshCoders,
  });

  return (
    <div className="wl-terminal flex h-full min-h-0 select-text">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className={cn('flex min-h-0 flex-1 flex-col', !split && active !== 'Upper' && 'hidden')}><ChatPane {...pane('Upper')} primary onSessionChange={onUpperSession} /></div>
        {lowerMounted ? (
          <div className={cn('flex min-h-0 flex-1 flex-col', split && 'border-t', !split && active !== 'Lower' && 'hidden')}>
            <ChatPane {...pane('Lower')} primary={false} onSessionChange={onLowerSession} />
          </div>
        ) : null}
      </div>
      <Sheet open={tasksOpen} onOpenChange={setTasksOpen}>
        <SheetContent className="wl-terminal sm:max-w-lg" aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            if (taskFocusTarget?.isConnected) { event.preventDefault(); taskFocusTarget.focus(); }
          }}>
          <SheetHeader><SheetTitle>后台任务</SheetTitle></SheetHeader>
          {coders.isError ? <button type="button" className="m-5 text-brand" onClick={() => void coders.refetch()}>加载失败，重试</button>
            : coders.data ? <TerminalSidebar coders={coders.data.items} selectedId={selectedCoderId} onSelect={setSelectedCoderId} onOpenConversation={openTaskConversation} />
            : <p role="status" className="px-5">正在加载任务…</p>}
        </SheetContent>
      </Sheet>
      <SettingsDialog open={Boolean(viewSection)} section={section}
        onOpenChange={(open) => { if (!open) navigateSettings('conversation'); }}
        onSectionChange={(next) => { setSection(next); navigateSettings(next); }} />
    </div>
  );
}

export { ChatWorkspace };
