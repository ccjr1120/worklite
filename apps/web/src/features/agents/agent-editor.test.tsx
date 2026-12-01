import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/i18n/config';
import type { AgentView } from '@worklite/contracts';
import { Route } from '@/routes/agents/$agentId';

const coderAgent: AgentView = {
  id: 'agt_44731b72-1a75-4a43-8cae-8ea6c99fabff',
  workspaceSlug: 'personal',
  kind: 'custom',
  name: 'coder',
  initials: 'CO',
  responsibility: 'Top-level coding Agent',
  systemPrompt: 'Work in the requested projectDirectory.',
  providerId: null,
  providerName: null,
  model: '',
  modelParameters: {},
  runtime: { kind: 'codex', projectDirectory: '' },
  skills: [],
  mcpServers: [],
  collaboration: {
    subAgentIds: [],
    capabilities: [],
    publicModels: [],
    privateTools: [{
      name: 'agent_notify',
      description: 'Notify configured channels',
      inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { type: 'string' } } },
      handler: { kind: 'command', command: 'echo notify', workingDirectory: '/tmp' },
    }],
  },
  updatedAt: '2026-11-18T07:39:40.000Z',
};

const getAgent = vi.hoisted(() => vi.fn(async () => coderAgent));
const updateAgent = vi.hoisted(() => vi.fn(async (_workspace: string, _id: string, input: unknown) => ({ ...coderAgent, ...(input as object) })));
const navigate = vi.hoisted(() => vi.fn());

vi.mock('@/api/queries', () => ({
  useAgentsQuery: () => ({ data: [coderAgent], isLoading: false, isError: false }),
  useModelProvidersQuery: () => ({ data: [], isLoading: false, isError: false }),
  useSkillsQuery: () => ({ data: [], isLoading: false, isError: false }),
  useMcpServersQuery: () => ({ data: [], isLoading: false, isError: false }),
}));

vi.mock('@/api/client', () => ({
  api: {
    agent: getAgent,
    updateAgent,
  },
}));

vi.mock('@/lib/query-client', () => ({
  queryClient: { invalidateQueries: vi.fn(() => Promise.resolve()) },
}));

vi.mock('@/components/workspace/workspace-chrome', () => ({ WorkspaceChrome: () => null }));
vi.mock('@/features/agents/agent-overview', () => ({
  AgentOverview: ({ onConfigure }: { onConfigure: () => void }) => (
    <button type="button" onClick={onConfigure}>configure-agent</button>
  ),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  createFileRoute: () => (options: { component: () => React.ReactElement; validateSearch: unknown }) => ({
    options,
    useParams: () => ({ agentId: coderAgent.id }),
    useSearch: () => ({}),
    useNavigate: () => navigate,
  }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AgentEditor Antigravity runtime switching', () => {
  it('allows an Agent with private tools to switch to Antigravity and preserves its private tools', async () => {
    const Page = (Route as unknown as { options: { component: () => React.ReactElement } }).options.component;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Page />
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'configure-agent' }));

    const runtimeSelect = screen.getByLabelText('执行方式') as HTMLSelectElement;
    const antigravityOption = Array.from(runtimeSelect.options).find((option) => option.value === 'antigravity');
    expect(antigravityOption).toBeDefined();
    expect(antigravityOption?.disabled).toBe(false);

    fireEvent.change(runtimeSelect, { target: { value: 'antigravity' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(updateAgent).toHaveBeenCalledTimes(1));
    expect(updateAgent).toHaveBeenCalledWith('personal', coderAgent.id, expect.objectContaining({
      runtime: { kind: 'antigravity', projectDirectory: '' },
      providerId: null,
      model: '',
      collaboration: expect.objectContaining({
        publicModels: [],
        privateTools: coderAgent.collaboration?.privateTools,
      }),
    }));
  });
});
