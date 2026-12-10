import { useEffect, useState } from 'react';
import { Outlet, useRouterState } from '@tanstack/react-router';
import { Sidebar } from '@/components/workspace/sidebar';
import { ContextBar } from '@/components/workspace/context-bar';
import { CommandMenu } from '@/components/workspace/command-menu';
import { OfflineBanner } from '@/components/workspace/offline-banner';
import { workspaceSlots } from '@/components/workspace/workspace-chrome';
import {
  readSidebarCollapsedPreference,
  storeSidebarCollapsedPreference,
} from '@/components/workspace/sidebar-preference';
import { MobileNavigationButton, MobileNavigationContext } from '@/components/workspace/mobile-navigation';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useMediaQuery } from '@/hooks/use-media-query';
import { cn } from '@/lib/utils';

function WorkspaceShell() {
  const isChat = useRouterState({
    select: (state) => state.matches.some((match) => match.routeId === '/chat'),
  });
  const isWide = useMediaQuery('(min-width: 1024px)');
  const isMobile = useMediaQuery('(max-width: 767px)');
  const [collapsedPreference, setCollapsedPreference] = useState<boolean | null>(
    readSidebarCollapsedPreference,
  );
  const collapsed = collapsedPreference ?? (!isWide && !isMobile);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);

  function toggleSidebar() {
    const nextCollapsed = !collapsed;
    setCollapsedPreference(nextCollapsed);
    storeSidebarCollapsedPreference(nextCollapsed);
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandOpen((open) => !open);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const openNavigation = isMobile ? () => setMobileNavOpen(true) : null;

  return (
    <div className="wl-workspace flex flex-col bg-background">
      <a href="#workspace-main" className="wl-skip-link">跳转到主要内容</a>
      <OfflineBanner />
      <MobileNavigationContext.Provider value={openNavigation}>
      <div className="flex min-h-0 flex-1">
        {isMobile ? (
          <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
            <SheetContent side="left" closeButton={false} className="w-[240px] max-w-[85vw] p-0 sm:max-w-[240px]">
              <SheetHeader className="sr-only">
                <SheetTitle>导航</SheetTitle>
              </SheetHeader>
              <Sidebar collapsed={false} onNavigate={() => setMobileNavOpen(false)} />
            </SheetContent>
          </Sheet>
        ) : (
          <Sidebar collapsed={collapsed} onToggleCollapsed={toggleSidebar} />
        )}
        <div className="wl-workspace-panel flex min-h-0 min-w-0 flex-1 flex-col">
          {isChat ? null : (
            <ContextBar
              navigation={<MobileNavigationButton />}
              breadcrumbs={<div id={workspaceSlots.crumbs} className="min-w-0" />}
              status={<div id={workspaceSlots.status} className="flex items-center" />}
              primaryAction={<div id={workspaceSlots.actions} className="flex items-center gap-2" />}
              onOpenCommand={() => setCommandOpen(true)}
            />
          )}
          <main
            id="workspace-main"
            tabIndex={-1}
            className={cn(
              'wl-page relative min-h-0 min-w-0 flex-1 outline-none',
              isChat ? 'overflow-hidden' : 'overflow-auto [scrollbar-gutter:stable]',
            )}
          >
            <Outlet />
          </main>
        </div>
      </div>
      </MobileNavigationContext.Provider>
      <CommandMenu open={commandOpen} onOpenChange={setCommandOpen} />
    </div>
  );
}

export { WorkspaceShell };
