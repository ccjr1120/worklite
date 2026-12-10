import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reloadPage } from '@/lib/reload';
import { Sidebar } from './sidebar';

vi.mock('@/app-version', () => ({ APP_VERSION_LABEL: 'v9.9.9' }));

vi.mock('@/lib/reload', () => ({ reloadPage: vi.fn() }));

const routerState = vi.hoisted(() => ({ pathname: '/chat' }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...props }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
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
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderSidebar(onNavigate?: () => void) {
  return render(<Sidebar onNavigate={onNavigate} />);
}

describe('Sidebar', () => {
  it('puts the brand and version at the bottom of the sidebar', () => {
    renderSidebar();

    const version = screen.getByText('v9.9.9');
    expect(version).toBeVisible();
    const aside = version.closest('aside');
    expect(aside).not.toBeNull();
    expect(aside?.lastElementChild).toContainElement(version);
  });

  it('reloads the page from the brand button without a tooltip', () => {
    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: /v9\.9\.9/ }));

    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('刷新页面')).not.toBeInTheDocument();
  });

  it('has no collapse control and no logout entry for a local session', () => {
    renderSidebar();

    expect(screen.queryByRole('button', { name: /侧边栏/ })).not.toBeInTheDocument();
    expect(screen.queryByText('退出登录')).not.toBeInTheDocument();
  });

  it('groups the independent guide and architecture links together', () => {
    renderSidebar();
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
    renderSidebar();
    expect(screen.getByRole('link', { name: '设置' })).toHaveAttribute('aria-current', 'page');
  });

  it('notifies the caller when a navigation link is clicked', () => {
    const onNavigate = vi.fn();
    renderSidebar(onNavigate);

    fireEvent.click(screen.getByRole('link', { name: '模型提供商' }));

    expect(onNavigate).toHaveBeenCalledTimes(1);
  });
});
