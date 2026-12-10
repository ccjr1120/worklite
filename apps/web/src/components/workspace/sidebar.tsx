import { Link, useRouterState } from '@tanstack/react-router';
import {
  BookOpen,
  KeyRound,
  LogOut,
  MessageSquareText,
  Network,
  ScrollText,
  Settings,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { APP_VERSION_LABEL } from '@/app-version';
import { Button } from '@/components/ui/button';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@ui-sdk/react/hover-card';
import { focusRingInset } from '@/components/ui/interaction';
import { WorkLiteMark } from '@/components/worklite-mark';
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

function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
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
    return (
      <Link
        to={item.to}
        onClick={onNavigate}
        className={cn(
          'wl-press flex flex-col items-center gap-1 rounded-sm px-1 py-2 text-[11px] leading-none',
          active ? 'bg-surface-subtle font-medium text-foreground' : 'text-body hover:bg-surface-subtle hover:text-foreground',
          focusRingInset,
        )}
        aria-current={active ? 'page' : undefined}
      >
        <item.icon className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        <span className="max-w-full truncate">{item.label}</span>
      </Link>
    );
  }

  const brand = (
    <button
      type="button"
      onClick={reloadPage}
      aria-label={`WorkLite ${APP_VERSION_LABEL}`}
      className={cn('wl-press flex w-full flex-col items-center gap-1 rounded-sm p-1.5 hover:bg-surface-subtle', focusRingInset)}
    >
      <WorkLiteMark className="size-8 shrink-0" />
      <span className="max-w-full truncate font-mono text-[10px] leading-none text-muted-foreground">{APP_VERSION_LABEL}</span>
    </button>
  );

  return (
    <aside className="flex h-full w-[72px] shrink-0 flex-col border-r border-border bg-surface">
      <nav className="flex-1 overflow-y-auto px-1.5 py-3" aria-label="导航">
        <div className="flex flex-col gap-3">
          {navigationGroups.map((group, groupIndex) => (
            <section key={group.id} aria-label={group.label} className="flex flex-col gap-0.5">
              {groupIndex > 0 ? <div className="mx-2 mb-2 h-px bg-border" aria-hidden="true" /> : null}
              <ul className="flex flex-col gap-0.5">
                {group.items.map((item) => <li key={item.id}>{primaryLink(item)}</li>)}
              </ul>
            </section>
          ))}
        </div>
      </nav>
      <div className="shrink-0 border-t border-border p-1.5">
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
    </aside>
  );
}

export { Sidebar };
