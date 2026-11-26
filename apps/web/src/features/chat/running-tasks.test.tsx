import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunDetailView, ChatProjectTaskView, ChatSubmissionView } from '@worklite/contracts';
import '@/i18n/config';
import { api } from '@/api/client';
import { RunningTasks } from './running-tasks';
import type { ExecutionCandidate } from './execution-state';

const state = vi.hoisted(() => ({ workflow: undefined as unknown, coder: undefined as unknown, upgrade: undefined as unknown }));
vi.mock('@/api/client', () => ({ api: { agentRun: vi.fn(), chatProjectTask: vi.fn() } }));
vi.mock('@/api/queries', () => ({
  useRunQuery: () => ({ data: state.workflow }),
  useAgentTeamRunQuery: () => ({ data: state.coder }),
  useWorkliteUpgradeQuery: () => ({ data: state.upgrade }),
}));
vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: React.ReactNode }) => <a href="/agents/lead?runId=air_original">{children}</a> }));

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
  vi.mocked(api.chatProjectTask).mockImplementation(async (id) => ({ id, status: 'running', goal: `项目 ${id}\n完整说明`, activities: [] } as unknown as ChatProjectTaskView));
});
afterEach(() => { cleanup(); clients.splice(0).forEach((client) => client.clear()); vi.clearAllMocks(); });

describe('running task list', () => {
  it('shows exactly two row lines and follows live tool activity without exposing detail fields in the list', async () => {
    const current = { run: { status: 'running', output: '', error: null, currentActivity: { phase: 'tool', toolName: 'pnpm test' }, activities: [{ id: 'message', kind: 'message', text: '检查列表\n完整检查说明' }] } } as AgentRunDetailView;
    vi.mocked(api.agentRun).mockResolvedValue(current);
    const { client } = mount();
    const list = await screen.findByRole('region', { name: '任务' });
    const row = within(list).getByRole('button');
    expect(row.children).toHaveLength(2);
    expect(row.children[0]).toHaveTextContent('执行中');
    expect(row.children[0]).toHaveTextContent('@coder 修复任务列表');
    expect(row.children[1]).toHaveTextContent('正在调用 pnpm test');
    expect(list).not.toHaveTextContent('完整检查说明');
    act(() => client.setQueryData(['agent-run', 'lead', 'air_original'], { ...current, run: { ...current.run, currentActivity: { phase: 'model' } } }));
    await waitFor(() => expect(row.children[1]).toHaveTextContent('检查列表'));
    expect(row.children[1]).not.toHaveTextContent('完整检查说明');
  });

  it('groups adjacent tool calls, keeps the current command and preserves the surrounding text', async () => {
    const run = { status: 'running', output: '', error: null, activities: [
      { id: 'reasoning', kind: 'reasoning', text: '**先确认列表状态的来源**\n内部详细推理正文不应展示' },
      { id: 'message', kind: 'message', text: '我正在读取组件' },
      { id: 'read', kind: 'tool', toolName: 'read_file', input: '{"Path":"running-tasks.tsx","Content":"大段文件内容"}', output: '组件内容输出不应展示', status: 'completed' },
      { id: 'test', kind: 'tool', toolName: 'commandExecution', summary: 'pnpm test', input: '{"command":"pnpm test","cwd":"/repo"}', output: 'PASS 100 tests', status: 'running' },
    ] };
    vi.mocked(api.agentRun).mockResolvedValue({ run } as AgentRunDetailView);
    const { client } = mount();
    fireEvent.click(await screen.findByRole('button', { name: /修复任务列表/ }));
    const dialog = await screen.findByRole('dialog');
    const log = within(dialog).getByRole('log', { name: '执行过程' });
    expect(log).toHaveTextContent(/先确认列表状态的来源.*我正在读取组件.*commandExecution · 执行中.*2 tools.*pnpm test/);
    const [tool] = within(log).getAllByRole('article');
    expect(within(log).getAllByRole('article')).toHaveLength(1);
    expect(tool.children).toHaveLength(2);
    expect(tool.children[0]).toHaveTextContent(/commandExecution · 执行中.*2 tools/);
    expect(tool.children[1]).toHaveClass('line-clamp-2');
    expect(tool.children[1]).toHaveTextContent('pnpm test');
    expect(log).not.toHaveTextContent('read_file');
    expect(log).not.toHaveTextContent('running-tasks.tsx');
    expect(log).not.toHaveTextContent('内部详细推理正文不应展示');
    expect(log).not.toHaveTextContent('组件内容输出不应展示');
    expect(log).not.toHaveTextContent('PASS 100 tests');
    expect(log).not.toHaveTextContent('大段文件内容');
    expect(within(log).queryByText('参数')).not.toBeInTheDocument();
    expect(within(log).queryByText('工具输出')).not.toBeInTheDocument();
    act(() => client.setQueryData(['agent-run', 'lead', 'air_original'], { run: { ...run, status: 'completed', output: '修复已验证', activities: [...run.activities, { id: 'result', kind: 'message', text: '修复已验证' }] } }));
    expect(await within(log).findAllByText('修复已验证')).toHaveLength(1);
    expect(within(dialog).queryByText('你')).not.toBeInTheDocument();
  });

  it('fits a completed tool group without a summary on one line', async () => {
    vi.mocked(api.agentRun).mockResolvedValue({
      run: {
        status: 'running',
        output: '',
        error: null,
        activities: [
          { id: 'read', kind: 'tool', toolName: 'read_file', status: 'completed' },
          { id: 'send', kind: 'tool', toolName: 'send_chat_message', status: 'completed' },
        ],
      },
    } as AgentRunDetailView);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /修复任务列表/ }));
    const dialog = await screen.findByRole('dialog');
    const [tool] = within(dialog).getAllByRole('article');
    expect(tool.children).toHaveLength(1);
    expect(tool.children[0]).toHaveTextContent(/send_chat_message · 已完成.*2 tools/);
    expect(within(tool).getByText(/send_chat_message/)).toHaveClass('truncate');
    expect(within(tool).getByText('2 tools')).toHaveClass('shrink-0', 'whitespace-nowrap');
  });

  it('loads the full project activity log in order, merges tool steps without command output, and shows a load error without losing recorded steps', async () => {
    const task = {
      id: 'project',
      status: 'running',
      goal: '修复项目',
      activities: [
        { phase: 'codex.started' },
        { phase: 'codex.item_completed', text: '已读取项目' },
        { phase: 'codex.item_started', itemId: 'cmd-1', itemType: 'commandExecution', input: 'pnpm build' },
        { phase: 'codex.item_completed', itemId: 'cmd-1', itemType: 'commandExecution', output: '构建详细日志不应展示', status: 'completed' },
      ],
      progressText: '正在验证',
    } as unknown as ChatProjectTaskView;
    vi.mocked(api.chatProjectTask).mockRejectedValue(new Error('offline'));
    mount([{ id: 'project', kind: 'project', task }]);
    fireEvent.click(await screen.findByRole('button', { name: /修复项目/ }));
    const dialog = await screen.findByRole('dialog');
    expect(api.chatProjectTask).toHaveBeenCalledWith('project', 'full');
    const log = within(dialog).getByRole('log');
    expect(log).toHaveTextContent(/已读取项目.*commandExecution.*pnpm build/);
    expect(log).not.toHaveTextContent('构建详细日志不应展示');
    expect(log).not.toHaveTextContent('codex.started');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('无法加载关联任务');
  });

  it.each(['running', 'waiting_for_input', 'paused', 'queued'])('lists an actual %s Agent without relying on transcript visibility', async (status) => {
    vi.mocked(api.agentRun).mockResolvedValue(detail(status));
    mount();
    const list = await screen.findByRole('region', { name: '任务' });
    expect(within(list).getByRole('listitem')).toHaveTextContent('@coder 修复任务列表');
    expect(within(list).queryByText('保留现有改动')).not.toBeInTheDocument();
    expect(api.agentRun).toHaveBeenCalledWith('lead', 'air_original');
  });

  it('excludes a completed Agent even when its launch receipt says running', async () => {
    const status = 'completed';
    vi.mocked(api.agentRun).mockResolvedValue(detail(status));
    const { client } = mount([{ ...candidate, invocation: { ...candidate.invocation, status: 'running' } } as ExecutionCandidate]);
    await waitFor(() => expect(client.getQueryData(['agent-run', 'lead', 'air_original'])).toEqual(detail(status)));
    expect(screen.queryByRole('region', { name: '任务' })).not.toBeInTheDocument();
  });

  it.each([
    ['failed', '失败', 'HTTP 500: provider unavailable'],
    ['cancelled', '已中断', null],
  ] as const)('retains a running Agent after it becomes %s and opens its recorded details', async (status, label, error) => {
    const { client } = mount();
    const list = await screen.findByRole('region', { name: '任务' });
    await within(list).findByRole('button', { name: /执行中/ });
    act(() => client.setQueryData(['agent-run', 'lead', 'air_original'], { run: { status, output: '', error } }));
    const row = await within(list).findByRole('button', { name: new RegExp(label) });
    if (error) expect(row).toHaveTextContent(error);
    fireEvent.click(row);
    const dialog = await screen.findByRole('dialog', { name: '详情' });
    expect(dialog).toHaveTextContent(label);
    if (error) expect(within(dialog).getByRole('alert')).toHaveTextContent(error);
  });

  it('opens only the selected task details and removes its row when it finishes while retaining the open result', async () => {
    const second = { ...candidate, id: 'second', invocation: { ...candidate.invocation, runId: 'other', task: '另一个任务' } } as ExecutionCandidate;
    const { client } = mount([candidate, second]);
    const list = await screen.findByRole('region', { name: '任务' });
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
    expect(screen.queryByRole('region', { name: '任务' })).not.toBeInTheDocument();
  });

  it('filters project task terminal states and opens the selected project detail expanded', async () => {
    const candidates = ['queued', 'running', 'waiting_for_input', 'paused', 'succeeded', 'failed', 'cancelled'].map((status) => ({ id: status, kind: 'project', task: { id: status, status, goal: `项目 ${status}\n完整说明` } as ChatProjectTaskView }) as ExecutionCandidate);
    mount(candidates);
    const list = await screen.findByRole('region', { name: '任务' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(4);
    fireEvent.click(within(list).getByRole('button', { name: /项目 waiting_for_input/ }));
    expect(await screen.findByRole('dialog', { name: '详情' })).toHaveTextContent('项目 waiting_for_input 完整说明');
  });

  it.each(['workflow', 'coder', 'upgrade'] as const)('uses the saved %s status instead of the submission receipt to filter tasks', async (kind) => {
    const submission: ChatSubmissionView = { id: kind, origin: 'web', executionId: null, outputMessageId: null, createdAt: '', updatedAt: '', message: '后台任务', settled: true, error: null, reference: kind === 'upgrade' ? { kind, jobId: 'job' } : kind === 'coder' ? { kind, runId: 'run', coderId: 'coder' } : { kind, runId: 'run', workflowVersionId: 'version' } };
    state[kind] = kind === 'upgrade' ? { phase: 'switching' } : { status: 'waiting_for_input', workflowName: '工作流任务' };
    const candidates: ExecutionCandidate[] = [{ id: kind, kind: 'submission', submission }];
    const { rerender } = mount(candidates);
    expect(await screen.findByRole('region', { name: '任务' })).toBeVisible();
    state[kind] = kind === 'upgrade' ? { phase: 'succeeded' } : { status: 'succeeded' };
    rerender(candidates);
    await waitFor(() => expect(screen.queryByRole('region', { name: '任务' })).not.toBeInTheDocument());
  });
});
