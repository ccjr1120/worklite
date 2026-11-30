import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/i18n/config';
import type { LocalClaudeProxyRequest, ModelProviderView } from '@worklite/contracts';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Route } from './model-providers';
import { Route as LocalClaudeRoute } from './model-providers_.claude-code';

const providers: ModelProviderView[] = [
  { id: 'p_anthropic', name: 'claude-provider', baseURL: 'https://api.anthropic.com', protocol: 'anthropic/messages', status: 'connected', apiKey: 'sk-test', maskedKey: 'sk-***', models: ['sonnet', 'haiku', 'opus'], headerNames: [] },
  { id: 'p_openai', name: 'openai-main', baseURL: 'https://api.openai.com/v1', protocol: 'openai/chat', status: 'connected', apiKey: 'sk-test', maskedKey: 'sk-***', models: ['gpt-4o'], headerNames: [] },
];

vi.mock('@/api/queries', () => ({
  useModelProvidersQuery: () => ({ data: providers, isLoading: false, isError: false, refetch: vi.fn() }),
  useGatewayQuery: () => ({ data: undefined }),
}));

const createProvider = vi.hoisted(() => vi.fn(async () => ({})));
const discoverModels = vi.hoisted(() => vi.fn(async () => ({ models: ['gemini-4-hydrogen'] })));
const updateLocalClaudeProxy = vi.hoisted(() => vi.fn(async ({ models }: LocalClaudeProxyRequest) => (
  { enabled: models !== null, models }
)));
vi.mock('@/api/client', () => ({
  ApiError: class extends Error {},
  api: {
    saveModelProvider: createProvider,
    discoverModelProviderModels: discoverModels,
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

afterEach(() => { cleanup(); vi.clearAllMocks(); });

function page(route: unknown) {
  return (route as { options: { component: () => React.ReactElement } }).options.component;
}

function renderPage() {
  const ModelProvidersPage = page(Route);
  return render(<TooltipProvider><ModelProvidersPage /></TooltipProvider>);
}

function rowOf(providerName: string): HTMLElement {
  const row = screen.getByRole('button', { name: new RegExp(providerName) }).parentElement;
  if (!row) throw new Error(`row for ${providerName} not found`);
  return row;
}

describe('model providers page', () => {
  it('links to the local Claude Code proxy below Magpie Gateway', () => {
    renderPage();
    const gateway = screen.getByRole('heading', { name: 'Magpie Gateway' }).closest('section');
    const accountLinks = gateway?.nextElementSibling;
    expect(accountLinks).toBeInstanceOf(HTMLElement);
    expect(within(accountLinks as HTMLElement).getByRole('link', { name: '本机 Claude Code 代理' })).toHaveAttribute('href', '/model-providers/claude-code');
    fireEvent.click(screen.getByRole('button', { name: '创建提供商' }));
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: '登录 Google' })).not.toBeInTheDocument();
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

  it('edits providers in the standard form', () => {
    renderPage();
    fireEvent.click(within(rowOf('openai-main')).getByRole('button', { name: '编辑提供商' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('API 密钥')).toBeInTheDocument();
  });
  it('saves a Magpie provider with the gateway key and discovered model IDs', async () => {
    discoverModels.mockResolvedValueOnce({ models: ['codex/gpt-test'] });
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: '创建提供商' }));
    const dialog = within(screen.getByRole('dialog'));
    const baseURL = 'http://127.0.0.1:3425/v1';
    fireEvent.change(dialog.getByLabelText('提供商名称'), { target: { value: 'subscription' } });
    fireEvent.change(dialog.getByLabelText('Base URL'), { target: { value: baseURL } });
    fireEvent.change(dialog.getByLabelText('API 密钥'), { target: { value: 'gateway-key' } });
    fireEvent.click(dialog.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: 'magpie/responses' }));
    fireEvent.click(dialog.getByRole('button', { name: '获取模型' }));
    expect(await dialog.findByRole('button', { name: '修改 codex/gpt-test' })).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: '创建提供商' }));

    await waitFor(() => expect(createProvider).toHaveBeenCalledWith('personal', {
      name: 'subscription', protocol: 'magpie/responses', baseURL, apiKey: 'gateway-key', models: ['codex/gpt-test'],
    }));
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
