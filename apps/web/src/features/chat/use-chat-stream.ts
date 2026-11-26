import { useCallback, useEffect, useRef, useState } from 'react';
import { CHAT_AGENT_ID, type AgentExecutionEvent, type AgentExecutionView } from '@worklite/contracts';
import { api, parseAgentExecutionEvent } from '@/api/client';

const RETRY_DELAYS = [1_000, 2_000, 4_000, 8_000, 16_000];
const CONNECT_TIMEOUT = 15_000;
const IDLE_TIMEOUT = 45_000;
type StreamState = 'connected' | 'reconnecting' | 'failed' | 'cancelled';

// Chat owns this transport; reconnecting never launches or retries an Agent execution.
export function useChatStream(executionId: string | null, enabled: boolean, onEvent: (event: AgentExecutionEvent) => void) {
  const [state, setState] = useState<StreamState>('connected');
  const [attempt, setAttempt] = useState(0);
  const [generation, setGeneration] = useState(0);
  const cursor = useRef({ executionId, sequence: 0 });
  const handler = useRef(onEvent);
  const stop = useRef<() => void>(() => undefined);
  useEffect(() => { handler.current = onEvent; }, [onEvent]);
  const retry = useCallback(() => setGeneration((value) => value + 1), []);
  const cancel = useCallback(() => { stop.current(); setState('cancelled'); }, []);

  useEffect(() => {
    if (cursor.current.executionId !== executionId) cursor.current = { executionId, sequence: 0 };
    if (!executionId || !enabled) { setState('connected'); setAttempt(0); return; }
    let stopped = false;
    let source: EventSource | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const close = () => {
      if (watchdog) clearTimeout(watchdog);
      source?.close();
      source = undefined;
    };
    const dispose = () => {
      stopped = true;
      close();
      if (retryTimer) clearTimeout(retryTimer);
    };
    stop.current = dispose;
    const healthy = () => { failures = 0; setAttempt(0); setState('connected'); };
    const armWatchdog = (timeout: number) => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(disconnected, timeout);
    };
    function disconnected() {
      if (stopped || !source) return;
      close(); // Disable EventSource's unbounded built-in retry; keep our persisted cursor.
      if (failures >= RETRY_DELAYS.length) { setState('failed'); return; }
      setState('reconnecting');
      setAttempt(failures + 1);
      retryTimer = setTimeout(connect, RETRY_DELAYS[failures++]);
    }
    function connect() {
      if (stopped) return;
      const url = `${api.agentExecutionEventsUrl(CHAT_AGENT_ID, executionId!)}?afterSequence=${cursor.current.sequence}`;
      const current = new EventSource(url, { withCredentials: true });
      source = current;
      armWatchdog(CONNECT_TIMEOUT);
      current.onopen = () => {
        if (stopped || source !== current) return;
        setState('connected');
        armWatchdog(IDLE_TIMEOUT);
      };
      // A healthy heartbeat prevents reconnect loops during long model/tool operations.
      current.addEventListener?.('ping', () => {
        if (stopped || source !== current) return;
        healthy(); armWatchdog(IDLE_TIMEOUT);
      });
      current.onerror = () => { if (source === current) disconnected(); };
      current.onmessage = (message) => {
        if (stopped || source !== current) return;
        try {
          const event = parseAgentExecutionEvent(message.data);
          if (event.executionId !== executionId || (event.sequence > 0 && event.sequence <= cursor.current.sequence)) return;
          handler.current(event);
          // Advance only after successful parsing/application, so an interrupted replay is resumable.
          if (event.sequence > 0) cursor.current.sequence = event.sequence;
          healthy(); armWatchdog(IDLE_TIMEOUT);
        } catch { disconnected(); }
      };
    }
    setAttempt(0);
    setState('connected');
    connect();
    return dispose;
  }, [executionId, enabled, generation]);

  return { state, attempt, maxAttempts: RETRY_DELAYS.length, retry, cancel };
}

export type ChatStreamExecution = AgentExecutionView & { streamingReplyId?: string };

export function mergeChatSnapshot(current: ChatStreamExecution | null, next: AgentExecutionView | null, persistedIds: ReadonlySet<string> = new Set()): ChatStreamExecution | null {
  if (!current || !next || current.id !== next.id) return next;
  if (next.updatedAt < current.updatedAt) return current;
  const ids = new Set(next.messages.map((entry) => entry.id));
  const drafts = current.messages.filter((entry) => entry.role === 'assistant' && !ids.has(entry.id) && !persistedIds.has(entry.id));
  const streamingReplyId = next.status === 'running' && drafts.some((entry) => entry.id === current.streamingReplyId) ? current.streamingReplyId : undefined;
  const progress = new Map(current.messages.filter((entry) => entry.agentMessage?.format === 'progress').map((entry) => [entry.id, entry]));
  const messages = next.messages.map((entry) => {
    const live = progress.get(entry.id);
    return entry.agentMessage?.format === 'progress' && live?.agentMessage && live.agentMessage.seq > entry.agentMessage.seq ? live : entry;
  });
  return { ...next, messages: [...messages, ...drafts], streamingReplyId };
}

// Snapshot/REST messages are already persisted in full. Their earlier replayed deltas
// must never be appended again, even when a polling response arrived before the SSE snapshot.
export function applyChatStreamEvent(current: ChatStreamExecution | null, event: AgentExecutionEvent, persistedIds: Set<string>): ChatStreamExecution | null {
  const data = event.data;
  if (data.kind === 'snapshot') {
    for (const message of data.execution.messages) persistedIds.add(message.id);
    return mergeChatSnapshot(current, data.execution, persistedIds);
  }
  if (!current) return current;
  if (data.kind === 'status' && data.status !== 'running' && current.streamingReplyId) return { ...current, streamingReplyId: undefined };
  if (data.kind === 'background_task') return data.task.kind !== 'agent' && data.task.executionId === current.id ? { ...current, backgroundTask: data.task } : current;
  if (data.kind === 'context_compaction') return data.progress.userMessageId === current.messages.filter((item) => item.role === 'user').at(-1)?.id ? { ...current, contextCompaction: data.progress } : current;
  if (data.kind === 'agent_message') {
    const message = { id: data.messageId, role: 'assistant' as const, content: data.content, createdAt: event.createdAt, agentMessage: data, ...(data.format === 'progress' ? { progressReport: data.payload } : {}) };
    const existing = current.messages.find((item) => item.id === message.id);
    if (existing?.agentMessage && existing.agentMessage.seq >= data.seq) return current;
    return { ...current, messages: existing ? current.messages.map((item) => item.id === message.id ? message : item) : [...current.messages, message] };
  }
  if (data.kind === 'message_delta' && !persistedIds.has(data.messageId)) {
    const existing = current.messages.find((item) => item.id === data.messageId);
    const presentation = data.progressReport ? { progressReport: data.progressReport } : {};
    const content = data.finalText ?? (existing?.content ?? '') + data.delta;
    const messages = existing
      ? current.messages.map((item) => item.id === data.messageId ? { ...item, content, ...presentation } : item)
      : [...current.messages, { id: data.messageId, role: 'assistant' as const, content, createdAt: event.createdAt, ...presentation }];
    const streamingReplyId = data.finalText === undefined ? data.messageId
      : current.streamingReplyId === data.messageId ? undefined : current.streamingReplyId;
    return { ...current, messages, streamingReplyId };
  }
  return current;
}
