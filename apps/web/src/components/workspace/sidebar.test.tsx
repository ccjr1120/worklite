import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reloadPage } from '@/lib/reload';
import { Sidebar } from './sidebar';

vi.mock('@/app-version', () => ({ APP_VERSION_LABEL: 'v9.9.9' }));

vi.mock('@/lib/reload', () => ({ reloadPage: vi.fn() }));

const routerState = vi.hoisted(() => ({ pathname: '/chat', navigate: vi.fn() }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...props }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useNavigate: () => routerState.navigate,
  useRouterState: ({
    select,
  }: {
    select: (state: { location: { pathname: string } }) => unknown;
  }) => select({ location: { pathname: routerState.pathname } }),
}));

class ResizeObserverStub {
  observe() {}
  disconnect() {}
}

beforeEach(() => {
  vi.clearAllMocks();
  routerState.pathname = '/chat';
  window.localStorage.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderSidebar(
  collapsed: boolean,
  onToggleCollapsed?: () => void,
  onNavigate?: () => void,
) {
  return render(
    <Sidebar
        collapsed={collapsed}
        onToggleCollapsed={onToggleCollapsed}
        onNavigate={onNavigate}
      />,
  );
}

describe('Sidebar', () => {
  it('opens the last active group from the Group Chat entry', () => {
    window.localStorage.setItem('worklite.chat.last-conversation', 'conv_last');
    renderSidebar(false);

    fireEvent.click(screen.getByRole('link', { name: 'Group Chat' }));

    expect(routerState.navigate).toHaveBeenCalledWith({ to: '/chat', search: { conversation: 'conv_last' } });
  });

  it('keeps the default navigation when no group was opened before', () => {
    renderSidebar(false);

    const link = screen.getByRole('link', { name: 'Group Chat' });
    link.addEventListener('click', (event) => event.preventDefault(), { once: true });
    fireEvent.click(link);

    expect(routerState.navigate).not.toHaveBeenCalled();
  });

  it('shows the app version in the expanded sidebar', () => {
    renderSidebar(false);

    const version = screen.getByText('v9.9.9');
    expect(version).toBeVisible();
    expect(version.closest('aside')).not.toBeNull();
  });

  it('keeps the app version visible when the sidebar is collapsed', () => {
    renderSidebar(true);

    expect(screen.getByText('v9.9.9')).toBeVisible();
  });

  it('places the brand and version at the bottom without a refresh tooltip', () => {
    renderSidebar(false);

    const aside = screen.getByText('v9.9.9').closest('aside');
    expect(aside?.querySelector('nav')?.compareDocumentPosition(screen.getByText('v9.9.9'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.queryByText('刷新页面')).not.toBeInTheDocument();
    expect(screen.queryByText('退出登录')).not.toBeInTheDocument();
  });

  it('reloads the page from the brand and version control', () => {
    renderSidebar(false);

    fireEvent.click(screen.getByRole('button', { name: /v9\.9\.9/ }));

    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it('groups the independent guide and architecture links together', () => {
    renderSidebar(false);
    expect(screen.getByRole('link', { name: 'Group Chat' })).toHaveAttribute('href', '/chat');
    const docs = within(screen.getByRole('region', { name: '文档' }));
    expect(docs.getAllByRole('link').map(({ textContent }) => textContent)).toEqual(['使用指南', '技术架构']);
    expect(docs.getByRole('link', { name: '使用指南' })).toHaveAttribute('href', '/guide');
    expect(docs.getByRole('link', { name: '技术架构' })).toHaveAttribute('href', '/architecture');
    expect(screen.getByRole('link', { name: '模型提供商' })).toHaveAttribute('href', '/model-providers');
    expect(screen.getByRole('link', { name: '日志' })).toHaveAttribute('href', '/logs');
  });

  it('marks settings active on the appearance page', () => {
    routerState.pathname = '/settings/appearance';
    renderSidebar(false);
    expect(screen.getByRole('link', { name: '设置' })).toHaveAttribute('aria-current', 'page');
  });

  it('toggles the sidebar from the labeled control', () => {
    const onToggleCollapsed = vi.fn();
    renderSidebar(false, onToggleCollapsed);

    const toggle = screen.getByRole('button', { name: '收起侧边栏' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);

    expect(onToggleCollapsed).toHaveBeenCalledTimes(1);
  });

  it('shows the expand control and hides text when collapsed', () => {
    renderSidebar(true, vi.fn());

    expect(screen.getByRole('button', { name: '展开侧边栏' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('工作区')).not.toBeInTheDocument();
    expect(screen.queryByText('文档')).not.toBeInTheDocument();
    expect(screen.queryByText('配置')).not.toBeInTheDocument();
  });

  it('keeps navigation links clickable when collapsed', () => {
    const onNavigate = vi.fn();
    renderSidebar(true, vi.fn(), onNavigate);

    const providers = screen.getByRole('link', { name: '模型提供商' });
    expect(providers).toHaveAttribute('href', '/model-providers');
    fireEvent.click(providers);

    expect(onNavigate).toHaveBeenCalledTimes(1);
  });
});
