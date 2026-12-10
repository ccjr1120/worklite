import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import {
  BookOpen,
  KeyRound,
  LogOut,
  MessageSquareText,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  Settings,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { APP_VERSION_LABEL } from '@/app-version';
import { Button } from '@/components/ui/button';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@ui-sdk/react/hover-card';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { focusRingInset } from '@/components/ui/interaction';
import { WorkLiteMark } from '@/components/worklite-mark';
import { chatEntrySearch } from '@/features/chat/last-conversation-storage';
import { reloadPage } from '@/lib/reload';
import { cn } from '@/lib/utils';

const navigationGroups = [
  {
    id: 'workspace',
    label: '工作区',
    items: [
      { id: 'chat', label: 'Group Chat', to: '/chat', icon: MessageSquareText },
    ],
  },
  {
    id: 'documentation',
    label: '文档',
    items: [
      { id: 'guide', label: '使用指南', to: '/guide', icon: BookOpen },
      { id: 'architecture', label: '技术架构', to: '/architecture', icon: Network },
    ],
  },
  {
    id: 'configuration',
    label: '配置',
    items: [
      { id: 'providers', label: '模型提供商', to: '/model-providers', icon: KeyRound },
      { id: 'logs', label: '日志', to: '/logs', icon: ScrollText },
      { id: 'settings', label: '设置', to: '/settings/appearance', icon: Settings },
    ],
  },
] as const;

type NavItem = (typeof navigationGroups)[number]['items'][number];

function Sidebar({
  collapsed,
  onNavigate,
  onToggleCollapsed,
}: {
  collapsed: boolean;
  onNavigate?: () => void;
  onToggleCollapsed?: () => void;
}) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const navigate = useNavigate();
  const [remoteSession, setRemoteSession] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetch('/worklite/session', { signal: controller.signal }).then((response) => {
      if (response.status === 204) setRemoteSession(true);
    }).catch(() => { /* The local workspace has no remote login. */ });
    return () => controller.abort();
  }, []);

  function primaryActive(id: NavItem['id'], to: string) {
    if (id === 'settings') return pathname.startsWith('/settings');
    return pathname === to || pathname.startsWith(`${to}/`);
  }

  function primaryLink(item: NavItem) {
    const active = primaryActive(item.id, item.to);
    const label = item.label;
    const content = (
      <Link
        to={item.to}
        onClick={(event) => {
          onNavigate?.();
          if (item.id !== 'chat' || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          // Resume the group the user was last in instead of the default view.
          const search = chatEntrySearch();
          if (!search.conversation) return;
          event.preventDefault();
          void navigate({ to: '/chat', search });
        }}
        aria-label={label}
        className={cn(
          'wl-press flex h-8 items-center gap-2.5 rounded-sm px-2.5 text-[13px]',
          collapsed && 'justify-center px-0',
          active ? 'bg-surface-subtle font-medium text-foreground' : 'text-body hover:bg-surface-subtle hover:text-foreground',
          focusRingInset,
        )}
        aria-current={active ? 'page' : undefined}
      >
        <span className="relative flex shrink-0">
          <item.icon className="size-4" strokeWidth={1.75} aria-hidden="true" />
        </span>
        {!collapsed ? <span className="min-w-0 flex-1 truncate">{label}</span> : null}
      </Link>
    );
    return collapsed ? <Tooltip><TooltipTrigger render={content} /><TooltipContent side="right">{label}</TooltipContent></Tooltip> : content;
  }

  const brand = (
    <button
      type="button"
      onClick={reloadPage}
      aria-label={`WorkLite ${APP_VERSION_LABEL}`}
      className={cn(
        'wl-press flex w-full items-center gap-2.5 rounded-sm p-1.5 text-left hover:bg-surface-subtle',
        collapsed && 'flex-col justify-center gap-1 px-0',
        focusRingInset,
      )}
    >
      <WorkLiteMark className="size-8 shrink-0" />
      {!collapsed ? <span className="text-sm font-semibold tracking-[-0.3px]">WorkLite</span> : null}
      <span className={cn('font-mono text-muted-foreground', collapsed ? 'text-[10px] leading-none' : 'ml-auto truncate text-[11px]')}>
        {APP_VERSION_LABEL}
      </span>
    </button>
  );

  return (
    <aside className={cn('group/sidebar relative flex h-full shrink-0 flex-col border-r border-border bg-surface transition-[width] duration-[280ms] ease-[var(--ease-out)]', collapsed ? 'w-14' : 'w-[240px]')}>
      <nav id="workspace-sidebar-navigation" className="relative flex-1 overflow-y-auto px-2 pb-3 pt-3" aria-label="导航">
        <div className="flex flex-col gap-5">
          {navigationGroups.map((group, groupIndex) => (
            <section
              key={group.id}
              aria-label={collapsed ? group.label : undefined}
              aria-labelledby={collapsed ? undefined : `sidebar-${group.id}`}
              className="flex flex-col gap-0.5"
            >
              {collapsed ? (
                groupIndex > 0 ? <div className="mx-2 mb-2 h-px bg-border" aria-hidden="true" /> : null
              ) : (
                <p id={`sidebar-${group.id}`} className="px-2.5 pb-1.5 text-[11px] font-medium text-muted-foreground">
                  {group.label}
                </p>
              )}
              <ul className="flex flex-col gap-0.5">
                {group.items.map((item) => <li key={item.id}>{primaryLink(item)}</li>)}
              </ul>
            </section>
          ))}
        </div>
      </nav>
      <div className={cn('shrink-0 border-t border-border p-2', collapsed && 'px-1.5')}>
        {remoteSession ? (
          <HoverCard>
            <HoverCardTrigger render={brand} />
            <HoverCardContent
              side="right"
              align="end"
              sideOffset={8}
              className="wl-popup z-50 rounded-sm border border-border bg-surface p-1 shadow-md"
            >
              <form action="/worklite/logout" method="post">
                <Button type="submit" variant="ghost" className="w-full justify-start text-muted-foreground">
                  <LogOut aria-hidden="true" />
                  退出登录
                </Button>
              </form>
            </HoverCardContent>
          </HoverCard>
        ) : brand}
      </div>
      {onToggleCollapsed ? (
        <Tooltip>
          <TooltipTrigger
            render={(
              <button
                type="button"
                onClick={onToggleCollapsed}
                aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
                aria-expanded={!collapsed}
                aria-controls="workspace-sidebar-navigation"
                className={cn(
                  'absolute -right-3 top-1/2 z-10 flex size-6 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-surface text-muted-foreground opacity-0 shadow-sm transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/sidebar:opacity-100',
                  focusRingInset,
                )}
              />
            )}
          >
            {collapsed ? <PanelLeftOpen className="size-3.5" aria-hidden="true" /> : <PanelLeftClose className="size-3.5" aria-hidden="true" />}
          </TooltipTrigger>
          <TooltipContent side="right">{collapsed ? '展开侧边栏' : '收起侧边栏'}</TooltipContent>
        </Tooltip>
      ) : null}
    </aside>
  );
}

export { Sidebar };
