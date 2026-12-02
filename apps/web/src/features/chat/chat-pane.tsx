import { useQuery } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { CHAT_AGENT_ID, type AgentExecutionView, type AgentToolCallView, type AgentView, type ChatAttachmentView, type ChatCoder, type ChatConversationList, type ChatConversationView, type DispatchChatRequest } from '@worklite/contracts';
import { Activity, MessageCircleReply, ArrowUp, AtSign, History, ImagePlus, Plus, SquareSplitVertical, Minimize2, SlidersHorizontal, X } from 'lucide-react';
import { ApiError, api } from '@/api/client';
import { chatConversationsQueryKey, useAgentQuery, useAgentsQuery } from '@/api/queries';
import { Conversation, ConversationContent } from '@/components/ai-elements/conversation';
import { StreamingMarkdown } from '@/components/ai/streaming-markdown';
import { useTheme } from '@/components/theme-provider';
import { queryClient } from '@/lib/query-client';
import { cn } from '@/lib/utils';
import { clearNewConversationDraft, readChatDraft, writeChatDraft } from './draft-storage';
import { readInputHistory, recordInputHistory } from './input-history';
import { applyChatStreamEvent, mergeChatSnapshot, useChatStream, type ChatStreamExecution } from './use-chat-stream';
import { chatTokenText, commandOptions, formatCoders, HELP_TEXT, singleLine } from './terminal-format';
import { SpinnerStatus, TerminalTranscript, type TerminalNotice } from './terminal-transcript';

const workspaceSlug = 'personal';
const NO_RECEIPTS: ChatConversationView['pendingReceipts'] = [];
// Chrome delivers the composition-confirming Enter keydown while isComposing is still true, but
// WebKit fires compositionend first; an Enter within this window of compositionend still belongs
// to the IME confirmation and must not send.
const COMPOSITION_ENTER_GUARD_MS = 30;
const PLACEHOLDER = '描述你想完成的事…';

type MenuOption = { name: string; value: string; searchText?: string };
type Picker = { mode: 'sessions' | 'models' | 'agents'; title: string; placeholder: string; options: MenuOption[]; onSelect: (value: string) => void; onMore?: () => void; draft: string };
type DraftImage = { number: number; attachment: ChatAttachmentView };
type SelectedAgent = AgentView & { continuation?: { executionId: string; runId: string } };

type ChatPaneProps = {
  side: 'Upper' | 'Lower';
  /** The primary pane owns the URL, the remembered conversation and stored drafts. */
  primary: boolean;
  split: boolean;
  focused: boolean;
  onFocus: () => void;
  otherSessionId: string | null;
  onSessionChange: (id: string | null) => void;
  onSplit: () => void;
  onUnsplit: () => void;
  onOpenSettings: () => void;
  onOpenTasks: () => void;
  onOpenAttention: () => void;
  needsReply: boolean;
  refreshCoders: () => Promise<ChatCoder[]>;
};

const errorText = (error: unknown, fallback = 'Request failed.') => error instanceof ApiError || error instanceof Error ? error.message || fallback : fallback;
const imageLabel = (number: number) => `[Image #${number}]`;

function readSelectedConversation() {
  try { return window.localStorage.getItem('worklite.chat.selected'); } catch { return null; }
}

function stateLabel(execution: AgentExecutionView | null) {
  const status = execution?.pendingQuestion ? 'waiting_for_input' : execution?.status;
  return ({ running: 'Replying', waiting_for_input: 'Waiting for input', completed: 'Completed', failed: 'Failed', cancelled: 'Stopped' } as Record<string, string>)[status ?? ''] || 'New session';
}

export function ChatPane({ side, primary, split, focused, onFocus, otherSessionId, onSessionChange, onSplit, onUnsplit, onOpenSettings, onOpenTasks, onOpenAttention, needsReply, refreshCoders }: ChatPaneProps) {
  const navigate = useNavigate();
  const locationSearch = useRouterState({ select: (state) => state.location.search as Record<string, unknown> });
  const { applyAppearancePreference } = useTheme();
  const agentQuery = useAgentQuery(workspaceSlug, CHAT_AGENT_ID);
  const agentsQuery = useAgentsQuery();
  const [selectedId, setSelectedId] = useState<string | null>(() => primary ? (typeof locationSearch.conversation === 'string' ? locationSearch.conversation : locationSearch.agentId && !locationSearch.agentRunId ? null : readSelectedConversation()) : null);
  const [conversationView, setConversationView] = useState<ChatConversationView | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [execution, setExecution] = useState<ChatStreamExecution | null>(null);
  const [loading, setLoading] = useState(() => Boolean(selectedId));
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [notices, setNotices] = useState<TerminalNotice[]>([]);
  const [draft, setDraftState] = useState(() => primary ? readChatDraft(selectedId) ?? '' : '');
  const liveDraft = useRef(draft);
  liveDraft.current = draft;
  const [images, setImages] = useState<DraftImage[]>([]);
  const [uploading, setUploading] = useState(0);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [menuValue, setMenuValue] = useState('');
  const [dismissedCommand, setDismissedCommand] = useState<string | null>(null);
  const [dismissedQuestionId, setDismissedQuestionId] = useState<string | null>(null);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [selectedAgent, setSelectedAgent] = useState<SelectedAgent | null>(null);
  const [scrollKey, setScrollKey] = useState(0);
  const generationRef = useRef(0);
  const persistedRef = useRef({ executionId: '', ids: new Set<string>() });
  const appliedResultIdsRef = useRef(new Set<string>());
  const pendingDispatch = useRef<{ signature: string; id: string } | null>(null);
  const imeRef = useRef({ active: false, endedAt: -Infinity });
  const attachmentInput = useRef<HTMLInputElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef<{ entries: string[]; index: number; draft: string }>({ entries: [], index: -1, draft: '' });
  const nextImageRef = useRef(1);
  const pageRef = useRef<ChatConversationList | null>(null);
  const searchRef = useRef('');
  const modelChoicesRef = useRef<Array<{ providerId: string; model: string; label: string; current: boolean }>>([]);
  const coderSelectionRef = useRef<ChatCoder[]>([]);
  const noticeSerial = useRef(0);

  const print = useCallback((text: string, tone?: TerminalNotice['tone']) => {
    setNotices((current) => [...current, { id: `notice-${noticeSerial.current++}`, text, at: Date.now(), tone: tone ?? (/^(?:Error:|Failed:)/.test(text) ? 'error' : undefined) }]);
    setScrollKey((value) => value + 1);
  }, []);
  const warn = useCallback((error: unknown, fallback?: string) => print(`Error: ${errorText(error, fallback)}`, 'error'), [print]);

  const setDraft = useCallback((value: string) => {
    setDraftState(value);
    setDismissedCommand(null);
    setMentionDismissed(false);
  }, []);

  useEffect(() => { onSessionChange(selectedId); }, [onSessionChange, selectedId]);
  useEffect(() => { if (focused) editorRef.current?.focus(); }, [focused]);
  useEffect(() => () => { ++generationRef.current; }, []);

  // Primary pane: the URL and the remembered conversation follow the selected session.
  useEffect(() => {
    if (!primary) return;
    try {
      if (selectedId) window.localStorage.setItem('worklite.chat.selected', selectedId);
      else window.localStorage.removeItem('worklite.chat.selected');
    } catch { /* Server history remains authoritative. */ }
  }, [primary, selectedId]);
  useEffect(() => {
    if (primary && !picker) writeChatDraft(selectedId, draft);
  }, [primary, picker, selectedId, draft]);

  const selectConversation = useCallback((id: string | null) => {
    ++generationRef.current;
    if (primary && !picker) writeChatDraft(selectedId, draft);
    persistedRef.current = { executionId: '', ids: new Set() };
    pendingDispatch.current = null;
    setSelectedId(id);
    setActiveId(null);
    setExecution(null);
    setConversationView(null);
    setBusy(false);
    setCancelling(false);
    setNotices([]);
    setPicker(null);
    setImages([]);
    setSelectedAgent(null);
    setDismissedQuestionId(null);
    setLoading(Boolean(id));
    setDraft(primary ? readChatDraft(id) ?? '' : '');
    if (primary) void navigate({ to: '/chat', search: { view: 'conversation', conversation: id ?? undefined } });
  }, [draft, navigate, picker, primary, selectedId, setDraft]);

  useEffect(() => {
    if (!primary) return;
    const id = typeof locationSearch.conversation === 'string' ? locationSearch.conversation : null;
    if (id && id !== selectedId) selectConversation(id);
    // URL state is authoritative; switching owns the selected-id dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locationSearch.conversation]);

  // One load path with generation cancellation and backoff; a settled load polls so channel-side
  // activity keeps arriving.
  useEffect(() => {
    if (!selectedId) { setConversationView(null); return; }
    let cancelled = false;
    const generation = generationRef.current;
    let timer: number | undefined;
    let delay = 1_500;
    const load = async () => {
      if (cancelled || generation !== generationRef.current) return;
      try {
        const view = await api.chatConversation(selectedId);
        if (cancelled || generation !== generationRef.current) return;
        setConversationView(view);
        timer = window.setTimeout(load, 5_000);
      } catch (loadError) {
        if (cancelled || generation !== generationRef.current) return;
        if (loadError instanceof ApiError && loadError.status < 500) {
          warn(loadError, 'Failed to load session.');
          return;
        }
        timer = window.setTimeout(load, delay);
        delay = Math.min(delay * 2, 12_000);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [selectedId, reloadKey, warn]);

  const currentView = conversationView && conversationView.conversation.id === selectedId ? conversationView : null;
  useEffect(() => {
    if (!currentView) return;
    const next = currentView.execution;
    if (next && next.id !== activeId) appliedResultIdsRef.current = new Set(next.toolCalls.filter((call) => call.status === 'completed').map((call) => call.id));
    if (next) {
      if (persistedRef.current.executionId !== next.id) persistedRef.current = { executionId: next.id, ids: new Set() };
      for (const message of next.messages) persistedRef.current.ids.add(message.id);
    }
    setActiveId(currentView.conversation.executionId);
    setExecution((current) => mergeChatSnapshot(current, next, persistedRef.current.ids));
    setLoading(false);
    // activeId only guards the completed-tool result seed when the execution binding changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentView]);

  const running = execution?.status === 'running';
  const pendingQuestion = execution?.pendingQuestion ?? null;
  const waitingForInput = Boolean(pendingQuestion) || execution?.status === 'waiting_for_input';
  const draining = execution?.status === 'completed' && Boolean(execution.queuedMessages?.length);
  const conversationStatus = execution?.conversationStatus ?? execution?.status;
  const observing = running || waitingForInput || draining || conversationStatus === 'running' || conversationStatus === 'waiting_for_input';
  const isConfigured = Boolean(agentQuery.data?.providerId && agentQuery.data.model);

  const applyCompletedResult = useCallback(async (call: AgentToolCallView, executionId: string) => {
    const generation = generationRef.current;
    const result = call.result;
    if (!result) return;
    if (result.type === 'resource') {
      const queryKey = result.resourceType === 'provider' ? 'model-providers' : result.resourceType === 'mcp-server' ? 'mcp-servers' : `${result.resourceType}s`;
      await queryClient.invalidateQueries({ queryKey: [queryKey] });
      return;
    }
    if (result.type === 'settings') {
      const saved = await api.settings();
      queryClient.setQueryData(['settings'], saved);
      applyAppearancePreference(saved.appearance);
      return;
    }
    if (result.type === 'navigation') {
      const snapshot = await api.chatConversation(executionId);
      if (generation !== generationRef.current) return;
      const turn = snapshot.submissions.filter((submission) => submission.reference?.kind === 'conversation' && submission.executionId === executionId && submission.origin !== 'agent').at(-1);
      if (turn?.origin === 'web') void navigate({ to: result.route as never });
    }
  }, [applyAppearancePreference, navigate]);

  const applyCompletedResults = useCallback(async (next: AgentExecutionView) => {
    for (const call of next.toolCalls) {
      if (call.status !== 'completed' || appliedResultIdsRef.current.has(call.id)) continue;
      appliedResultIdsRef.current.add(call.id);
      await applyCompletedResult(call, next.id);
    }
  }, [applyCompletedResult]);

  const stream = useChatStream(activeId, observing, (event) => {
    if (persistedRef.current.executionId !== event.executionId) persistedRef.current = { executionId: event.executionId, ids: new Set() };
    setExecution((current) => applyChatStreamEvent(current, event, persistedRef.current.ids));
    if (event.data.kind === 'snapshot') void applyCompletedResults(event.data.execution);
  });

  const sendConversation = useCallback(async (message: string, executionId: string | null, extra?: Pick<DispatchChatRequest, 'questionId' | 'recoveryDecision'>) => {
    setScrollKey((value) => value + 1);
    const input = { message, target: { kind: 'conversation' as const }, executionId, ...extra };
    const signature = JSON.stringify(input);
    if (pendingDispatch.current?.signature !== signature) pendingDispatch.current = { signature, id: `web_${crypto.randomUUID()}` };
    const result = await api.dispatchChat({ ...input, submissionId: pendingDispatch.current.id });
    if (result.reference.kind !== 'conversation') throw new Error('The conversation did not return an execution.');
    const next = await api.agentExecution(workspaceSlug, CHAT_AGENT_ID, result.reference.executionId);
    pendingDispatch.current = null;
    void queryClient.invalidateQueries({ queryKey: chatConversationsQueryKey });
    return next;
  }, []);

  // Mentions start a custom top-level Agent from Chat, the same as the agent pages' "continue in Chat".
  const eligibleAgents = useMemo(() => {
    const agents = (agentsQuery.data ?? []).filter((agent) => agent.kind === 'custom');
    const children = new Set(agents.flatMap((agent) => agent.collaboration?.subAgentIds ?? []));
    return agents.filter((agent) => !children.has(agent.id));
  }, [agentsQuery.data]);
  const appliedAgentLink = useRef('');
  const { agentId: continuationAgentId, agentRunId: continuationRunId, agentExecutionId: continuationExecutionId } = locationSearch;
  useEffect(() => {
    if (!primary || typeof continuationAgentId !== 'string') { appliedAgentLink.current = ''; return; }
    const link = JSON.stringify([continuationAgentId, continuationRunId, continuationExecutionId]);
    if (appliedAgentLink.current === link) return;
    const agent = eligibleAgents.find((item) => item.id === continuationAgentId);
    if (!agent) return;
    appliedAgentLink.current = link;
    if (typeof continuationRunId === 'string' && typeof continuationExecutionId === 'string') {
      setSelectedAgent({ ...agent, continuation: { executionId: continuationExecutionId, runId: continuationRunId } });
    } else if (!continuationRunId && !continuationExecutionId) setSelectedAgent(agent);
  }, [primary, eligibleAgents, continuationAgentId, continuationRunId, continuationExecutionId]);

  async function send(text: string) {
    const generation = generationRef.current;
    if (selectedId && !activeId) { print('Session is still loading. Please wait.'); return false; }
    let message = text;
    for (const image of images) message = message.split(imageLabel(image.number)).join(`\n${image.attachment.markdown}\n`);
    if (selectedAgent) message = `[@${selectedAgent.name}](/agents/${encodeURIComponent(selectedAgent.id)}?runId=${selectedAgent.continuation ? `${encodeURIComponent(selectedAgent.continuation.runId)}&executionId=${encodeURIComponent(selectedAgent.continuation.executionId)}` : `air_${crypto.randomUUID()}`}) ${message}`;
    setBusy(true);
    try {
      if (waitingForInput && pendingQuestion && execution) {
        const next = await sendConversation(message, execution.id, { questionId: pendingQuestion.id });
        if (generation !== generationRef.current) return true;
        setExecution((current) => mergeChatSnapshot(current, next, persistedRef.current.ids));
      } else if ((running || draining) && activeId) {
        // The server inserts steering after the outstanding tool batch settles.
        const signature = JSON.stringify({ activeId, message });
        if (pendingDispatch.current?.signature !== signature) pendingDispatch.current = { signature, id: `web_${crypto.randomUUID()}` };
        const next = await api.queueAgentMessage(CHAT_AGENT_ID, activeId, message, 'steering', pendingDispatch.current.id);
        if (generation !== generationRef.current) return true;
        pendingDispatch.current = null;
        setExecution((current) => mergeChatSnapshot(current, next, persistedRef.current.ids));
      } else {
        if (!isConfigured) throw new Error('Chat model is not configured. Run /model to choose one.');
        const fresh = selectedId === null;
        const next = await sendConversation(message, activeId);
        if (generation !== generationRef.current) return true;
        setSelectedId(next.id);
        if (primary) void navigate({ to: '/chat', search: { view: 'conversation', conversation: next.id } });
        setActiveId(next.id);
        setExecution(next);
        void applyCompletedResults(next);
        if (fresh && primary) clearNewConversationDraft();
      }
      setSelectedAgent(null);
      setImages([]);
      return true;
    } catch (error) {
      if (generation === generationRef.current) warn(error);
      return false;
    } finally {
      if (generation === generationRef.current) setBusy(false);
    }
  }

  async function cancelExecution() {
    if (cancelling || !execution || !['running', 'waiting_for_input'].includes(execution.status) || execution.pendingQuestion?.recovery) {
      if (!running) print('No active run.');
      return;
    }
    const generation = ++generationRef.current;
    setCancelling(true);
    print('Stopping…');
    try {
      const next = await api.cancelAgentExecution(workspaceSlug, CHAT_AGENT_ID, execution.id);
      if (generation !== generationRef.current) return;
      setExecution((current) => {
        if (!current || current.id !== next.id) return next;
        const ids = new Set(next.messages.map((message) => message.id));
        return { ...next, messages: [...next.messages, ...current.messages.filter((message) => message.role === 'assistant' && !ids.has(message.id))] };
      });
      void queryClient.invalidateQueries({ queryKey: chatConversationsQueryKey });
    } catch (error) {
      if (generation === generationRef.current) warn(error, 'Failed to stop the run.');
    } finally {
      if (generation === generationRef.current) { setBusy(false); setCancelling(false); }
    }
  }

  async function withdrawQueued() {
    const latest = execution?.queuedMessages?.at(-1);
    if (!latest || !activeId) return false;
    const generation = generationRef.current;
    void api.removeQueuedAgentMessage(CHAT_AGENT_ID, activeId, latest.id).then((next) => {
      if (generation !== generationRef.current) return;
      setExecution(next);
      setDraftState((current) => current ? `${current}\n${latest.message}` : latest.message);
    }).catch((error: unknown) => { if (generation === generationRef.current) warn(error); });
    return true;
  }

  async function showSessions(cursor?: string) {
    const generation = generationRef.current;
    const page = await api.chatConversations({ search: searchRef.current || undefined, cursor });
    if (generation !== generationRef.current) return;
    const items = page.items.filter((item) => item.executionId && (!item.state || item.state === 'active'));
    pageRef.current = { ...page, items };
    openPicker({
      mode: 'sessions', title: 'Sessions', placeholder: 'Search sessions…',
      options: items.map((item) => ({ name: singleLine(item.title || item.id), value: item.id, searchText: `${item.title} ${item.id}` })),
      onSelect: (id) => void runLine(`/resume ${id}`),
      onMore: page.nextCursor ? () => void runLine('/more') : undefined,
    });
  }

  async function selectModel(arg: string) {
    const [agent, providers] = await Promise.all([api.agent(workspaceSlug, CHAT_AGENT_ID), api.modelProviders(workspaceSlug)]);
    queryClient.setQueryData(['agent', CHAT_AGENT_ID], agent);
    const choices = providers.filter((provider) => provider.status === 'connected').flatMap((provider) => provider.models.map((model) => ({
      providerId: provider.id, model, label: `${provider.name}/${model}`, current: provider.id === agent.providerId && model === agent.model,
    })));
    if (!choices.length) throw new Error('No models available. Configure a model provider first.');
    if (!arg) {
      modelChoicesRef.current = choices;
      openPicker({
        mode: 'models', title: 'Chat Model', placeholder: 'Search models…',
        options: choices.map(({ label, current }) => ({ name: `${label}${current ? ' (current)' : ''}`, value: label, searchText: label })),
        onSelect: (label) => void runLine(`/model ${label}`),
      });
      return;
    }
    const choice = /^\d+$/.test(arg) ? choices.find(({ label }) => label === modelChoicesRef.current[Number(arg) - 1]?.label) : choices.find(({ label }) => label === arg);
    if (!choice) throw new Error('Model not found. Run /model to list available models.');
    if (choice.current) { print(`Current Chat model: ${choice.label}.`); return; }
    const saved = await api.updateAgent(workspaceSlug, CHAT_AGENT_ID, { providerId: choice.providerId, model: choice.model, modelParameters: {}, expectedConfigurationRevision: agent.chatConfiguration?.revision });
    queryClient.setQueryData(['agent', CHAT_AGENT_ID], saved);
    print(`Chat model switched to ${choice.label} (applies next turn).`);
  }

  function openPicker(next: Omit<Picker, 'draft'>) {
    const previousDraft = liveDraft.current;
    setPicker((current) => ({ ...next, draft: current?.draft ?? previousDraft }));
    setMenuValue('');
    setDraftState('');
  }

  function chooseAgent() {
    openPicker({ mode: 'agents', title: '选择 Agent', placeholder: '搜索名称或专长…',
      options: eligibleAgents.map((agent) => ({ name: agent.name, value: agent.id, searchText: agent.name + ' ' + (agent.responsibility ?? '') })),
      onSelect: (id) => setSelectedAgent(eligibleAgents.find((agent) => agent.id === id) ?? null),
    });
    editorRef.current?.focus();
  }

  function dismissPicker(restoreDraft: boolean) {
    if (!picker) return;
    setPicker(null);
    setDraft(restoreDraft ? picker.draft : '');
  }

  async function runLine(line: string) {
    const text = line.trim();
    if (!text) { if (selectedAgent) await send(''); return; }
    const match = /^(\/\S+)(?:\s+([\s\S]*))?$/.exec(text);
    const entered = match?.[1];
    const arg = (match?.[2] ?? '').trim();
    const command = entered === '/clear' ? '/new' : entered;
    if (!command) {
      if (await send(line)) return;
      setDraftState((current) => current || line);
      return;
    }
    try {
      switch (command) {
        case '/help': print(HELP_TEXT); return;
        case '/settings': onOpenSettings(); return;
        case '/split': onSplit(); return;
        case '/unsplit': onUnsplit(); return;
        case '/cancel': await cancelExecution(); return;
        case '/status': print(`${stateLabel(execution)}${selectedId ? ` · ${selectedId}` : ''}`); return;
        case '/new':
          selectConversation(null);
          print('Started a new session. Previous sessions remain in history.');
          return;
        case '/sessions': searchRef.current = arg; await showSessions(); return;
        case '/more':
          if (pageRef.current?.nextCursor) await showSessions(pageRef.current.nextCursor);
          else print('No more sessions.');
          return;
        case '/resume': {
          if (!arg) { searchRef.current = ''; await showSessions(); return; }
          const id = /^\d+$/.test(arg) ? pageRef.current?.items[Number(arg) - 1]?.id : arg;
          if (!id) throw new Error('Invalid session index. Run /sessions first.');
          if (id === otherSessionId) throw new Error('This session is already open in the other chat pane.');
          await api.chatConversation(id);
          selectConversation(id);
          print('Session resumed.');
          return;
        }
        case '/history':
          if (!selectedId) { print('Current session is new.'); return; }
          setNotices([]);
          setExecution(null);
          persistedRef.current = { executionId: '', ids: new Set() };
          setReloadKey((value) => value + 1);
          return;
        case '/model': await selectModel(arg); return;
        case '/coders': {
          const items = await refreshCoders();
          coderSelectionRef.current = items;
          print(formatCoders(items));
          return;
        }
        case '/transfer': {
          const [selector, target, ...rest] = arg.split(/\s+/).filter(Boolean);
          if (!selector || !target || rest.length) throw new Error('Usage: /transfer <index|id> <sessionId|here> (/coders, /sessions).');
          const coders = /^\d+$/.test(selector) ? coderSelectionRef.current : await refreshCoders();
          const coder = /^\d+$/.test(selector) ? coders[Number(selector) - 1] : coders.find((item) => item.id === selector);
          if (!coder) throw new Error('Coder not found. Run /coders to refresh.');
          let conversationId = target === 'here' ? selectedId : target;
          if (!conversationId) {
            const created = await api.createChatConversation();
            conversationId = created.id;
            selectConversation(created.id);
          }
          const receipt = await api.transferChatCoder(coder.id, { kind: coder.kind, conversationId, expectedConversationId: coder.conversationId });
          print(`Transferred ${coder.id} → ${receipt.conversationId}`);
          await refreshCoders();
          return;
        }
        case '/retry':
          if (execution?.status === 'failed') {
            if (busy) throw new Error('A run is still active. Wait or run /cancel first.');
            setBusy(true);
            const generation = generationRef.current;
            try {
              const next = await api.retryAgentExecution(workspaceSlug, CHAT_AGENT_ID, execution.id);
              if (generation === generationRef.current) setExecution(next);
            } finally { if (generation === generationRef.current) setBusy(false); }
          } else if (selectedId) { stream.retry(); setReloadKey((value) => value + 1); }
          else throw new Error('No session to reconnect.');
          return;
        case '/answer': {
          if (!pendingQuestion || !execution) throw new Error('No pending question.');
          const decision = arg === 'adopt' && pendingQuestion.recovery?.commandExecutionId ? 'adopt_command' as const : arg === 'fail' && pendingQuestion.recovery ? 'mark_failed' as const : null;
          if (!decision) throw new Error('Action not supported for this question. Select an option or type a reply.');
          setBusy(true);
          const generation = generationRef.current;
          try {
            const next = await sendConversation(decision === 'adopt_command' ? 'Adopt execution' : 'Mark failed', execution.id, { questionId: pendingQuestion.id, recoveryDecision: decision });
            if (generation === generationRef.current) setExecution((current) => mergeChatSnapshot(current, next, persistedRef.current.ids));
          } finally { if (generation === generationRef.current) setBusy(false); }
          return;
        }
        default: throw new Error(`Unknown command ${command}. Run /help for commands.`);
      }
    } catch (error) { warn(error); }
  }

  // Menus: a picker (sessions/models) filters by the input text; otherwise the slash menu, the
  // @mention menu and the pending question's answers follow the input the way the CLI does.
  const commandMenu = !picker && /^\/\S*$/.test(draft) && draft !== dismissedCommand ? commandOptions(draft) : null;
  const mentionMatch = !picker && !commandMenu && !selectedAgent && !mentionDismissed ? /(?:^|\s)@([^\s@]*)$/.exec(draft) : null;
  const questionOptions: MenuOption[] = pendingQuestion ? [
    ...pendingQuestion.options.map((option, index) => ({ name: option, value: String(index + 1) })),
    ...(pendingQuestion.recovery?.commandExecutionId ? [{ name: 'Adopt execution', value: '/answer adopt' }] : []),
    ...(pendingQuestion.recovery ? [{ name: 'Mark failed', value: '/answer fail' }] : []),
  ] : [];
  const pickerSearch = draft.trim().toLowerCase();
  const pickerOptions = picker ? [
    ...picker.options.filter((option) => (option.searchText ?? option.name).toLowerCase().includes(pickerSearch)),
    ...(picker.onMore && !pickerSearch ? [{ name: 'Load more…', value: '__more__' }] : []),
  ] : [];
  const menu: { mode: string; title: string; options: MenuOption[] } | null = picker ? { mode: picker.mode, title: picker.title, options: pickerOptions }
    : commandMenu ? { mode: 'commands', title: '', options: commandMenu }
      : mentionMatch ? { mode: 'mentions', title: '', options: eligibleAgents.filter((agent) => agent.name.toLocaleLowerCase().includes(mentionMatch[1].toLocaleLowerCase())).map((agent) => ({ name: `@${agent.name}`, value: agent.id })) }
        : pendingQuestion && questionOptions.length && !busy && dismissedQuestionId !== pendingQuestion.id ? { mode: 'question', title: 'Select Answer', options: questionOptions }
          : null;
  const menuIndex = menu ? Math.max(0, menu.options.findIndex((option) => option.value === menuValue)) : 0;
  const menuOption = menu?.options[menuIndex];

  function chooseMenuOption(option: MenuOption) {
    if (!menu) return;
    if (picker) {
      dismissPicker(true);
      if (option.value === '__more__') picker.onMore?.();
      else picker.onSelect(option.value);
      return;
    }
    if (menu.mode === 'commands') { submitLine(option.value); return; }
    if (menu.mode === 'mentions') {
      const agent = eligibleAgents.find((item) => item.id === option.value);
      if (!agent) return;
      setDraftState(draft.slice(0, draft.lastIndexOf('@')));
      setSelectedAgent(agent);
      return;
    }
    if (option.value.startsWith('/')) { void runLine(option.value); return; }
    void send(option.name);
  }

  function submitLine(text: string) {
    if (uploading) return;
    if (!text.trim() && !selectedAgent) return;
    const history = historyRef.current;
    history.entries = recordInputHistory(text);
    history.index = -1;
    setDraft('');
    void runLine(text);
  }

  async function pasteImages(files: File[]) {
    const generation = generationRef.current;
    setUploading((count) => count + files.length);
    await Promise.all(files.map(async (file, index) => {
      try {
        const attachment = await api.uploadChatAttachment(file, {
          fileName: file.name || `pasted-${Date.now()}-${index + 1}.${(file.type.split('/')[1] ?? 'png').replace(/[^a-z0-9]/g, '')}`,
          conversationId: selectedId,
        });
        if (generation !== generationRef.current) return;
        const number = nextImageRef.current++;
        setImages((current) => [...current, { number, attachment }]);
        setDraftState((current) => current + imageLabel(number));
      } catch (error) {
        if (generation === generationRef.current) print(`Paste failed: ${errorText(error)}`, 'error');
      } finally {
        setUploading((count) => Math.max(0, count - 1));
      }
    }));
  }

  function handlePaste(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files).filter((file) => ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type));
    if (!files.length || picker) return;
    if (!event.clipboardData.getData('text/plain')) event.preventDefault();
    void pasteImages(files);
  }

  function isComposing(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    return event.nativeEvent.isComposing || imeRef.current.active || event.nativeEvent.keyCode === 229 || event.timeStamp - imeRef.current.endedAt < COMPOSITION_ENTER_GUARD_MS;
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (isComposing(event)) return;
    const editor = event.currentTarget;
    const stop = () => { event.preventDefault(); event.stopPropagation(); };
    const plain = !event.altKey && !event.ctrlKey && !event.metaKey;
    if (event.key === 'F1') { stop(); void runLine('/help'); return; }
    if (event.key === 'c' && event.ctrlKey && !event.metaKey && !event.shiftKey) {
      // Ctrl+C copies a selection; otherwise it clears the draft, then stops the active run.
      if (editor.selectionStart !== editor.selectionEnd || window.getSelection()?.toString()) return;
      stop();
      if (draft || images.length || selectedAgent) { setDraft(''); setImages([]); setSelectedAgent(null); dismissPicker(false); }
      else void cancelExecution();
      return;
    }
    if (event.key === 'Escape') {
      stop();
      if (picker) { dismissPicker(true); return; }
      if (menu?.mode === 'commands') { setDismissedCommand(draft); return; }
      if (menu?.mode === 'mentions') { setMentionDismissed(true); return; }
      if (menu?.mode === 'question') { setDismissedQuestionId(pendingQuestion!.id); return; }
      if (selectedAgent) { setSelectedAgent(null); return; }
      void withdrawQueued().then((withdrawn) => { if (!withdrawn && (running || busy) && !draft) void cancelExecution(); });
      return;
    }
    if (event.key === 'Backspace' && selectedAgent && !draft) { stop(); setSelectedAgent(null); return; }
    if ((event.key === 'j' && event.ctrlKey) || (event.key === 'Enter' && (event.shiftKey || event.altKey || event.metaKey))) {
      stop();
      const { selectionStart, selectionEnd, value } = editor;
      const next = `${value.slice(0, selectionStart)}\n${value.slice(selectionEnd)}`;
      setDraftState(next);
      requestAnimationFrame(() => editor.setSelectionRange(selectionStart + 1, selectionStart + 1));
      return;
    }
    if (menu && plain && (event.key === 'ArrowUp' || event.key === 'ArrowDown') && (menu.mode !== 'question' || !draft)) {
      stop();
      if (!menu.options.length) return;
      const offset = event.key === 'ArrowUp' ? -1 : 1;
      setMenuValue(menu.options[(menuIndex + offset + menu.options.length) % menu.options.length].value);
      return;
    }
    if (event.key === 'Tab' && plain && menu?.mode === 'commands') {
      stop();
      if (menuOption) setDraftState(`${menuOption.value} `);
      setDismissedCommand(null);
      return;
    }
    if (event.key === 'Enter' && plain) {
      stop();
      if (picker || menu?.mode === 'mentions') { if (menuOption) chooseMenuOption(menuOption); return; }
      if (menu?.mode === 'question' && !draft.trim()) { if (menuOption) chooseMenuOption(menuOption); return; }
      if (menu?.mode === 'commands' && menuOption) { submitLine(menuOption.value); return; }
      if (draft.endsWith('\\')) { setDraftState(`${draft.slice(0, -1)}\n`); return; }
      submitLine(draft);
      return;
    }
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && plain && !menu && !draft.includes('\n')) {
      const history = historyRef.current;
      if (draft && history.index < 0) return;
      stop();
      if (history.index < 0) { history.draft = draft; history.entries = readInputHistory(); }
      history.index = event.key === 'ArrowUp' ? Math.min(history.entries.length - 1, history.index + 1) : Math.max(-1, history.index - 1);
      setDraftState(history.index < 0 ? history.draft : history.entries[history.index]);
    }
  }

  // The editor grows with its text up to six rows, like the CLI's input box.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.style.height = 'auto';
    const line = parseFloat(getComputedStyle(editor).lineHeight) || 20;
    editor.style.height = `${Math.max(line, Math.min(editor.scrollHeight, line * 6))}px`;
  }, [draft]);

  const agent = agentQuery.data;
  const model = singleLine(agent?.model);
  const modelInfo = [model ? `model ${[singleLine(agent?.providerName), model].filter(Boolean).join('/')}` : 'Model unconfigured', agent?.runtime?.kind && `Runtime ${agent.runtime.kind}`].filter(Boolean).join(' · ');
  const questionShown = pendingQuestion && execution?.messages.some((message) => message.role === 'assistant' && message.content.includes(pendingQuestion.question));
  const showThinking = !cancelling && (running || (busy && !waitingForInput));
  const visibleImages = images.filter((image) => draft.includes(imageLabel(image.number)));
  const queued = execution?.queuedMessages ?? [];
  const showWelcome = !split && !selectedId && !execution && !busy && !notices.length;
  const recentSessions = useQuery({ queryKey: [...chatConversationsQueryKey, 'recent'], queryFn: () => api.chatConversations(), enabled: showWelcome && !picker });
  const resume = recentSessions.data?.items.filter((session) => session.executionId && session.title?.trim() && (!session.state || session.state === 'active')).slice(0, 2) ?? [];
  const placeholder = picker?.placeholder ?? (pendingQuestion ? 'Answer question…' : PLACEHOLDER);

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- clicking anywhere in a pane focuses it, as in the CLI; keyboard users switch with F6
    <section aria-label={`${side} chat`} className="wl-chat-pane flex min-h-0 min-w-0 flex-1 basis-0 flex-col overflow-hidden" onMouseDown={(event) => { if (event.button === 0) onFocus(); }}>
      <header className="wl-pane-bar">
        <span className="wl-pane-title">{currentView?.conversation.title || '工作台'}</span>
        <div className="wl-pane-tools">
          {needsReply ? <button type="button" className="wl-attention" onClick={onOpenAttention}><MessageCircleReply />待我答复</button> : null}
          <button type="button" title="后台任务" aria-label="后台任务" onClick={onOpenTasks}><Activity /></button>
          <button type="button" title="继续会话" aria-label="继续会话" onClick={() => { void runLine('/sessions'); editorRef.current?.focus(); }}><History /></button>
          <button type="button" title="新对话" aria-label="新对话" disabled={!selectedId && !notices.length && !picker} onClick={() => { selectConversation(null); editorRef.current?.focus(); }}><Plus /></button>
          <button type="button" title={split ? '收起分屏' : '打开分屏'} aria-label={split ? '收起分屏' : '打开分屏'} onClick={split ? onUnsplit : onSplit}>{split ? <Minimize2 /> : <SquareSplitVertical />}</button>
          <button type="button" title="对话设置" aria-label="对话设置" onClick={onOpenSettings}><SlidersHorizontal /></button>
        </div>
      </header>
      <div className="wl-chat-stage" data-welcome={showWelcome}>
        {split ? (
          <p className={cn('shrink-0 truncate', focused ? 'font-bold text-[var(--term-accent)]' : 'text-[var(--term-muted)]')}>
            {focused ? '› ' : '  '}{side} · {selectedId || 'New session'}
          </p>
        ) : null}
        {showWelcome ? (
          <div className="wl-studio-cover" onPointerMove={(event) => {
            if (event.pointerType !== 'mouse') return;
            const node = event.currentTarget;
            const box = node.getBoundingClientRect();
            node.style.setProperty('--studio-x', ((event.clientX - box.left) / box.width - .5) * 1.5 + '%');
            node.style.setProperty('--studio-y', ((event.clientY - box.top) / box.height - .5) * 2 + '%');
          }}>
            <img src="/illustrations/studio-light.webp" alt="" fetchPriority="high" />
            <h1>今天想<br />推进什么？</h1>
          </div>
        ) : <Conversation scrollToBottomKey={scrollKey} scrollToEndLabel="Scroll to end" className="px-0">
          <ConversationContent className="gap-[1lh] py-0">
            {loading ? <p className="text-[var(--term-muted)]">Loading session…</p> : null}
            <TerminalTranscript execution={execution} notices={notices} receipts={currentView?.pendingReceipts ?? NO_RECEIPTS} streamingReplyId={running ? execution?.streamingReplyId : undefined} />
            {pendingQuestion && !questionShown ? (
              <div className="flex min-w-0"><span className="w-[2ch] shrink-0 text-[var(--term-accent)]">•</span><StreamingMarkdown content={pendingQuestion.question} className="wl-term-md min-w-0 flex-1 text-[inherit]" /></div>
            ) : null}
            {execution?.status === 'failed' ? <p className="text-[var(--term-error)]">{execution.error || '本次对话执行失败。'} {execution.errorCode === 'too_many_tool_calls' ? '' : execution.errorCode === 'invalid_request' ? '请调整输入或模型配置后继续；需要清空上下文时输入 /new。' : execution.errorCode === 'provider' ? '请先检查模型配置，再用 /retry 重试。' : '输入 /retry 重试当前步骤，或发送新消息。'}</p> : null}
            {observing && stream.state === 'reconnecting' ? <p className="text-[var(--term-muted)]">Reconnecting… ({stream.attempt}/{stream.maxAttempts})</p> : null}
            {observing && execution?.status !== 'cancelled' && execution?.status !== 'failed' && (stream.state === 'failed' || stream.state === 'cancelled') ? <p className="text-[var(--term-error)]">Connection lost. Run /retry to reconnect.</p> : null}
            {showThinking ? <SpinnerStatus text={execution?.streamingReplyId ? 'Replying…' : 'Thinking…'} /> : null}
          </ConversationContent>
        </Conversation>}
        {menu && (menu.title || menu.options.length) ? (
          <div id={`chat-menu-${side}`} role="listbox" aria-label={menu.title || 'Commands'} className="shrink-0">
            {menu.title ? <p className="font-bold text-[var(--term-accent)]">{menu.title}</p> : null}
            {picker && !menu.options.length ? <p role="status" className="px-2 py-1 text-sm text-muted-foreground">{draft ? '没有匹配项' : picker.mode === 'agents' ? '还没有可委派的 Agent' : '没有可选项'}</p> : null}
            <MenuList idPrefix={'chat-option-' + side} options={menu.options} index={menuIndex} onHover={setMenuValue} onChoose={chooseMenuOption} />
          </div>
        ) : null}
        {queued.length ? (
          <div aria-label="Queue" className="flex max-h-[6lh] shrink-0 flex-col">
            <p className="shrink-0 text-[var(--term-muted)]">Queue</p>
            <ul className="min-h-0 overflow-y-auto text-[var(--term-muted)]">
              {queued.map((entry) => <li key={entry.id} className="whitespace-pre-wrap break-words">{entry.mode === 'steering' ? '[下一步处理]' : '[queued]'} {entry.message}</li>)}
            </ul>
          </div>
        ) : null}
        {visibleImages.length || uploading ? (
          <div className="flex shrink-0 gap-[1ch] overflow-x-auto px-[1ch]">
            {visibleImages.map((image) => <img key={image.number} src={image.attachment.url} alt={imageLabel(image.number)} title={imageLabel(image.number)} className="h-[6lh] max-w-[24ch] object-contain" />)}
            {uploading ? <p className="text-[var(--term-muted)]">Uploading image…</p> : null}
          </div>
        ) : null}
        <div className="wl-chat-composer">
          <div className="flex min-w-0 items-center gap-2">
            {selectedAgent ? <button type="button" className="wl-recipient" aria-label={'移除 ' + selectedAgent.name} onClick={() => { setSelectedAgent(null); editorRef.current?.focus(); }}>@{selectedAgent.name}{selectedAgent.continuation ? ' · continue' : ''}<X size={12} /></button> : null}
            <label htmlFor={`chat-input-${side}`} className="sr-only">Message</label>
            <textarea
              ref={editorRef}
              id={`chat-input-${side}`}
              name="chat-message"
              rows={1}
              autoComplete="off"
              spellCheck={false}
              value={draft}
              placeholder={placeholder}
              role="combobox"
              aria-expanded={Boolean(menu)}
              aria-controls={menu ? 'chat-menu-' + side : undefined}
              aria-activedescendant={menuOption ? 'chat-option-' + side + '-' + menuIndex : undefined}
              onChange={(event) => { setDraft(event.target.value); historyRef.current.index = -1; }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              onFocus={onFocus}
              onCompositionStart={() => { imeRef.current.active = true; }}
              onCompositionEnd={(event) => { imeRef.current = { active: false, endedAt: event.timeStamp }; }}
              className="min-w-0 flex-1 resize-none border-0 bg-transparent p-0 font-[inherit] text-[length:inherit] leading-[inherit] text-[var(--term-text)] caret-[var(--term-accent)] outline-none placeholder:text-[var(--term-muted)]"
            />
            {!menu ? (
              <button type="button" aria-label="Send message" disabled={Boolean(uploading) || (!draft.trim() && !selectedAgent)}
                onClick={() => { submitLine(draft); editorRef.current?.focus(); }}
                className="wl-press grid size-9 shrink-0 place-items-center rounded-full bg-brand text-brand-foreground disabled:bg-surface-subtle disabled:text-muted-foreground">
                <ArrowUp className="size-4" aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <div className="wl-compose-tools">
            {picker ? <button type="button" onClick={() => { dismissPicker(true); editorRef.current?.focus(); }}><X />返回输入</button> : <>
              {!pendingQuestion ? <button type="button" onClick={chooseAgent}><AtSign />选择 Agent</button> : null}
              <button type="button" onClick={() => attachmentInput.current?.click()} disabled={Boolean(uploading)}><ImagePlus />添加图片</button>
              <input type="file" ref={attachmentInput} hidden multiple accept="image/png,image/jpeg,image/gif,image/webp" onChange={(event) => {
                const files = Array.from(event.target.files ?? []); event.target.value = '';
                void pasteImages(files); editorRef.current?.focus();
              }} />
            </>}
          </div>
        </div>
        {showWelcome && !picker && resume.length > 0 ? <section className="wl-resume-strip" aria-label="最近会话">
          <h2>接着做</h2>
          <div>{resume.map((session) => <button type="button" key={session.id} onClick={() => selectConversation(session.id)}>
            <History aria-hidden="true" /><span>{session.title}</span><span aria-hidden="true">↗</span>
          </button>)}</div>
        </section> : null}
        <details className="wl-chat-footnote"><summary>模型与用量</summary><p>{modelInfo} · {chatTokenText(execution?.usage)}</p></details>
      </div>
    </section>
  );
}

function MenuList({ idPrefix, options, index, onHover, onChoose }: { idPrefix: string; options: MenuOption[]; index: number; onHover: (value: string) => void; onChoose: (option: MenuOption) => void }) {
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => { listRef.current?.children[index]?.scrollIntoView({ block: 'nearest' }); }, [index]);
  return (
    <ul ref={listRef} className="max-h-[7lh] overflow-y-auto rounded-lg border border-border bg-surface-raised p-1 shadow-sm">
      {options.map((option, i) => (
        <li key={option.value} role="presentation"><button type="button" role="option" id={idPrefix + '-' + i} tabIndex={-1} aria-selected={i === index}
          className={cn('block w-full cursor-pointer truncate whitespace-pre rounded-md px-2 py-1 text-left', i === index ? 'bg-brand-subtle font-semibold text-[var(--term-accent)]' : 'text-[var(--term-text)]')}
          onMouseEnter={() => onHover(option.value)}
          onMouseDown={(event) => event.preventDefault()} onClick={() => onChoose(option)}>
          {option.name}
        </button></li>
      ))}
    </ul>
  );
}
