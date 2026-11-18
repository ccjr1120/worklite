import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/i18n/config';
import type { CodexAuthStatus, ModelProviderView } from '@worklite/contracts';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Route } from './model-providers';
import { Route as AntigravityRoute } from './model-providers_.antigravity';
import { Route as CodexRoute } from './model-providers_.codex';

const providers: ModelProviderView[] = [
  { id: 'p_codex', name: 'codex', baseURL: 'https://chatgpt.com', protocol: 'codex/responses', status: 'connected', apiKey: '', maskedKey: '', models: ['gpt-5'], headerNames: [] },
  { id: 'p_openai', name: 'openai-main', baseURL: 'https://api.openai.com/v1', protocol: 'openai/chat', status: 'connected', apiKey: 'sk-test', maskedKey: 'sk-***', models: ['gpt-4o'], headerNames: [] },
];

const codexAuth: CodexAuthStatus = {
  status: 'connected',
  authMethod: 'oauth',
  email: null,
  accountId: null,
  planType: null,
  expiresAt: null,
  accounts: [{ id: 'acc_1', name: 'pool-account@example.com', enabled: true, autoPauseOnExpired: false, concurrency: 2, priority: 1, rateMultiplier: 1, email: 'pool-account@example.com', accountId: 'acct_123456789', planType: 'plus', expiresAt: null, status: 'connected' }],
};

vi.mock('@/api/queries', () => ({
  useModelProvidersQuery: () => ({ data: providers, isLoading: false, isError: false, refetch: vi.fn() }),
  usePortkeyGatewayQuery: () => ({ data: undefined }),
  useCodexAuthQuery: () => ({ data: codexAuth, refetch: vi.fn() }),
  useCodexAccountUsagesQuery: () => ({ data: undefined, isLoading: false, isError: false, refetch: vi.fn() }),
}));

const createProvider = vi.hoisted(() => vi.fn(async () => ({})));
const discoverModels = vi.hoisted(() => vi.fn(async () => ({ models: ['gemini-4-hydrogen'] })));
const startAntigravityLogin = vi.hoisted(() => vi.fn(async () => ({
  authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  sessionId: 'antigravity-session',
})));
const antigravityLoginStatus = vi.hoisted(() => vi.fn(async () => ({ status: 'connected' })));
const antigravityAuthStatus = vi.hoisted(() => vi.fn<() => Promise<{ status: 'connected' | 'disconnected' }>>());
const syncAntigravityModels = vi.hoisted(() => vi.fn(async () => ({ models: ['gemini-4-hydrogen'] })));
vi.mock('@/api/client', () => ({
  ApiError: class extends Error {},
  api: { saveModelProvider: createProvider, discoverModelProviderModels: discoverModels, startAntigravityLogin, antigravityLoginStatus, antigravityAuthStatus, syncAntigravityModels },
}));
vi.mock('@/lib/query-client', () => ({ queryClient: { invalidateQueries: vi.fn(() => Promise.resolve()) } }));
vi.mock('@/components/locale-provider', () => ({ useLocale: () => ({ locale: 'zh-CN' }) }));
vi.mock('@/components/workspace/workspace-chrome', () => ({ WorkspaceChrome: () => null }));
vi.mock('@/features/logs/gateway-statistics', () => ({ GatewayStatistics: () => null }));
vi.mock('@/features/logs/request-logs', () => ({ GatewayRequestLogs: () => null }));

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => navigate,
  createFileRoute: () => (options: { component: unknown; validateSearch: unknown }) => ({ options, useSearch: () => ({}) }),
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

function page(route: unknown) {
  return (route as { options: { component: () => React.ReactElement } }).options.component;
}

function renderPage() {
  const ModelProvidersPage = page(Route);
  return render(<TooltipProvider><ModelProvidersPage /></TooltipProvider>);
}

function renderAntigravityPage() {
  const AntigravityAccountsPage = page(AntigravityRoute);
  return render(<QueryClientProvider client={new QueryClient()}><AntigravityAccountsPage /></QueryClientProvider>);
}

function rowOf(providerName: string): HTMLElement {
  const row = screen.getByRole('button', { name: new RegExp(providerName) }).parentElement;
  if (!row) throw new Error(`row for ${providerName} not found`);
  return row;
}

describe('model providers page', () => {
  it('links to the account pages below Portkey Gateway and keeps account actions out of the creation form', () => {
    renderPage();
    const gateway = screen.getByRole('heading', { name: 'Portkey Gateway' }).closest('section');
    const accountLinks = gateway?.nextElementSibling;
    expect(accountLinks).toBeInstanceOf(HTMLElement);
    expect(within(accountLinks as HTMLElement).getByRole('link', { name: 'Codex 账号池' })).toHaveAttribute('href', '/model-providers/codex');
    expect(within(accountLinks as HTMLElement).getByRole('link', { name: 'Antigravity 账号' })).toHaveAttribute('href', '/model-providers/antigravity');
    fireEvent.click(screen.getByRole('button', { name: '创建提供商' }));
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: '登录 Google' })).not.toBeInTheDocument();
  });

  it('opens the dedicated page from the Codex provider edit action', () => {
    renderPage();
    fireEvent.click(within(rowOf('codex')).getByRole('button', { name: '编辑提供商' }));
    expect(navigate).toHaveBeenCalledWith({ to: '/model-providers/codex' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the Codex account pool controls on its own page', () => {
    const CodexAccountsPage = page(CodexRoute);
    render(<CodexAccountsPage />);
    expect(screen.getByText('pool-account@example.com')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Add account/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Import JSON/ })).toBeInTheDocument();
  });

  it('keeps other providers on the regular edit form without a pool entry', () => {
    renderPage();
    fireEvent.click(within(rowOf('openai-main')).getByRole('button', { name: '编辑提供商' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('API 密钥')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Codex 账号池' })).not.toBeInTheDocument();
    expect(screen.queryByText('pool-account@example.com')).not.toBeInTheDocument();
  });
  it('offers codex/responses when creating a Provider and submits it without an API key', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: '创建提供商' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('提供商名称'), { target: { value: 'custom-codex' } });
    fireEvent.change(within(dialog).getByLabelText('Base URL'), { target: { value: 'https://chatgpt.com/backend-api/codex' } });
    fireEvent.click(within(dialog).getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: 'codex/responses' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '创建提供商' }));
    await waitFor(() => expect(createProvider).toHaveBeenCalledWith('personal', expect.objectContaining({ name: 'custom-codex', protocol: 'codex/responses', apiKey: undefined })));
  });

  it('discovers local Antigravity models without a manually entered API key', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: '创建提供商' }));
    const dialog = within(screen.getByRole('dialog'));
    const baseURL = 'http://127.0.0.1:8317/v1';
    fireEvent.change(dialog.getByLabelText('提供商名称'), { target: { value: 'antigravity' } });
    fireEvent.change(dialog.getByLabelText('Base URL'), { target: { value: baseURL } });
    fireEvent.click(dialog.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: 'openai/chat' }));
    fireEvent.click(dialog.getByRole('button', { name: '获取模型' }));

    expect(discoverModels).toHaveBeenCalledWith({ protocol: 'openai/chat', baseURL, apiKey: '' });
    await dialog.findByText('gemini-4-hydrogen');
    fireEvent.click(dialog.getByRole('button', { name: '创建提供商' }));
    await waitFor(() => expect(createProvider).toHaveBeenCalledWith('personal', {
      protocol: 'openai/chat',
      baseURL,
      apiKey: undefined,
      name: 'antigravity',
      models: ['gemini-4-hydrogen'],
    }));
  });

  it('shows a link when the Google popup is blocked and reports the authorization result', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    antigravityAuthStatus
      .mockResolvedValueOnce({ status: 'disconnected' })
      .mockResolvedValueOnce({ status: 'connected' });
    try {
      renderAntigravityPage();
      await screen.findByText('Antigravity 未登录。');
      fireEvent.click(screen.getByRole('button', { name: '登录 Google' }));
      expect(await screen.findByRole('link', { name: '打开 Google 授权页' }))
        .toHaveAttribute('href', 'https://accounts.google.com/o/oauth2/v2/auth');
      await screen.findByText('Antigravity 已登录。', {}, { timeout: 3_000 });
      expect(antigravityLoginStatus).toHaveBeenCalledWith('antigravity-session');
      expect(antigravityAuthStatus).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole('button', { name: '获取模型并保存' }));
      await screen.findByText('已同步 1 个模型。');
      expect(syncAntigravityModels).toHaveBeenCalledOnce();
    } finally {
      open.mockRestore();
    }
  });

  it('shows the saved Antigravity login status on a fresh page without an OAuth session', async () => {
    antigravityAuthStatus.mockResolvedValueOnce({ status: 'connected' });
    renderAntigravityPage();
    await screen.findByText('Antigravity 已登录。');
    expect(startAntigravityLogin).not.toHaveBeenCalled();
    expect(antigravityLoginStatus).not.toHaveBeenCalled();
  });
});
