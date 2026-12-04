import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/i18n/config';
import type { GatewayApiKey, LocalClaudeProxyRequest, ModelProviderView, SubscriptionAccount, SubscriptionSignIn } from '@worklite/contracts';
import { TooltipProvider } from '@/components/ui/tooltip';
import { GatewayKeys } from '@/features/model-providers/gateway-keys';
import { Route } from './model-providers';
import { Route as LocalClaudeRoute } from './model-providers_.claude-code';

const providers: ModelProviderView[] = [
  { id: 'p_anthropic', name: 'claude-provider', baseURL: 'https://api.anthropic.com', protocol: 'anthropic/messages', status: 'connected', apiKey: 'sk-test', maskedKey: 'sk-***', models: ['sonnet', 'haiku', 'opus'], headerNames: [] },
  { id: 'p_openai', name: 'openai-main', baseURL: 'https://api.openai.com/v1', protocol: 'openai/chat', status: 'connected', apiKey: 'sk-test', maskedKey: 'sk-***', models: ['gpt-4o'], headerNames: [] },
  { id: 'subscription-antigravity', name: 'antigravity', baseURL: '', protocol: 'cli/responses', status: 'connected', apiKey: '', maskedKey: '', models: ['gemini-fixture'], headerNames: [] },
];

vi.mock('@/api/queries', () => ({
  useModelProvidersQuery: () => ({ data: providers, isLoading: false, isError: false, refetch: vi.fn() }),
  useGatewayQuery: () => ({ data: undefined }),
}));

const createProvider = vi.hoisted(() => vi.fn(async () => ({})));
const updateProvider = vi.hoisted(() => vi.fn(async () => ({})));
const deleteProvider = vi.hoisted(() => vi.fn(async () => ({})));
const testProvider = vi.hoisted(() => vi.fn(async () => ({ connection: 'connected', model: 'gpt-4o', protocol: 'openai/chat', prompt: '你好', response: '测试回复' })));
const discoverModels = vi.hoisted(() => vi.fn(async () => ({ models: ['gemini-4-hydrogen'] })));
const discoverSavedModels = vi.hoisted(() => vi.fn(async () => ({ models: ['gpt-4o', 'gpt-fixture'] })));
const gatewayKeys = vi.hoisted(() => vi.fn(async (): Promise<GatewayApiKey[]> => []));
const generateGatewayKey = vi.hoisted(() => vi.fn(async (name: string) => ({ id: 'key-id', name, key: 'fixture-secret' })));
const revokeGatewayKey = vi.hoisted(() => vi.fn(async (_id: string) => undefined));
const subscriptionAccounts = vi.hoisted(() => vi.fn(async (): Promise<SubscriptionAccount[]> => []));
const subscriptionAccountAction = vi.hoisted(() => vi.fn(async () => undefined));
const startSubscriptionSignIn = vi.hoisted(() => vi.fn(async (): Promise<SubscriptionSignIn> => ({ id: 'test-session', state: 'waiting' })));
const subscriptionSignIn = vi.hoisted(() => vi.fn(async (): Promise<SubscriptionSignIn> => ({ id: 'test-session', state: 'waiting' })));
const completeSubscriptionSignIn = vi.hoisted(() => vi.fn(async () => undefined));
const cancelSubscriptionSignIn = vi.hoisted(() => vi.fn(async () => undefined));
const updateLocalClaudeProxy = vi.hoisted(() => vi.fn(async ({ models }: LocalClaudeProxyRequest) => (
  { enabled: models !== null, models }
)));
vi.mock('@/api/client', () => ({
  ApiError: class extends Error {},
  api: {
    saveModelProvider: createProvider,
    updateModelProvider: updateProvider,
    deleteModelProvider: deleteProvider,
    testModelProvider: testProvider,
    discoverModelProviderModels: discoverModels,
    discoverSavedProviderModels: discoverSavedModels,
    gatewayKeys,
    generateGatewayKey,
    revokeGatewayKey,
    subscriptionAccounts,
    subscriptionAccountAction,
    startSubscriptionSignIn,
    subscriptionSignIn,
    completeSubscriptionSignIn,
    cancelSubscriptionSignIn,
    localClaudeProxy: async () => ({ enabled: false, models: null }),
    updateLocalClaudeProxy,
  },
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

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

function page(route: unknown) {
  return (route as { options: { component: () => React.ReactElement } }).options.component;
}

function renderPage() {
  const ModelProvidersPage = page(Route);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={cache}><TooltipProvider><ModelProvidersPage /></TooltipProvider></QueryClientProvider>);
}

function rowOf(providerName: string): HTMLElement {
  const row = screen.getByRole('button', { name: new RegExp(providerName) }).parentElement;
  if (!row) throw new Error(`row for ${providerName} not found`);
  return row;
}

describe('model providers page', () => {
  it('shows the gateway, account pool, and provider list in order without tabs', async () => {
    renderPage();
    expect(screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual([
      'WorkLite Gateway', '账号池', '提供商列表',
    ]);
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    const gateway = within(screen.getByRole('region', { name: 'WorkLite Gateway' }));
    const accounts = within(screen.getByRole('region', { name: '账号池' }));
    const list = within(screen.getByRole('region', { name: '提供商列表' }));
    expect(gateway.getByRole('link', { name: '本机 Claude Code 代理' })).toHaveAttribute('href', '/model-providers/claude-code');
    expect(await within(accounts.getByRole('region', { name: 'Codex' })).findByText('暂无订阅账号。')).toBeVisible();
    expect(list.getByRole('button', { name: '创建提供商' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '模型提供商' })).not.toBeInTheDocument();
    expect(screen.queryByText(/自定义请求头仅可写入/)).not.toBeInTheDocument();
  });

  it('shows a generated Gateway key once and revokes it by ID', async () => {
    gatewayKeys.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'key-id', name: 'My client' }]);
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={cache}><GatewayKeys /></QueryClientProvider>);
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    fireEvent.change(screen.getByRole('textbox', { name: '密钥名称' }), { target: { value: 'My client' } });
    fireEvent.click(screen.getByRole('button', { name: '生成密钥' }));
    const created = within(await screen.findByRole('dialog', { name: '已生成 Gateway API 密钥' }));
    expect(created.getByText('fixture-secret')).toBeVisible();
    expect(generateGatewayKey).toHaveBeenCalledWith('My client');
    fireEvent.click(created.getByRole('button', { name: '关闭' }));
    expect(screen.queryByText('fixture-secret')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    const confirm = within(screen.getByRole('dialog', { name: '撤销「My client」？' }));
    fireEvent.click(confirm.getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(revokeGatewayKey).toHaveBeenCalledWith('key-id'));
    await waitFor(() => expect(screen.queryByText('My client')).not.toBeInTheDocument());
  });

  it('applies independent Claude Code model mappings and restores the last configuration', async () => {
    const LocalClaudeProxyPage = page(LocalClaudeRoute);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={queryClient}><LocalClaudeProxyPage /></QueryClientProvider>);
    const model = await screen.findByRole('combobox', { name: '默认模型' });
    fireEvent.click(model);
    expect(screen.queryByRole('option', { name: 'openai-main/gpt-4o' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('option', { name: 'claude-provider/sonnet' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Haiku 模型' }));
    fireEvent.click(screen.getByRole('option', { name: 'claude-provider/haiku' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Opus 模型' }));
    fireEvent.click(screen.getByRole('option', { name: 'claude-provider/opus' }));
    fireEvent.click(screen.getByRole('button', { name: '应用到 Claude Code' }));

    expect(await screen.findByText('已接入 WorkLite 网关')).toBeInTheDocument();
    expect(updateLocalClaudeProxy).toHaveBeenCalledWith({
      models: {
        default: 'claude-provider/sonnet',
        haiku: 'claude-provider/haiku',
        sonnet: null,
        opus: 'claude-provider/opus',
        fable: null,
        subagent: null,
      },
    });
    fireEvent.click(screen.getByRole('button', { name: '恢复切换前配置' }));

    expect(await screen.findByText('未接入 WorkLite 网关')).toBeInTheDocument();
    expect(updateLocalClaudeProxy).toHaveBeenCalledWith({ models: null });
  });

  it('discovers models from the saved connection and preserves credentials on edit', async () => {
    renderPage();
    fireEvent.click(within(rowOf('openai-main')).getByRole('button', { name: '编辑' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByLabelText('API 密钥')).toHaveValue('');
    expect(dialog.queryByRole('textbox', { name: '自定义请求头' })).not.toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: '获取模型' }));
    await dialog.findByText('gpt-fixture');
    expect(discoverSavedModels).toHaveBeenCalledWith('p_openai');
    expect(discoverModels).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: '高级设置' }));
    expect(dialog.getByRole('textbox', { name: '自定义请求头' })).toBeVisible();
    fireEvent.click(dialog.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(updateProvider).toHaveBeenCalledWith('personal', 'p_openai', {
      apiKey: undefined, name: 'openai-main', protocol: 'openai/chat', baseURL: 'https://api.openai.com/v1',
      models: ['gpt-4o', 'gpt-fixture'], headers: undefined,
    }));
  });

  it('retains the edited draft when provider deletion is canceled', () => {
    renderPage();
    fireEvent.click(within(rowOf('openai-main')).getByRole('button', { name: '编辑' }));
    const editor = within(screen.getByRole('dialog', { name: '编辑模型提供商' }));
    fireEvent.change(editor.getByLabelText('提供商名称'), { target: { value: 'openai-renamed' } });
    fireEvent.click(editor.getByRole('button', { name: '删除提供商' }));
    const confirmation = within(screen.getByRole('dialog', { name: '删除 openai-main？' }));
    fireEvent.click(confirmation.getByRole('button', { name: '取消' }));
    expect(screen.getByLabelText('提供商名称')).toHaveValue('openai-renamed');
    expect(deleteProvider).not.toHaveBeenCalled();
  });

  it('tests the selected model only after the explicit run action', async () => {
    renderPage();
    fireEvent.click(within(rowOf('openai-main')).getByRole('button', { name: '测试连接' }));
    const dialog = within(screen.getByRole('dialog', { name: '测试 openai-main' }));
    expect(testProvider).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: '运行测试' }));
    expect(await dialog.findByText('测试回复')).toBeInTheDocument();
    expect(testProvider).toHaveBeenCalledWith('personal', 'p_openai', { model: 'gpt-4o', modelParameters: {} });
  });

  it('keeps the Codex browser sign-in visible while filtering providers and cancels it on request', async () => {
    const url = 'https://auth.openai.com/oauth/authorize';
    subscriptionSignIn.mockResolvedValueOnce({ id: 'test-session', state: 'waiting', url, paste: 'callback' });
    renderPage();
    const accounts = within(screen.getByRole('region', { name: 'Codex' }));
    await accounts.findByText('暂无订阅账号。');
    fireEvent.click(accounts.getByRole('button', { name: '连接 Codex' }));
    await waitFor(() => expect(startSubscriptionSignIn).toHaveBeenCalledWith('codex'));
    const input = await accounts.findByLabelText('远程授权时粘贴完整回调地址');
    expect(accounts.getByRole('link', { name: '打开官方授权页面' })).toHaveAttribute('href', url);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索提供商' }), { target: { value: 'openai-main' } });
    expect(screen.queryByRole('button', { name: /查看 antigravity/ })).not.toBeInTheDocument();
    expect(input).toBeVisible();
    fireEvent.click(accounts.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(cancelSubscriptionSignIn).toHaveBeenCalledWith('test-session'));
    expect(input).not.toBeInTheDocument();
    expect(createProvider).not.toHaveBeenCalled();
  });

  it('shows quota bars and the Codex reset credit count with the next expiration', async () => {
    const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1_000).toISOString();
    subscriptionAccounts.mockResolvedValueOnce([
      { id: 'codex-fixture', provider: 'codex', label: 'codex@example.test', enabled: true,
        quota: [{ name: '5h', remaining: 86 }, { name: 'Week', remaining: 24.5 }],
        resetCredits: { availableCount: 3, nextExpiresAt: expiresAt } },
      { id: 'agy-fixture', provider: 'antigravity', label: 'agy@example.test', enabled: true,
        quota: [{ name: 'Gemini Models · weekly', remaining: 72 }] },
    ]);
    renderPage();
    const codex = within(screen.getByRole('region', { name: 'Codex' }));
    const antigravity = within(screen.getByRole('region', { name: 'Antigravity' }));
    expect(await codex.findByRole('progressbar', { name: '5 小时剩余' })).toHaveAttribute('aria-valuenow', '86');
    expect(codex.getByRole('progressbar', { name: '每周剩余' })).toHaveAttribute('aria-valuenow', '24.5');
    expect(codex.getByText('3 张')).toBeVisible();
    expect(codex.getByText('最近到期')).toBeVisible();
    expect(codex.getByText('1 天内')).toHaveAttribute('datetime', expiresAt);
    expect(codex.queryByText(/\d{4}年/)).not.toBeInTheDocument();
    expect(antigravity.getByRole('progressbar', { name: 'Gemini Models · 每周剩余' })).toHaveAttribute('aria-valuenow', '72');
  });

  it('reloads the Antigravity quota when the first account listing has no usage', async () => {
    const account: SubscriptionAccount = { id: 'agy-fixture', provider: 'antigravity', label: 'agy@example.test', enabled: true, quota: [] };
    subscriptionAccounts.mockResolvedValueOnce([account]).mockResolvedValueOnce([
      { ...account, quota: [{ name: 'Gemini Models · weekly', remaining: 72 }] },
    ]);
    vi.useFakeTimers();
    try {
      renderPage();
      const antigravity = within(screen.getByRole('region', { name: 'Antigravity' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(5); });
      expect(antigravity.getByText('暂无额度数据')).toBeVisible();
      await act(async () => { await vi.advanceTimersByTimeAsync(10_005); });
      expect(antigravity.getByRole('progressbar', { name: 'Gemini Models · 每周剩余' })).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it('submits an Antigravity code and updates the account switch from the server', async () => {
    const account = { id: 'id-google', provider: 'antigravity' as const, label: 'account@example.test', enabled: true, quota: [] };
    subscriptionSignIn
      .mockResolvedValueOnce({ id: 'test-session', state: 'waiting', url: 'https://accounts.google.com/', paste: 'code' })
      .mockResolvedValueOnce({ id: 'test-session', state: 'done' });
    subscriptionAccounts.mockResolvedValueOnce([]).mockResolvedValueOnce([account]).mockResolvedValueOnce([{ ...account, enabled: false }]);
    renderPage();
    const accounts = within(screen.getByRole('region', { name: 'Antigravity' }));
    await accounts.findByText('暂无订阅账号。');
    fireEvent.click(accounts.getByRole('button', { name: '连接 Antigravity' }));
    const code = await accounts.findByLabelText('Google 授权码或完整回调地址');
    fireEvent.change(code, { target: { value: ' test-code ' } });
    fireEvent.click(accounts.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(completeSubscriptionSignIn).toHaveBeenCalledWith('test-session', 'test-code'));
    expect(startSubscriptionSignIn).toHaveBeenCalledWith('antigravity');
    const enabled = await accounts.findByRole('switch', { name: '启用 account@example.test' });
    expect(enabled).toBeChecked();
    expect(accounts.getByText('暂无额度数据')).toBeVisible();
    fireEvent.click(enabled);
    await waitFor(() => expect(enabled).not.toBeChecked());
    expect(subscriptionAccountAction).toHaveBeenCalledWith(account.id, 'disable');
  });

  it('focuses the matching account group on each click from a subscription provider', async () => {
    subscriptionAccounts.mockResolvedValueOnce([
      { id: 'codex-fixture', provider: 'codex', label: 'codex@example.test', enabled: true, quota: [] },
      { id: 'agy-fixture', provider: 'antigravity', label: 'agy@example.test', enabled: true, quota: [] },
    ]);
    renderPage();
    const provider = within(rowOf('antigravity'));
    expect(provider.getByText('antigravity')).toBeInTheDocument();
    expect(provider.getByText('gemini-fixture')).toBeInTheDocument();
    const manageAccounts = provider.getByRole('button', { name: '管理账号' });
    const region = screen.getByRole('region', { name: 'Antigravity' });
    fireEvent.click(manageAccounts);
    expect(region).toHaveFocus();
    expect(await within(region).findByText('agy@example.test')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Codex' })).getByText('codex@example.test')).toBeInTheDocument();
    expect(within(region).queryByText('codex@example.test')).not.toBeInTheDocument();
    manageAccounts.focus();
    fireEvent.click(manageAccounts);
    expect(region).toHaveFocus();
  });

  it('uses the explicitly configured key to discover a chat provider model', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: '创建提供商' }));
    const dialog = within(screen.getByRole('dialog'));
    const baseURL = 'https://api.example.com/v1';
    fireEvent.change(dialog.getByLabelText('Base URL'), { target: { value: baseURL } });
    fireEvent.click(dialog.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: 'openai/chat' }));
    fireEvent.click(dialog.getByRole('button', { name: '获取模型' }));
    expect(discoverModels).not.toHaveBeenCalled();

    fireEvent.change(dialog.getByLabelText('API 密钥'), { target: { value: 'test-key' } });
    fireEvent.click(dialog.getByRole('button', { name: '获取模型' }));
    expect(discoverModels).toHaveBeenCalledWith({ protocol: 'openai/chat', baseURL, apiKey: 'test-key' });
    await dialog.findByText('gemini-4-hydrogen');
  });
});
