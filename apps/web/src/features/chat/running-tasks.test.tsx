import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunDetailView, ChatProjectTaskView, ChatSubmissionView } from '@worklite/contracts';
import '@/i18n/config';
import { api } from '@/api/client';
import { RunningTasks } from './running-tasks';
import type { ExecutionCandidate } from './execution-state';

const state = vi.hoisted(() => ({ workflow: undefined as unknown, coder: undefined as unknown, upgrade: undefined as unknown }));
vi.mock('@/api/client', () => ({ api: { agentRun: vi.fn() } }));
vi.mock('@/api/queries', () => ({
  useRunQuery: () => ({ data: state.workflow }),
  useAgentTeamRunQuery: () => ({ data: state.coder }),
  useWorkliteUpgradeQuery: () => ({ data: state.upgrade }),
}));
vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: React.ReactNode }) => <a href="/agents/lead?runId=air_original">{children}</a> }));
vi.mock('./transcript', () => ({ CodexToolCallPanel: ({ task, initiallyExpanded }: { task: ChatProjectTaskView; initiallyExpanded: boolean }) => <p>{initiallyExpanded ? task.goal : 'collapsed'}</p> }));

const candidate: ExecutionCandidate = { id: 'dispatch', kind: 'agent', invocation: { agentId: 'lead', agentName: 'coder', runId: 'air_original', task: '修复任务列表\n保留现有改动' } };
const detail = (status: string, output = '') => ({ run: { status, output, error: null } }) as AgentRunDetailView;
const clients: QueryClient[] = [];
function mount(candidates: ExecutionCandidate[] = [candidate]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const view = (items: ExecutionCandidate[]) => <QueryClientProvider client={client}><RunningTasks candidates={items} /></QueryClientProvider>;
  const rendered = render(view(candidates));
  return { client, rerender: (items: ExecutionCandidate[]) => rendered.rerender(view(items)) };
}

beforeEach(() => {
  state.workflow = state.coder = state.upgrade = undefined;
  vi.mocked(api.agentRun).mockResolvedValue(detail('running'));
});
afterEach(() => { cleanup(); clients.splice(0).forEach((client) => client.clear()); vi.clearAllMocks(); });

describe('running task list', () => {
  it.each(['running', 'waiting_for_input', 'paused', 'queued'])('lists an actual %s Agent without relying on transcript visibility', async (status) => {
    vi.mocked(api.agentRun).mockResolvedValue(detail(status));
    mount();
    const list = await screen.findByRole('region', { name: '运行任务' });
    expect(within(list).getByRole('listitem')).toHaveTextContent('@coder 修复任务列表');
    expect(within(list).queryByText('保留现有改动')).not.toBeInTheDocument();
    expect(api.agentRun).toHaveBeenCalledWith('lead', 'air_original');
  });

  it.each(['completed', 'failed', 'cancelled'])('excludes a %s Agent even when its launch receipt says running', async (status) => {
    vi.mocked(api.agentRun).mockResolvedValue(detail(status));
    const { client } = mount([{ ...candidate, invocation: { ...candidate.invocation, status: 'running' } } as ExecutionCandidate]);
    await waitFor(() => expect(client.getQueryData(['agent-run', 'lead', 'air_original'])).toEqual(detail(status)));
    expect(screen.queryByRole('region', { name: '运行任务' })).not.toBeInTheDocument();
  });

  it('opens only the selected task details and removes its row when it finishes while retaining the open result', async () => {
    const second = { ...candidate, id: 'second', invocation: { ...candidate.invocation, runId: 'other', task: '另一个任务' } } as ExecutionCandidate;
    const { client } = mount([candidate, second]);
    const list = await screen.findByRole('region', { name: '运行任务' });
    await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(2));
    fireEvent.click(within(list).getByRole('button', { name: /修复任务列表/ }));
    const dialog = await screen.findByRole('dialog', { name: '详情' });
    expect(dialog).toHaveTextContent('保留现有改动');
    expect(within(dialog).queryByText('另一个任务')).not.toBeInTheDocument();
    act(() => client.setQueryData(['agent-run', 'lead', 'air_original'], detail('completed', '任务修复完成')));
    expect(await within(dialog).findByText('任务修复完成')).toBeVisible();
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    expect(within(list).queryByRole('button', { name: /修复任务列表/ })).not.toBeInTheDocument();
    expect(within(list).getByRole('button', { name: /另一个任务/ })).toBeVisible();
  });

  it('keeps every live task reachable and removes candidates no longer in the conversation', async () => {
    const candidates = Array.from({ length: 6 }, (_, index) => ({ ...candidate, id: `task-${index}`, invocation: { ...candidate.invocation, runId: `run-${index}`, task: `任务 ${index}` } } as ExecutionCandidate));
    const { rerender } = mount(candidates);
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(6));
    fireEvent.click(screen.getByRole('button', { name: /任务 5/ }));
    expect(await screen.findByRole('dialog', { name: '详情' })).toBeVisible();
    rerender([]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '运行任务' })).not.toBeInTheDocument();
  });

  it('filters project task terminal states and opens the selected project detail expanded', async () => {
    const candidates = ['queued', 'running', 'waiting_for_input', 'paused', 'succeeded', 'failed', 'cancelled'].map((status) => ({ id: status, kind: 'project', task: { id: status, status, goal: `项目 ${status}\n完整说明` } as ChatProjectTaskView }) as ExecutionCandidate);
    mount(candidates);
    const list = await screen.findByRole('region', { name: '运行任务' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(4);
    fireEvent.click(within(list).getByRole('button', { name: /项目 waiting_for_input/ }));
    expect(await screen.findByRole('dialog', { name: '详情' })).toHaveTextContent('项目 waiting_for_input 完整说明');
  });

  it.each(['workflow', 'coder', 'upgrade'] as const)('uses the saved %s status instead of the submission receipt to filter tasks', async (kind) => {
    const submission: ChatSubmissionView = { id: kind, origin: 'web', executionId: null, outputMessageId: null, createdAt: '', updatedAt: '', message: '后台任务', settled: true, error: null, reference: kind === 'upgrade' ? { kind, jobId: 'job' } : kind === 'coder' ? { kind, runId: 'run', coderId: 'coder' } : { kind, runId: 'run', workflowVersionId: 'version' } };
    state[kind] = kind === 'upgrade' ? { phase: 'switching' } : { status: 'waiting_for_input', workflowName: '工作流任务' };
    const candidates: ExecutionCandidate[] = [{ id: kind, kind: 'submission', submission }];
    const { rerender } = mount(candidates);
    expect(await screen.findByRole('region', { name: '运行任务' })).toBeVisible();
    state[kind] = kind === 'upgrade' ? { phase: 'succeeded' } : { status: 'succeeded' };
    rerender(candidates);
    await waitFor(() => expect(screen.queryByRole('region', { name: '运行任务' })).not.toBeInTheDocument());
  });
});
