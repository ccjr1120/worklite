import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/i18n/config';
import type { CodexAuthStatus, ModelProviderView } from '@worklite/contracts';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Route } from './model-providers';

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
vi.mock('@/api/client', () => ({
  ApiError: class extends Error {},
  api: { saveModelProvider: createProvider, discoverModelProviderModels: discoverModels, startAntigravityLogin, antigravityLoginStatus },
}));
vi.mock('@/lib/query-client', () => ({ queryClient: { invalidateQueries: vi.fn(() => Promise.resolve()) } }));
vi.mock('@/components/locale-provider', () => ({ useLocale: () => ({ locale: 'zh-CN' }) }));
vi.mock('@/components/workspace/workspace-chrome', () => ({ WorkspaceChrome: () => null }));
vi.mock('@/features/logs/gateway-statistics', () => ({ GatewayStatistics: () => null }));
vi.mock('@/features/logs/request-logs', () => ({ GatewayRequestLogs: () => null }));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  createFileRoute: () => (options: { component: unknown; validateSearch: unknown }) => ({ options, useSearch: () => ({}) }),
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const ModelProvidersPage = (Route as unknown as { options: { component: () => React.ReactElement } }).options.component;

function renderPage() {
  return render(<TooltipProvider><ModelProvidersPage /></TooltipProvider>);
}

function rowOf(providerName: string): HTMLElement {
  const row = screen.getByRole('button', { name: new RegExp(providerName) }).parentElement;
  if (!row) throw new Error(`row for ${providerName} not found`);
  return row;
}

describe('model providers page', () => {
  it('has no standalone Codex account pool tab', () => {
    renderPage();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(screen.queryByText('Codex 账号池')).not.toBeInTheDocument();
  });

  it('opens the Codex account pool from the Codex provider edit action', () => {
    renderPage();
    fireEvent.click(within(rowOf('codex')).getByRole('button', { name: '编辑提供商' }));
    const dialog = screen.getByRole('dialog', { name: '编辑 Codex 提供商' });
    expect(within(dialog).getByText('pool-account@example.com')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Add account/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Import JSON/ })).toBeInTheDocument();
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

  it('discovers models and saves Antigravity through the CLIProxyAPI preset', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: '创建提供商' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: '使用 Antigravity（CLIProxyAPI）' }));

    const baseURL = 'http://127.0.0.1:8317/v1';
    expect(dialog.getByLabelText('提供商名称')).toHaveValue('antigravity');
    expect(dialog.getByLabelText('Base URL')).toHaveValue(baseURL);
    expect(dialog.getByRole('combobox')).toHaveTextContent('openai/chat');
    fireEvent.change(dialog.getByLabelText('API 密钥'), { target: { value: 'worklite-test' } });
    fireEvent.click(dialog.getByRole('button', { name: '获取模型' }));

    const upstream = { protocol: 'openai/chat', baseURL, apiKey: 'worklite-test' };
    expect(discoverModels).toHaveBeenCalledWith(upstream);
    await dialog.findByText('gemini-4-hydrogen');
    fireEvent.click(dialog.getByRole('button', { name: '创建提供商' }));
    await waitFor(() => expect(createProvider).toHaveBeenCalledWith('personal', {
      ...upstream,
      name: 'antigravity',
      models: ['gemini-4-hydrogen'],
    }));
  });

  it('shows a link when the Google popup is blocked and reports the authorization result', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      renderPage();
      fireEvent.click(screen.getByRole('button', { name: '创建提供商' }));
      const dialog = within(screen.getByRole('dialog'));
      fireEvent.click(dialog.getByRole('button', { name: '使用 Antigravity（CLIProxyAPI）' }));
      fireEvent.click(dialog.getByRole('button', { name: '登录 Google' }));
      expect(await dialog.findByRole('link', { name: '打开 Google 授权页' }))
        .toHaveAttribute('href', 'https://accounts.google.com/o/oauth2/v2/auth');
      await dialog.findByText('Antigravity 已授权。', {}, { timeout: 3_000 });
      expect(antigravityLoginStatus).toHaveBeenCalledWith('antigravity-session');
    } finally {
      open.mockRestore();
    }
  });

});
