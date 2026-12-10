import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentRun, AgentRunStep, ConversationMessage, ConversationDetail, ConversationStreamEvent, ConversationSummary } from '@worklite/contracts';
import { api, ApiError } from '@/api/client';
import { ChatWorkspace } from './index';

type Search = { conversation?: string; view?: 'channels' | 'info' };
const router = vi.hoisted(() => ({ search: {} as Search, listeners: new Set<() => void>() }));

vi.mock('@tanstack/react-router', async () => {
  const react = await import('react');
  const go = (search: Search) => { router.search = search; router.listeners.forEach((listener) => listener()); };
  return {
    getRouteApi: () => ({
      useSearch: () => react.useSyncExternalStore((listener) => { router.listeners.add(listener); return () => router.listeners.delete(listener); }, () => router.search),
      useNavigate: () => ({ search }: { search: Search }) => { go(search); return Promise.resolve(); },
    }),
    Link: ({ children, search, render, ...props }: { children?: React.ReactNode; search: Search; render?: React.ReactElement } & Record<string, unknown>) => {
      const { to: _to, ...rest } = props;
      const target = render ? (render.props as { search: Search }).search : search;
      return react.createElement('a', { ...rest, href: '#', onClick: (event: React.MouseEvent) => { event.preventDefault(); go(target); } }, children);
    },
  };
});

class MockEventSource {
  static readonly instances: MockEventSource[] = [];
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (event: { data: string }) => void;
  close = vi.fn();
  constructor(readonly url: string) { MockEventSource.instances.push(this); }
  emit(event: ConversationStreamEvent) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

const conversation: ConversationSummary = { id: 'conv_web', title: 'Plan', channel: 'web', busyAgents: [], lastMessage: null, createdAt: '', updatedAt: '' };
const base = { conversationId: conversation.id, createdAt: '' };
const input = (sequence: number, text: string, mentions: Array<'chat' | 'coder' | 'miniprogram'> = []): ConversationMessage => ({ ...base, id: `msg_${sequence}`, sequence, author: 'user', kind: 'input', payload: { text, mentions } });
const run = (id: string, agent: AgentRun['agent'], status: AgentRun['status'], startedAt: string, finishedAt: string | null = null): AgentRun =>
  ({ id, conversationId: conversation.id, agent, triggerMessageId: 'msg_1', status, startedAt, finishedAt, error: null });
const step = (id: string, runId: string, sequence: number, values: Partial<AgentRunStep>): AgentRunStep =>
  ({ id, runId, sequence, parentStepId: null, kind: 'tool', name: 'read', status: 'completed', input: null, output: null, at: '', ...values });

function setup({ wide = true, search = { conversation: 'conv_web' } as Search, groups = [conversation] as ConversationSummary[], messages = [] as ConversationMessage[], runs = [] as AgentRun[], steps = {} as Record<string, AgentRunStep[]>, busyAgents = [] as ConversationSummary['busyAgents'], queuedMessages = [] as ConversationDetail['queuedMessages'], totalTokens = 12_345 as number | null } = {}) {
  router.search = search;
  vi.stubGlobal('EventSource', MockEventSource);
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: wide && query === '(min-width: 768px)', addEventListener() {}, removeEventListener() {} }));
  const detail = { conversation: { ...conversation, busyAgents }, messages, queuedMessages };
  vi.spyOn(api, 'conversations').mockResolvedValue(groups);
  vi.spyOn(api, 'conversation').mockResolvedValue(detail);
  const stats = vi.spyOn(api, 'gatewayStats').mockResolvedValue({ summary: { totalTokens }, attribution: { groupBy: 'surface', groups: [{ surface: 'chat', totalTokens: 9_000 }, { surface: 'coder', totalTokens: 3_345 }] } } as Awaited<ReturnType<typeof api.gatewayStats>>);
  const listRuns = vi.spyOn(api, 'conversationRuns').mockResolvedValue(runs);
  vi.spyOn(api, 'conversationRun').mockImplementation(async (_id, runId) => ({ run: runs.find((item) => item.id === runId)!, steps: steps[runId] ?? [] }));
  render(<QueryClientProvider client={new QueryClient()}><ChatWorkspace /></QueryClientProvider>);
  return { listRuns, stats };
}

async function connected() {
  await waitFor(() => expect(MockEventSource.instances.length).toBeGreaterThan(0));
  const stream = MockEventSource.instances.at(-1)!;
  await act(async () => { stream.onopen?.(); });
  return stream;
}

beforeEach(() => { vi.stubGlobal('scrollTo', vi.fn()); window.localStorage.clear(); });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  MockEventSource.instances.length = 0;
});

it('records the opened group so the navigation can resume it', async () => {
  setup();
  await waitFor(() => expect(window.localStorage.getItem('worklite.chat.last-conversation')).toBe('conv_web'));
});

it('forgets a recorded group that no longer exists and falls back to the default view', async () => {
  window.localStorage.setItem('worklite.chat.last-conversation', 'conv_web');
  setup();
  vi.spyOn(api, 'conversation').mockRejectedValue(new ApiError(404, 'Not found'));
  cleanup();
  render(<QueryClientProvider client={new QueryClient()}><ChatWorkspace /></QueryClientProvider>);
  await waitFor(() => expect(router.search).toEqual({}));
  expect(window.localStorage.getItem('worklite.chat.last-conversation')).toBeNull();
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

it('shows Fast Router as a member: its @ dispatch and its failure note carry its name', async () => {
  const dispatched: ConversationMessage = { ...base, id: 'msg_2', sequence: 2, author: 'router', kind: 'handoff', payload: { text: '', target: 'coder', confidence: 0.92 } };
  const failed: ConversationMessage = { ...base, id: 'msg_3', sequence: 3, author: 'router', kind: 'note', payload: { text: '路由失败：upstream down' } };
  setup({ messages: [input(1, '修一下登录'), dispatched, failed] });
  expect(await screen.findByText('@代码助手')).toBeVisible();
  expect(screen.getByText('置信度 92%')).toBeVisible();
  expect(screen.getByText('路由失败：upstream down')).toBeVisible();
  expect(screen.getAllByText('Fast Router')).toHaveLength(3); // plus the group roles list in the overview
  expect(screen.queryByRole('button', { name: /查看 Fast Router/ })).toBeNull();
});

it('shows user mentions as tags and a handoff as "@代码助手 …" from Chat', async () => {
  const handoff: ConversationMessage = { ...base, id: 'msg_2', sequence: 2, author: 'chat', kind: 'handoff', payload: { text: '请修复登录', target: 'coder', runId: 'run_1' } };
  setup({ messages: [input(1, '@小程序助手 发布', ['miniprogram']), handoff] });
  expect(await screen.findByText('@小程序助手')).toHaveClass('rounded');
  const line = screen.getByText('请修复登录', { exact: false });
  expect(line.textContent?.replace(/\s+/g, ' ').trim()).toBe('@代码助手 请修复登录');
  expect(screen.getByRole('button', { name: '查看 Chat 的运行' })).toBeVisible();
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

it('shows queued messages above the input and withdraws the newest with Esc', async () => {
  setup({ busyAgents: ['coder'], queuedMessages: [{ id: 'q1', agent: 'coder', text: '先看登录' }] });
  const withdraw = vi.spyOn(api, 'withdrawQueued').mockResolvedValue({});
  const stream = await connected();
  const list = await screen.findByRole('list', { name: '排队中的消息' });
  expect(within(list).getByText('排队中 · @代码助手 先看登录')).toBeVisible();

  await act(async () => { stream.emit({ type: 'queue', queuedMessages: [{ id: 'q1', agent: 'coder', text: '先看登录' }, { id: 'q2', agent: 'coder', text: '再看注册' }] }); });
  expect(within(list).getByText('排队中 · @代码助手 再看注册')).toBeVisible();
  fireEvent.keyDown(screen.getByRole('textbox', { name: '消息' }), { key: 'Escape' });
  expect(withdraw).toHaveBeenCalledWith('conv_web', 'coder', 'q2');

  await act(async () => { stream.emit({ type: 'queue', queuedMessages: [] }); });
  expect(screen.queryByRole('list', { name: '排队中的消息' })).toBeNull();
  fireEvent.keyDown(screen.getByRole('textbox', { name: '消息' }), { key: 'Escape' });
  expect(withdraw).toHaveBeenCalledTimes(1);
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

it('wide: has no fixed group column and expands the group list from the header title', async () => {
  const last = { author: 'coder' as const, text: '已完成', createdAt: new Date().toISOString() };
  setup({ groups: [{ ...conversation, lastMessage: last, busyAgents: ['coder'] }, { ...conversation, id: 'conv_2', title: '', updatedAt: '' }] });
  expect(await screen.findByRole('region', { name: '运行面板' })).toBeVisible();
  expect(screen.getByRole('textbox', { name: '消息' })).toBeVisible();
  expect(screen.queryByRole('complementary', { name: '群聊列表' })).toBeNull();
  expect(screen.queryByRole('navigation', { name: '群聊' })).toBeNull();
  expect(screen.queryByRole('button', { name: '群聊信息' })).toBeNull();

  fireEvent.click(await screen.findByRole('button', { name: 'Plan (4)' }));
  const list = await screen.findByRole('navigation', { name: '群聊' });
  expect(await within(list).findByText('代码助手: 已完成')).toBeVisible();
  expect(within(list).getByText('新群聊')).toBeVisible();
  expect(within(list).getAllByRole('img', { name: '运行中' })).toHaveLength(1);
  expect(within(list).getByRole('link', { name: /Plan/ })).toHaveAttribute('aria-current', 'page');
  expect(screen.getByRole('button', { name: '新建群聊' })).toBeVisible();

  fireEvent.click(within(list).getByRole('link', { name: /新群聊/ }));
  await waitFor(() => expect(router.search).toEqual({ conversation: 'conv_2' }));
  await waitFor(() => expect(screen.queryByRole('navigation', { name: '群聊' })).toBeNull());
});

it('narrow: lists groups, opens a group, then its info page and back', async () => {
  const note: ConversationMessage = { ...base, id: 'msg_2', sequence: 2, author: 'coder', kind: 'note', payload: { text: '完成了', runId: 'run_1' } };
  const last = { author: 'user' as const, text: '你好', createdAt: new Date().toISOString() };
  setup({ wide: false, search: {}, groups: [{ ...conversation, lastMessage: last }], messages: [note], runs: [run('run_1', 'coder', 'running', '2026-01-01T00:00:00Z')], busyAgents: ['coder'] });
  expect(await screen.findByRole('heading', { name: '群聊' })).toBeVisible();
  expect(await screen.findByText('我: 你好')).toBeVisible();
  expect(screen.getByRole('link', { name: '微信设置' })).toBeVisible();
  expect(screen.queryByRole('textbox', { name: '消息' })).toBeNull();

  fireEvent.click(screen.getByRole('link', { name: /Plan/ }));
  expect(await screen.findByRole('heading', { name: 'Plan (4)' })).toBeVisible();
  await screen.findByText('完成了');
  expect(screen.queryByRole('region', { name: '运行面板' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: '群聊信息' }));
  expect(await screen.findByRole('heading', { name: '群聊信息' })).toBeVisible();
  const members = screen.getByRole('list', { name: '群成员' });
  expect(within(members).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['CChat9.0k', '代代码助手运行中3.3k', '小小程序助手—', 'FFast Router—']);
  expect(within(members).getByLabelText('Fast Router Token')).toHaveTextContent('—');
  expect(await screen.findByRole('region', { name: '运行面板' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '返回群聊' }));
  expect(await screen.findByRole('heading', { name: 'Plan (4)' })).toBeVisible();

  fireEvent.click(screen.getByText('完成了'));
  expect(await screen.findByRole('article', { name: '代码助手 运行' })).toHaveAttribute('data-selected', 'true');
  fireEvent.click(screen.getByRole('button', { name: '返回群聊' }));
  fireEvent.click(await screen.findByRole('button', { name: '返回群聊列表' }));
  expect(await screen.findByRole('heading', { name: '群聊' })).toBeVisible();
});

it('narrow: the settings link opens the WeChat settings page with a back button', async () => {
  setup({ wide: false, search: {} });
  fireEvent.click(await screen.findByRole('link', { name: '微信设置' }));
  expect(await screen.findByRole('heading', { name: '微信设置' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '返回群聊列表' }));
  expect(await screen.findByRole('heading', { name: '群聊' })).toBeVisible();
});

it('narrow: shows an empty state with a create button that opens the new group', async () => {
  setup({ wide: false, search: {}, groups: [] });
  const create = vi.spyOn(api, 'createConversation').mockResolvedValue({ ...conversation, id: 'conv_new' });
  expect(await screen.findByText('还没有群聊')).toBeVisible();
  fireEvent.click(screen.getAllByRole('button', { name: '新建群聊' })[1]);
  await waitFor(() => expect(create).toHaveBeenCalled());
  await waitFor(() => expect(router.search).toEqual({ conversation: 'conv_new' }));
});

it('has no @ button; typing @ opens the menu, tap picks and send shows only for a non-empty draft', async () => {
  setup({ wide: false });
  const box = await screen.findByRole('textbox', { name: '消息' });
  expect(screen.queryByRole('button', { name: '发送' })).toBeNull();
  expect(screen.queryByRole('button', { name: '提及成员' })).toBeNull();
  fireEvent.change(box, { target: { value: '@', selectionStart: 1 } });
  fireEvent.click(await screen.findByRole('option', { name: '小程序助手' }));
  expect(box).toHaveValue('@小程序助手 ');
  expect(screen.getByRole('button', { name: '发送' })).toBeVisible();
});

it('shows the group roles and this conversation\'s total tokens above the run list on wide screens', async () => {
  const { stats } = setup();
  const overview = await screen.findByRole('region', { name: '群概览' });
  expect(within(within(overview).getByRole('list', { name: '群角色' })).getAllByRole('listitem')).toHaveLength(4);
  expect(await within(overview).findByRole('status', { name: '会话 Token 总量' })).toHaveTextContent('12.3k');
  expect(stats).toHaveBeenCalledWith({ conversationId: 'conv_web', from: new Date(0).toISOString() });
  expect(within(overview).getByLabelText('Chat Token')).toHaveTextContent('9.0k');
  expect(within(overview).getByLabelText('代码助手 Token')).toHaveTextContent('3.3k');
  expect(within(overview).getByLabelText('小程序助手 Token')).toHaveTextContent('—');
  expect(within(overview).getByLabelText('Fast Router Token')).toHaveTextContent('—');
  expect(screen.getByRole('region', { name: '运行面板' })).toBeVisible();
});

it('shows only the token total on the narrow info page and a placeholder without usage', async () => {
  setup({ wide: false, search: { conversation: 'conv_web', view: 'info' }, totalTokens: null });
  const overview = await screen.findByRole('region', { name: '群概览' });
  expect(within(overview).queryByRole('list', { name: '群角色' })).toBeNull();
  expect(await within(overview).findByRole('status', { name: '会话 Token 总量' })).toHaveTextContent('暂无');
  expect(screen.getByRole('list', { name: '群成员' })).toBeVisible();
});
