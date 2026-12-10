import { MobileNavigationButton } from '@/components/workspace/mobile-navigation';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceChrome } from './workspace-chrome';
import { WorkspaceShell } from './workspace-shell';

vi.mock('@/app-version', () => ({ APP_VERSION_LABEL: 'v9.9.9' }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderWorkspace(path: '/chat' | '/model-providers', mobile: boolean) {
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === (mobile ? '(max-width: 767px)' : '(min-width: 1024px)'),
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });

  const root = createRootRoute({ component: WorkspaceShell });
  const chat = createRoute({ getParentRoute: () => root, path: '/chat', component: () => <div>Chat content<MobileNavigationButton /></div> });
  const providers = createRoute({
    getParentRoute: () => root,
    path: '/model-providers',
    component: () => <WorkspaceChrome crumbs={[{ label: 'Provider breadcrumb' }]} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat, providers]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(<RouterProvider router={router} />);
}

it('removes the workspace header in Chat and restores it when leaving Chat', async () => {
  renderWorkspace('/model-providers', false);
  expect(await screen.findByText('Provider breadcrumb')).toBeVisible();

  fireEvent.click(screen.getByRole('link', { name: 'Group Chat' }));
  expect(await screen.findByText('Chat content')).toBeVisible();
  expect(screen.queryByRole('banner')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('link', { name: '模型提供商' }));
  const header = await screen.findByRole('banner');
  expect(within(header).getByText('Provider breadcrumb')).toBeVisible();
  expect(within(header).getByText('搜索')).toBeVisible();
});

it('lets the Chat page host the mobile navigation button without a workspace header', async () => {
  renderWorkspace('/chat', true);
  expect(await screen.findByText('Chat content')).toBeVisible();
  expect(screen.queryByRole('banner')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '打开导航' }));
  const navigation = await screen.findByRole('dialog', { name: '导航' });
  expect(within(navigation).getByRole('link', { name: '模型提供商' })).toBeVisible();
});
