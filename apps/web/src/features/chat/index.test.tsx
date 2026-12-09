import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentRun, AgentRunStep, ConversationMessage, ConversationStreamEvent, ConversationSummary } from '@worklite/contracts';
import { api } from '@/api/client';
import { ChatWorkspace } from './index';

vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({ useSearch: () => ({ conversation: 'conv_web' }), useNavigate: () => vi.fn() }),
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

class MockEventSource {
  static readonly instances: MockEventSource[] = [];
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (event: { data: string }) => void;
  close = vi.fn();
  constructor(readonly url: string) { MockEventSource.instances.push(this); }
  emit(event: ConversationStreamEvent) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

const conversation: ConversationSummary = { id: 'conv_web', title: 'Plan', channel: 'web', busyAgents: [], createdAt: '', updatedAt: '' };
const base = { conversationId: conversation.id, createdAt: '' };
const input = (sequence: number, text: string, mentions: Array<'chat' | 'coder' | 'miniprogram'> = []): ConversationMessage => ({ ...base, id: `msg_${sequence}`, sequence, author: 'user', kind: 'input', payload: { text, mentions } });
const run = (id: string, agent: AgentRun['agent'], status: AgentRun['status'], startedAt: string, finishedAt: string | null = null): AgentRun =>
  ({ id, conversationId: conversation.id, agent, triggerMessageId: 'msg_1', status, startedAt, finishedAt, error: null });
const step = (id: string, runId: string, sequence: number, values: Partial<AgentRunStep>): AgentRunStep =>
  ({ id, runId, sequence, parentStepId: null, kind: 'tool', name: 'read', status: 'completed', input: null, output: null, at: '', ...values });

function setup({ wide = true, messages = [] as ConversationMessage[], runs = [] as AgentRun[], steps = {} as Record<string, AgentRunStep[]>, busyAgents = [] as ConversationSummary['busyAgents'] } = {}) {
  vi.stubGlobal('EventSource', MockEventSource);
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: wide && query === '(min-width: 768px)', addEventListener() {}, removeEventListener() {} }));
  const detail = { conversation: { ...conversation, busyAgents }, messages, queuedMessages: [] };
  vi.spyOn(api, 'conversations').mockResolvedValue([conversation]);
  vi.spyOn(api, 'conversation').mockResolvedValue(detail);
  const listRuns = vi.spyOn(api, 'conversationRuns').mockResolvedValue(runs);
  vi.spyOn(api, 'conversationRun').mockImplementation(async (_id, runId) => ({ run: runs.find((item) => item.id === runId)!, steps: steps[runId] ?? [] }));
  render(<QueryClientProvider client={new QueryClient()}><ChatWorkspace /></QueryClientProvider>);
  return { listRuns };
}

async function connected() {
  await waitFor(() => expect(MockEventSource.instances.length).toBeGreaterThan(0));
  const stream = MockEventSource.instances.at(-1)!;
  await act(async () => { stream.onopen?.(); });
  return stream;
}

beforeEach(() => vi.stubGlobal('scrollTo', vi.fn()));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  MockEventSource.instances.length = 0;
});

it('replays messages and renders a member reply with its author and attachment', async () => {
  const initial = input(1, 'Prepare a report');
  const note: ConversationMessage = { ...base, id: 'msg_2', sequence: 2, author: 'coder', kind: 'note', payload: { text: 'Report ready.', runId: 'run_1' } };
  const result: ConversationMessage = { ...base, id: 'msg_3', sequence: 3, author: 'coder', kind: 'artifact', payload: { path: '/tmp/report.pdf', runId: 'run_1' } };
  setup({ messages: [initial] });
  expect(await screen.findByText('Prepare a report')).toBeVisible();
  const stream = await connected();
  expect(stream.url).toBe('/api/conversations/conv_web/events?after=1');

  act(() => {
    stream.emit({ type: 'message', message: initial });
    stream.emit({ type: 'message', message: note });
    stream.emit({ type: 'message', message: result });
  });
  expect(screen.getAllByText('Prepare a report')).toHaveLength(1);
  expect(screen.getByText('Report ready.')).toBeVisible();
  expect(screen.getAllByRole('button', { name: '查看 代码助手 的运行' })).toHaveLength(2);
  expect(screen.getByRole('link', { name: 'report.pdf' })).toHaveAttribute('href', '/api/conversations/conv_web/messages/msg_3/files/0');
});

it('shows user mentions as tags and a handoff as "Chat @代码助手 …"', async () => {
  const handoff: ConversationMessage = { ...base, id: 'msg_2', sequence: 2, author: 'chat', kind: 'handoff', payload: { text: '请修复登录', target: 'coder', runId: 'run_1' } };
  setup({ messages: [input(1, '@小程序助手 发布', ['miniprogram']), handoff] });
  expect(await screen.findByText('@小程序助手')).toHaveClass('rounded');
  const line = screen.getByText('请修复登录', { exact: false });
  expect(line.textContent?.replace(/\s+/g, ' ').trim()).toBe('Chat @代码助手 请修复登录');
});

it('picks a member from the @ menu by keyboard and sends it as a mention while Chat is busy', async () => {
  setup({ busyAgents: ['chat'] });
  const box = await screen.findByRole('textbox', { name: '消息' });
  const send = vi.spyOn(api, 'sendMessage').mockResolvedValue(undefined);
  fireEvent.change(box, { target: { value: '@', selectionStart: 1 } });
  expect(within(screen.getByRole('listbox', { name: '成员' })).getAllByRole('option').map((item) => item.textContent)).toEqual(['Chat', '代码助手', '小程序助手']);
  fireEvent.keyDown(box, { key: 'ArrowDown' });
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(box).toHaveValue('@代码助手 ');
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.change(box, { target: { value: '@代码助手 修复登录', selectionStart: 11 } });
  const submit = screen.getByRole('button', { name: '发送' });
  expect(submit).toBeEnabled();
  fireEvent.click(submit);
  await waitFor(() => expect(send).toHaveBeenCalledWith('conv_web', '@代码助手 修复登录', ['coder']));
});

it('filters the @ menu while typing, closes it on Escape and sends no mention for a plain message', async () => {
  setup();
  const box = await screen.findByRole('textbox', { name: '消息' });
  const send = vi.spyOn(api, 'sendMessage').mockResolvedValue(undefined);
  fireEvent.change(box, { target: { value: 'hi @小', selectionStart: 5 } });
  expect(screen.getAllByRole('option').map((item) => item.textContent)).toEqual(['小程序助手']);
  fireEvent.keyDown(box, { key: 'Escape' });
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.change(box, { target: { value: 'a@b', selectionStart: 3 } });
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() => expect(send).toHaveBeenCalledWith('conv_web', 'a@b', []));
});

it('lists runs newest first, expands running ones with nested sub-agent steps and applies live updates', async () => {
  const runs = [run('run_old', 'chat', 'completed', '2026-01-01T00:00:00Z', '2026-01-01T00:01:05Z'), run('run_new', 'coder', 'running', '2026-01-01T00:02:00Z')];
  const steps = {
    run_new: [
      step('s1', 'run_new', 1, { kind: 'message', name: 'message', output: '先读取配置' }),
      step('s2', 'run_new', 2, { kind: 'sub_agent', name: 'reviewer', status: 'running', input: '检查变更' }),
      step('s3', 'run_new', 3, { parentStepId: 's2', name: 'grep', input: 'login', output: '3 matches' }),
    ],
  };
  setup({ runs, steps, busyAgents: ['coder'] });
  const panel = await screen.findByRole('region', { name: '运行面板' });
  const items = await within(panel).findAllByRole('article');
  expect(items.map((item) => item.getAttribute('aria-label'))).toEqual(['代码助手 运行', 'Chat 运行']);
  expect(within(items[1]).getByText('01:05')).toBeVisible();
  expect(within(items[1]).queryByText('先读取配置')).toBeNull();
  const live = within(items[0]);
  expect(await live.findByText('先读取配置')).toBeVisible();
  const nested = live.getByText('reviewer').closest('div.flex-col')!;
  expect(within(nested as HTMLElement).getByText('grep')).toBeVisible();
  expect(live.queryByText('login')).toBeNull();
  fireEvent.click(live.getByText('grep'));
  expect(live.getByText('login')).toBeVisible();
  expect(live.getByText('3 matches')).toBeVisible();

  const stream = await connected();
  act(() => {
    stream.emit({ type: 'run-step', runId: 'run_new', step: step('s4', 'run_new', 4, { name: 'edit', status: 'running' }) });
    stream.emit({ type: 'run-step', runId: 'run_new', step: step('s4', 'run_new', 4, { name: 'edit', status: 'completed' }) });
    stream.emit({ type: 'run', run: run('run_new', 'coder', 'completed', '2026-01-01T00:02:00Z', '2026-01-01T00:02:09Z') });
    stream.emit({ type: 'run', run: run('run_third', 'miniprogram', 'running', '2026-01-01T00:03:00Z') });
  });
  expect(live.getAllByText('edit')).toHaveLength(1);
  expect(live.getByRole('button', { name: /代码助手 已完成 00:09/ })).toBeVisible();
    expect(within(panel).getAllByRole('article')[0]).toHaveAccessibleName('小程序助手 运行');
});

it('stops a running member from its run', async () => {
  setup({ runs: [run('run_1', 'coder', 'running', '2026-01-01T00:00:00Z'), run('run_2', 'chat', 'completed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:03Z')], busyAgents: ['coder'] });
  const stop = vi.spyOn(api, 'cancelTurn').mockResolvedValue(undefined);
  await screen.findAllByRole('article');
  expect(screen.queryByRole('button', { name: '停止 Chat' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '停止 代码助手' }));
  expect(stop).toHaveBeenCalledWith('conv_web', 'coder');
});

it('selects a run from its message and from the busy member above the input', async () => {
  const note: ConversationMessage = { ...base, id: 'msg_2', sequence: 2, author: 'chat', kind: 'note', payload: { text: '已处理', runId: 'run_old' } };
  const runs = [run('run_old', 'chat', 'completed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:03Z'), run('run_new', 'coder', 'running', '2026-01-01T00:02:00Z')];
  setup({ messages: [input(1, 'go'), note], runs, steps: { run_old: [step('a', 'run_old', 1, { name: 'read' })] }, busyAgents: ['coder'] });
  await screen.findByText('已处理');
  const [oldRun, newRun] = [await screen.findByRole('article', { name: 'Chat 运行' }), await screen.findByRole('article', { name: '代码助手 运行' })];
  expect(oldRun).not.toHaveAttribute('data-selected');
  fireEvent.click(screen.getByText('已处理'));
  expect(await screen.findByRole('article', { name: 'Chat 运行' })).toHaveAttribute('data-selected');
  await within(screen.getByRole('article', { name: 'Chat 运行' })).findByText('read');
  fireEvent.click(screen.getByRole('button', { name: '代码助手 运行中' }));
  expect(newRun).toHaveAttribute('data-selected', 'true');
});

it('refetches runs and resumes the stream from the last sequence when the page becomes visible', async () => {
  const { listRuns } = setup({ messages: [input(1, 'go')] });
  const first = await connected();
  const stream = MockEventSource.instances.at(-1)!;
  act(() => stream.emit({ type: 'message', message: input(2, 'again') }));
  await waitFor(() => expect(listRuns).toHaveBeenCalledTimes(1));
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(first.close).toHaveBeenCalled();
  const next = MockEventSource.instances.at(-1)!;
  expect(next).not.toBe(first);
  expect(next.url).toBe('/api/conversations/conv_web/events?after=2');
  expect(listRuns).toHaveBeenCalledTimes(2);
  await act(async () => { next.onerror?.(); });
  expect(await screen.findByRole('alert')).toHaveTextContent('连接中断');
  await act(async () => { next.onopen?.(); });
  expect(listRuns).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('below md shows a top bar with the conversation and run drawers and opens a run from a reply', async () => {
  const note: ConversationMessage = { ...base, id: 'msg_2', sequence: 2, author: 'coder', kind: 'note', payload: { text: '完成了', runId: 'run_1' } };
  setup({ wide: false, messages: [note], runs: [run('run_1', 'coder', 'running', '2026-01-01T00:00:00Z')], busyAgents: ['coder'] });
  await screen.findByText('完成了');
  expect(screen.queryByRole('region', { name: '运行面板' })).toBeNull();
  expect(screen.queryByRole('navigation', { name: '会话' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: '会话列表' }));
  expect(await screen.findByRole('navigation', { name: '会话' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.queryByRole('navigation', { name: '会话' })).toBeNull());

  fireEvent.click(screen.getByRole('button', { name: '运行面板，1 个成员运行中' }));
  expect(await screen.findByRole('region', { name: '运行面板' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: '运行面板' })).toBeNull());

  fireEvent.click(screen.getByText('完成了'));
  expect(await screen.findByRole('article', { name: '代码助手 运行' })).toHaveAttribute('data-selected', 'true');
});

it('lets a tap pick a member from the @ menu on a narrow screen', async () => {
  setup({ wide: false });
  const box = await screen.findByRole('textbox', { name: '消息' });
  fireEvent.change(box, { target: { value: '@', selectionStart: 1 } });
  fireEvent.click(screen.getByRole('option', { name: '小程序助手' }));
  expect(box).toHaveValue('@小程序助手 ');
});
