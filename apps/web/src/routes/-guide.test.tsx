import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { routeTree } from '@/routeTree.gen';

vi.mock('@/app-version', () => ({ APP_VERSION_LABEL: 'v9.9.9' }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('loads the standalone guide and opens the selected Markdown section', async () => {
  const fetchGuide = vi.fn(async (path: string) => path === '/api/guide'
    ? Response.json([
      { id: 'agents', title: 'Chat、Coder 与子 Agent', group: 'Agent 与工具', markdown: '## Chat、Coder 与子 Agent\n\nCoder 执行代码任务。' },
      { id: 'remote_access', title: '本地启动、远程登录与连接问题', group: '部署与排错', markdown: '## 本地启动、远程登录与连接问题\n\n运行 `worklite restart` 重启服务。' },
    ])
    : new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetchGuide);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('scrollTo', vi.fn());

  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ['/guide'] }) });
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);

  expect(await screen.findByRole('heading', { name: '使用指南' })).toBeVisible();
  expect(fetchGuide).toHaveBeenCalledWith('/api/guide', expect.objectContaining({ credentials: 'include' }));
  const contents = within(screen.getByRole('navigation', { name: '指南目录' }));
  expect(contents.getByRole('link', { name: 'Chat、Coder 与子 Agent' })).toHaveAttribute('aria-current', 'page');
  expect(screen.getByRole('article', { name: 'Chat、Coder 与子 Agent' })).toHaveTextContent('Coder 执行代码任务。');

  const remote = within(contents.getByRole('region', { name: '部署与排错' })).getByRole('link', { name: '本地启动、远程登录与连接问题' });
  fireEvent.click(remote);
  const article = await screen.findByRole('article', { name: '本地启动、远程登录与连接问题' });
  expect(await within(article).findByText('worklite restart', { selector: 'code' })).toBeVisible();
  expect(remote).toHaveAttribute('aria-current', 'page');
  expect(router.state.location.search).toEqual({ section: 'remote_access' });
});
