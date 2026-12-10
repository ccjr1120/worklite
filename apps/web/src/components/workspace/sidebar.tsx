import { Link, useRouterState } from '@tanstack/react-router';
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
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
        onClick={onNavigate}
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

  return (
    <aside className={cn('flex h-full shrink-0 flex-col border-r border-border bg-surface transition-[width] duration-[280ms] ease-[var(--ease-out)]', collapsed ? 'w-14' : 'w-[240px]')}>
      <div className={cn('shrink-0 border-b border-border p-2', collapsed && 'px-1.5')}>
        <Tooltip>
          <TooltipTrigger
            render={(
              <button
                type="button"
                onClick={reloadPage}
                aria-label={`刷新页面 · ${APP_VERSION_LABEL}`}
                className={cn(
                  'wl-press flex w-full items-center gap-2.5 rounded-sm p-1.5 text-left hover:bg-surface-subtle',
                  collapsed && 'flex-col justify-center gap-1 px-0',
                  focusRingInset,
                )}
              />
            )}
          >
            <WorkLiteMark className="size-8 shrink-0" />
            {!collapsed ? <span className="text-sm font-semibold tracking-[-0.3px]">WorkLite</span> : null}
            <span className={cn('font-mono text-muted-foreground', collapsed ? 'text-[10px] leading-none' : 'ml-auto truncate text-[11px]')}>
              {APP_VERSION_LABEL}
            </span>
          </TooltipTrigger>
          {collapsed ? <TooltipContent side="right">刷新页面</TooltipContent> : null}
        </Tooltip>
      </div>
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
      {remoteSession ? (
        <form action="/worklite/logout" method="post" className="border-t border-border p-2">
          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  type="submit"
                  variant="ghost"
                  aria-label="退出登录"
                  className={cn('w-full text-muted-foreground', !collapsed && 'justify-start')}
                />
              )}
            >
              <LogOut aria-hidden="true" />
              {!collapsed ? '退出登录' : null}
            </TooltipTrigger>
            {collapsed ? <TooltipContent side="right">退出登录</TooltipContent> : null}
          </Tooltip>
        </form>
      ) : null}
      {onToggleCollapsed ? (
        <div className={cn('flex h-14 shrink-0 items-center border-t border-border px-2', collapsed ? 'justify-center px-1.5' : 'justify-between pl-3')}>
          {!collapsed ? <span className="text-[11px] font-medium text-muted-foreground">导航</span> : null}
          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-compact"
                  onClick={onToggleCollapsed}
                  aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
                  aria-expanded={!collapsed}
                  aria-controls="workspace-sidebar-navigation"
                  className="text-muted-foreground hover:text-foreground"
                />
              )}
            >
              {collapsed ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
            </TooltipTrigger>
            <TooltipContent side="right">{collapsed ? '展开侧边栏' : '收起侧边栏'}</TooltipContent>
          </Tooltip>
        </div>
      ) : null}
    </aside>
  );
}

export { Sidebar };
