import type { ComponentProps, ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentExecutionView, AgentToolCallView, AgentView, ChatCoder, ChatConversation, ModelProviderView } from '@worklite/contracts';
import '@/i18n/config';
import { api } from '@/api/client';
import { LocaleProvider } from '@/components/locale-provider';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/query-client';
import { ChatWorkspace } from './index';

const { navigate, search } = vi.hoisted(() => ({ navigate: vi.fn(), search: {} as Record<string, unknown> }));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) => select({ location: { search } }),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));
vi.mock('@/components/theme-provider', () => ({ useTheme: () => ({ applyAppearancePreference: vi.fn() }) }));
vi.mock('@/components/ai-elements/conversation', () => ({
  Conversation: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ConversationContent: (props: ComponentProps<'div'>) => <div {...props} />,
}));

const createdAt = '2026-11-10T00:00:00.000Z';
const session: ChatConversation = { id: 'cnv_1', executionId: 'cnv_1', title: 'Earlier work', status: 'completed', createdAt, updatedAt: createdAt };
const other: ChatConversation = { ...session, id: 'cnv_2', executionId: 'cnv_2', title: 'Other work' };
const chatAgent = { providerId: 'openai', providerName: 'OpenAI', model: 'gpt-5', runtime: { kind: 'native' }, chatConfiguration: { revision: 3 } } as unknown as AgentView;

function execution(overrides: Partial<AgentExecutionView> = {}): AgentExecutionView {
  return {
    id: 'cnv_1', agentId: 'agt_system_helper_chat', status: 'completed', phase: 'model', errorCode: null, pendingQuestion: null, error: null, contextDropped: 0,
    createdAt, updatedAt: createdAt, toolCalls: [], messages: [], ...overrides,
  };
}

function coder(overrides: Partial<ChatCoder> = {}): ChatCoder {
  return { id: 'run_1', kind: 'execution', agentId: 'agt_coder', name: 'coder', task: 'Fix login', status: 'running', conversationId: 'cnv_1', conversationTitle: 'Earlier work', createdAt, updatedAt: createdAt, ...overrides };
}

class Events {
  static latest: Events;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() { Events.latest = this; }
  close() {}
}

let width = 1400;
beforeEach(() => {
  width = 1400;
  for (const key of Object.keys(search)) delete search[key];
  window.localStorage.clear();
  queryClient.clear();
  navigate.mockReset();
  vi.spyOn(api, 'agent').mockResolvedValue(chatAgent);
  vi.spyOn(api, 'agents').mockResolvedValue([]);
  vi.spyOn(api, 'chatCoders').mockResolvedValue({ items: [] });
  vi.spyOn(api, 'agentRun').mockResolvedValue({ run: { status: 'running', output: '', error: null, activities: [] }, invocations: [], artifacts: [] } as never);
  vi.spyOn(api, 'chatConversations').mockResolvedValue({ items: [session, other], nextCursor: null });
  vi.spyOn(api, 'chatConversation').mockImplementation(async (id) => ({ conversation: id === other.id ? other : session, execution: execution({ id }), submissions: [], pendingReceipts: [] }));
  vi.stubGlobal('EventSource', Events);
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe() { this.callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function mount() {
  render(<QueryClientProvider client={queryClient}><LocaleProvider><TooltipProvider><ChatWorkspace /></TooltipProvider></LocaleProvider></QueryClientProvider>);
}

const input = (side = 'Upper') => within(screen.getByRole('region', { name: `${side} chat` })).getByRole('combobox');
const type = (text: string, side?: string) => fireEvent.change(input(side), { target: { value: text } });
const press = (key: string, options: Partial<KeyboardEventInit> = {}, side?: string) => fireEvent.keyDown(input(side), { key, ...options });
const enter = (text: string, side?: string) => { type(text, side); press('Enter', {}, side); };

describe('work surface', () => {
  it('opens on the composer with recent work and model details on demand', async () => {
    mount();
    expect(await screen.findByText('model OpenAI/gpt-5 · Runtime native · Chat tokens 0 (miss 0 · cache hit 0 · out 0)')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /今天想.*推进什么/ })).toBeInTheDocument();
    expect(input()).toHaveAttribute('placeholder', '描述你想完成的事…');
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier work' }));
    expect(navigate).toHaveBeenCalledWith({ to: '/chat', search: { view: 'conversation', conversation: 'cnv_1' } });
  });

  it('opens task progress and fetches detailed activity only after selection', async () => {
    vi.mocked(api.chatCoders).mockResolvedValue({ items: [
      coder({ progress: 'Reading auth.ts', model: 'gpt-5', totalTokens: 1200 }),
      coder({ id: 'run_2', name: 'reviewer', task: 'Review', status: 'failed', error: 'Timed out', updatedAt: '2026-11-10T01:00:00Z' }),
      coder({ id: 'run_3', name: 'writer', task: 'Docs', status: 'completed' }),
    ] });
    vi.mocked(api.agentRun).mockResolvedValue({ run: { status: 'running', output: '', error: null, activities: [{ id: 'a1', kind: 'tool', toolName: 'Read', summary: 'src/auth.ts', status: 'completed' }] }, invocations: [], artifacts: [] } as never);
    mount();
    expect(api.agentRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '后台任务' }));
    const sidebar = await screen.findByRole('dialog', { name: '后台任务' });
    fireEvent.click(await within(sidebar).findByRole('button', { name: /coder: Fix login/ }));
    expect(within(sidebar).getByText('coder: Fix login')).toBeInTheDocument();
    expect(within(sidebar).getAllByText('Reading auth.ts')[0]).toBeInTheDocument();
    expect(within(sidebar).getByText(/^已用时 /)).toBeInTheDocument();
    const completed = within(sidebar).getByRole('region', { name: '最近结束' });
    expect(completed).toHaveTextContent('Timed out');
    expect(completed).toHaveTextContent('writer: Docs');
    expect(await within(sidebar).findByText('● Read · Completed')).toBeInTheDocument();
    expect(within(sidebar).getByText('src/auth.ts')).toBeInTheDocument();
  });

  it('returns to the conversation that needs a reply from a narrow window', async () => {
    width = 600;
    vi.mocked(api.chatCoders).mockResolvedValue({ items: [coder({ status: 'waiting_for_input' })] });
    mount();
    await screen.findByText(/Chat tokens/);
    await waitFor(() => expect(api.chatCoders).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: '待我答复' }));
    expect(navigate).toHaveBeenCalledWith({ to: '/chat', search: { view: 'conversation', conversation: 'cnv_1' } });
  });
});

describe('transcript', () => {
  it('renders user lines, replies, grouped tools with dispatches and reply durations', async () => {
    const call = (id: string, at: string, extra: Partial<AgentToolCallView> = {}) => ({ id, status: 'completed', createdAt: at, finishedAt: at, arguments: [], output: '', result: null, workingDirectory: '', skillId: null, skillName: null, scriptPath: null, mcpServerId: null, mcpToolName: 'search', exitCode: 0, commandExecutionId: null, ...extra }) as AgentToolCallView;
    vi.mocked(api.chatConversation).mockResolvedValue({ conversation: session, submissions: [], pendingReceipts: [], execution: execution({
      usage: { requests: 6, inputTokens: 50578, outputTokens: 2513, cacheReadTokens: 32725, cacheWriteTokens: 17841, reasoningTokens: 518, costUsd: null },
      messages: [
        { id: 'u1', role: 'user', content: 'Fix the login page', createdAt: '2026-11-10T00:00:01.000Z' },
        { id: 'a1', role: 'assistant', content: 'Started a coder.', createdAt: '2026-11-10T00:00:05.000Z', replyDurationMs: 4200 },
        { id: 'p1', role: 'assistant', content: 'progress', createdAt: '2026-11-10T00:00:06.000Z', progressReport: { items: [] } as never },
      ],
      toolCalls: [
        call('t1', '2026-11-10T00:00:02.100Z'),
        call('t2', '2026-11-10T00:00:03.100Z', { mcpToolName: 'run_bg_task', agentInvocation: { agentId: 'agt_coder', agentName: 'coder', runId: 'run_1', task: 'Fix login', status: 'running', progress: 'Testing redirects' } }),
      ],
    }) });
    window.localStorage.setItem('worklite.chat.selected', session.id);
    mount();
    const pane = await screen.findByRole('region', { name: 'Upper chat' });
    expect(await within(pane).findByText('Fix the login page')).toBeInTheDocument();
    expect(within(pane).getByText('● run_bg_task · Accepted')).toBeInTheDocument();
    expect(within(pane).getByText('2 tools')).toBeInTheDocument();
    expect(within(pane).getByText(/Chat tokens 53.1k \(miss 17.9k · cache hit 32.7k · out 2.5k\)/)).toBeInTheDocument();
    expect(within(pane).getByText('@coder: Fix login · Running · Testing redirects')).toBeInTheDocument();
    expect(within(pane).getByText('Took 4.2 s')).toBeInTheDocument();
    expect(within(pane).queryByText('progress')).toBeNull();
    const text = pane.textContent!;
    expect(text.indexOf('Fix the login page')).toBeLessThan(text.indexOf('run_bg_task'));
    expect(text.indexOf('run_bg_task')).toBeLessThan(text.indexOf('Took 4.2 s'));
  });
});

describe('commands', () => {
  it('opens the slash menu, completes with Tab and prints /help', async () => {
    mount();
    await screen.findByText(/Chat tokens/);
    type('/he');
    const menu = screen.getByRole('listbox', { name: 'Commands' });
    expect(within(menu).getByRole('option', { selected: true })).toHaveTextContent('/help');
    press('Tab');
    expect(input()).toHaveValue('/help ');
    press('Enter');
    expect(await screen.findByText(/\/sessions\s+List or search sessions/)).toBeInTheDocument();
    expect(input()).toHaveValue('');
  });

  it('reports unknown commands and /status', async () => {
    mount();
    await screen.findByText(/Chat tokens/);
    enter('/nope');
    expect(await screen.findByText('Error: Unknown command /nope. Run /help for commands.')).toBeInTheDocument();
    enter('/status');
    expect(await screen.findByText('New session')).toBeInTheDocument();
  });

  it('picks a session from /sessions and resumes it', async () => {
    mount();
    await screen.findByText(/Chat tokens/);
    enter('/sessions');
    const menu = await screen.findByRole('listbox', { name: 'Sessions' });
    expect(input()).toHaveAttribute('placeholder', 'Search sessions…');
    type('other');
    expect(within(menu).getAllByRole('option')).toHaveLength(1);
    press('Enter');
    expect(await screen.findByText('Session resumed.')).toBeInTheDocument();
    expect(navigate).toHaveBeenLastCalledWith({ to: '/chat', search: { view: 'conversation', conversation: 'cnv_2' } });
    expect(input()).toHaveValue('');
  });

  it('resumes by index after /sessions and starts over with /new', async () => {
    mount();
    await screen.findByText(/Chat tokens/);
    enter('/sessions');
    await screen.findByRole('listbox', { name: 'Sessions' });
    press('Escape');
    enter('/resume 1');
    expect(await screen.findByText('Session resumed.')).toBeInTheDocument();
    await waitFor(() => expect(api.chatConversation).toHaveBeenCalledWith('cnv_1'));
    enter('/new');
    expect(await screen.findByText('Started a new session. Previous sessions remain in history.')).toBeInTheDocument();
    expect(navigate).toHaveBeenLastCalledWith({ to: '/chat', search: { view: 'conversation', conversation: undefined } });
  });

  it('switches the Chat model through /model', async () => {
    vi.spyOn(api, 'modelProviders').mockResolvedValue([
      { id: 'openai', name: 'OpenAI', status: 'connected', models: ['gpt-5', 'gpt-5-mini'] },
      { id: 'off', name: 'Off', status: 'invalid', models: ['x'] },
    ] as ModelProviderView[]);
    const update = vi.spyOn(api, 'updateAgent').mockResolvedValue({ ...chatAgent, model: 'gpt-5-mini' });
    mount();
    await screen.findByText(/Chat tokens/);
    enter('/model');
    const menu = await screen.findByRole('listbox', { name: 'Chat Model' });
    expect(within(menu).getAllByRole('option').map((option) => option.textContent)).toEqual(['OpenAI/gpt-5 (current)', 'OpenAI/gpt-5-mini']);
    press('ArrowDown');
    press('Enter');
    expect(await screen.findByText('Chat model switched to OpenAI/gpt-5-mini (applies next turn).')).toBeInTheDocument();
    expect(update).toHaveBeenCalledWith('personal', 'agt_system_helper_chat', { providerId: 'openai', model: 'gpt-5-mini', modelParameters: {}, expectedConfigurationRevision: 3 });
  });

  it('lists coders and transfers one into the current session', async () => {
    vi.mocked(api.chatCoders).mockResolvedValue({ items: [coder({ conversationId: 'cnv_9', conversationTitle: 'Elsewhere' })] });
    const transfer = vi.spyOn(api, 'transferChatCoder').mockResolvedValue({ conversationId: 'cnv_1' });
    window.localStorage.setItem('worklite.chat.selected', session.id);
    mount();
    await screen.findByText(/Chat tokens/);
    enter('/coders');
    expect(await screen.findByText(/1\. run_1 coder · Running · Fix login/)).toBeInTheDocument();
    enter('/transfer 1 here');
    expect(await screen.findByText('Transferred run_1 → cnv_1')).toBeInTheDocument();
    expect(transfer).toHaveBeenCalledWith('run_1', { kind: 'execution', conversationId: 'cnv_1', expectedConversationId: 'cnv_9' });
  });

  it('opens Chat settings with /settings', async () => {
    mount();
    await screen.findByText(/Chat tokens/);
    enter('/settings');
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ to: '/chat' }));
    const searchUpdate = navigate.mock.calls.at(-1)![0].search as (previous: Record<string, unknown>) => Record<string, unknown>;
    expect(searchUpdate({ conversation: 'cnv_1' })).toEqual({ conversation: 'cnv_1', view: 'configuration' });
  });
});

describe('messages', () => {
  it('keeps an unfinished request when selecting an Agent by responsibility', async () => {
    vi.mocked(api.agents).mockResolvedValue([{ id: 'author', name: 'Writer', kind: 'custom', responsibility: '撰写报告' }] as AgentView[]);
    mount();
    await screen.findByText(/Chat tokens/);
    type('整理调研结果');
    fireEvent.click(screen.getByRole('button', { name: '选择 Agent' }));
    type('报告');
    fireEvent.click(await screen.findByRole('option', { name: 'Writer' }));
    expect(input()).toHaveValue('整理调研结果');
    expect(screen.getByRole('button', { name: '移除 Writer' })).toBeInTheDocument();
    expect(api.chatConversation).not.toHaveBeenCalled();
  });

  it('starts a fresh addressed draft from the Agent directory', async () => {
    localStorage.setItem('worklite.chat.selected', 'old');
    search.agentId = 'author';
    vi.mocked(api.agents).mockResolvedValue([{ id: 'author', name: 'Writer', kind: 'custom' }] as AgentView[]);
    mount();
    expect(await screen.findByRole('button', { name: '移除 Writer' })).toBeInTheDocument();
    expect(api.chatConversation).not.toHaveBeenCalledWith('old');
    const dispatch = vi.spyOn(api, 'dispatchChat').mockResolvedValue({ reference: { kind: 'conversation', executionId: 'new' } } as never);
    vi.spyOn(api, 'agentExecution').mockResolvedValue(execution({ id: 'new' }));
    enter('拟定提纲');
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      executionId: null, message: expect.stringMatching(/^\[@Writer\]\(\/agents\/author\?runId=air_[^)]+\) 拟定提纲$/),
    })));
  });

  it.each(['keyboard', 'button'])('sends a new session message via %s and keeps input history', async (source) => {
    const dispatch = vi.spyOn(api, 'dispatchChat').mockResolvedValue({ reference: { kind: 'conversation', executionId: 'cnv_new' } } as never);
    vi.spyOn(api, 'agentExecution').mockResolvedValue(execution({ id: 'cnv_new', status: 'running', messages: [{ id: 'u', role: 'user', content: 'hello', createdAt }] }));
    mount();
    await screen.findByText(/Chat tokens/);
    const send = screen.getByRole('button', { name: 'Send message' });
    expect(send).toBeDisabled();
    type('hello');
    if (source === 'button') fireEvent.click(send);
    else press('Enter');
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ message: 'hello', executionId: null, target: { kind: 'conversation' } })));
    expect(await screen.findByText('Thinking…', { exact: false })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /今天想.*推进什么/ })).toBeNull();
    expect(navigate).toHaveBeenLastCalledWith({ to: '/chat', search: { view: 'conversation', conversation: 'cnv_new' } });
    press('ArrowUp');
    expect(input()).toHaveValue('hello');
  });

  it('recalls stored input history from earlier conversations', async () => {
    window.localStorage.setItem('worklite.chat.input-history', JSON.stringify(['latest', 'older']));
    mount();
    await screen.findByText(/Chat tokens/);
    press('ArrowUp');
    expect(input()).toHaveValue('latest');
    press('ArrowUp');
    expect(input()).toHaveValue('older');
    press('ArrowDown');
    press('ArrowDown');
    expect(input()).toHaveValue('');
  });

  it('queues a message during a run and Esc takes the latest one back into the input', async () => {
    const running = execution({ status: 'running' });
    vi.mocked(api.chatConversation).mockResolvedValue({ conversation: session, execution: running, submissions: [], pendingReceipts: [] });
    const queuedView = { ...running, queuedMessages: [{ id: 'q1', message: 'then add tests', mode: 'steering' as const, createdAt }] };
    const queue = vi.spyOn(api, 'queueAgentMessage').mockResolvedValue(queuedView);
    const remove = vi.spyOn(api, 'removeQueuedAgentMessage').mockResolvedValue(running);
    window.localStorage.setItem('worklite.chat.selected', session.id);
    mount();
    await screen.findByText('Thinking…', { exact: false });
    enter('then add tests');
    await waitFor(() => expect(queue).toHaveBeenCalledWith('agt_system_helper_chat', 'cnv_1', 'then add tests', 'steering', expect.any(String)));
    expect(await screen.findByLabelText('Queue')).toHaveTextContent('[下一步处理] then add tests');
    press('Escape');
    await waitFor(() => expect(remove).toHaveBeenCalledWith('agt_system_helper_chat', 'cnv_1', 'q1'));
    await waitFor(() => expect(input()).toHaveValue('then add tests'));
  });

  it('answers a pending question from the Select Answer menu', async () => {
    const waiting = execution({ status: 'waiting_for_input', pendingQuestion: { id: 'q', question: 'Which branch?', options: ['main', 'dev'], createdAt } });
    vi.mocked(api.chatConversation).mockResolvedValue({ conversation: session, execution: waiting, submissions: [], pendingReceipts: [] });
    const dispatch = vi.spyOn(api, 'dispatchChat').mockResolvedValue({ reference: { kind: 'conversation', executionId: 'cnv_1' } } as never);
    vi.spyOn(api, 'agentExecution').mockResolvedValue(execution());
    window.localStorage.setItem('worklite.chat.selected', session.id);
    mount();
    const menu = await screen.findByRole('listbox', { name: 'Select Answer' });
    expect(screen.getByText('Which branch?')).toBeInTheDocument();
    expect(input()).toHaveAttribute('placeholder', 'Answer question…');
    press('ArrowDown');
    expect(within(menu).getByRole('option', { selected: true })).toHaveTextContent('dev');
    press('Enter');
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ message: 'dev', executionId: 'cnv_1', questionId: 'q' })));
  });

  it('Ctrl+C clears the draft first, then stops the run', async () => {
    const running = execution({ status: 'running' });
    vi.mocked(api.chatConversation).mockResolvedValue({ conversation: session, execution: running, submissions: [], pendingReceipts: [] });
    const cancel = vi.spyOn(api, 'cancelAgentExecution').mockResolvedValue(execution({ status: 'cancelled' }));
    window.localStorage.setItem('worklite.chat.selected', session.id);
    mount();
    await screen.findByText('Thinking…', { exact: false });
    type('draft');
    press('c', { ctrlKey: true });
    expect(input()).toHaveValue('');
    expect(cancel).not.toHaveBeenCalled();
    press('c', { ctrlKey: true });
    await waitFor(() => expect(cancel).toHaveBeenCalledWith('personal', 'agt_system_helper_chat', 'cnv_1'));
    expect(screen.getByText('Stopping…')).toBeInTheDocument();
  });
});

describe('split panes', () => {
  it('opens a lower pane with /split, refuses the same session twice, and /unsplit returns to one pane', async () => {
    window.localStorage.setItem('worklite.chat.selected', session.id);
    mount();
    await screen.findByText(/Chat tokens/);
    enter('/split');
    const lower = await screen.findByRole('region', { name: 'Lower chat' });
    expect(screen.getByText('› Lower · New session')).toBeInTheDocument();
    expect(screen.getByText('Upper · cnv_1')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /今天想.*推进什么/ })).toBeNull();
    enter('/resume cnv_1', 'Lower');
    expect(await within(lower).findByText('Error: This session is already open in the other chat pane.')).toBeInTheDocument();
    enter('/unsplit', 'Lower');
    await waitFor(() => expect(screen.getByRole('region', { name: 'Lower chat' }).parentElement).toHaveClass('hidden'));
    expect(screen.getByRole('region', { name: 'Upper chat' }).parentElement).not.toHaveClass('hidden');
  });

  it('F6 moves focus between panes', async () => {
    mount();
    await screen.findByText(/Chat tokens/);
    enter('/split');
    await screen.findByText('› Lower · New session');
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6' })); });
    expect(screen.getByText('› Upper · New session')).toBeInTheDocument();
  });
});
