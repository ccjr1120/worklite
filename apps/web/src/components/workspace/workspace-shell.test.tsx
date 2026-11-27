import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import '@/i18n/config';
import { TooltipProvider } from '@/components/ui/tooltip';
import { WorkspaceChrome } from './workspace-chrome';
import { WorkspaceShell } from './workspace-shell';

vi.mock('@/api/queries', () => ({ useAgentsQuery: () => ({ data: [] }) }));
vi.mock('@/app-version', () => ({ APP_VERSION_LABEL: 'v9.9.9' }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderWorkspace(path: '/chat' | '/skills', mobile: boolean) {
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
  const chat = createRoute({ getParentRoute: () => root, path: '/chat', component: () => <div>Chat content</div> });
  const skills = createRoute({
    getParentRoute: () => root,
    path: '/skills',
    component: () => <WorkspaceChrome crumbs={[{ label: 'Skills breadcrumb' }]} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat, skills]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(<TooltipProvider><RouterProvider router={router} /></TooltipProvider>);
}

it('removes the workspace header in Chat and restores it when leaving Chat', async () => {
  renderWorkspace('/skills', false);
  expect(await screen.findByText('Skills breadcrumb')).toBeVisible();

  fireEvent.click(screen.getByRole('link', { name: 'Chat' }));
  expect(await screen.findByText('Chat content')).toBeVisible();
  expect(screen.queryByRole('banner')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('link', { name: '技能' }));
  const header = await screen.findByRole('banner');
  expect(within(header).getByText('Skills breadcrumb')).toBeVisible();
  expect(within(header).getByText('搜索')).toBeVisible();
});

it('keeps the mobile navigation accessible in Chat without a workspace header', async () => {
  renderWorkspace('/chat', true);
  expect(await screen.findByText('Chat content')).toBeVisible();
  expect(screen.queryByRole('banner')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '打开导航' }));
  const navigation = await screen.findByRole('dialog', { name: '导航' });
  expect(within(navigation).getByRole('link', { name: '技能' })).toBeVisible();
});
