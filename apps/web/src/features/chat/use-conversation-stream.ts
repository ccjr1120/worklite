import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AgentRun, AgentRunStep, ConversationMessage, ConversationStreamEvent, GroupAgentId, QueuedConversationMessage } from '@worklite/contracts';
import { api, ApiError } from '@/api/client';

export const conversationsKey = ['conversations', 'web'] as const;

export function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : '请求失败，请重试。';
}

const newestFirst = (a: AgentRun, b: AgentRun) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id);

function upsertRun(runs: AgentRun[], run: AgentRun): AgentRun[] {
  return [...runs.filter((item) => item.id !== run.id), run].sort(newestFirst);
}

function upsertSteps(steps: AgentRunStep[], incoming: AgentRunStep[]): AgentRunStep[] {
  const byId = new Map(steps.map((step) => [step.id, step]));
  for (const step of incoming) byId.set(step.id, step);
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence);
}

/**
 * Messages, runs and live state of one conversation. The event stream resumes from the last message
 * sequence. Runs and steps are not replayed by the stream, so every (re)connection reads them again,
 * and the page reconnects when it becomes visible again because iOS drops streams of background pages.
 */
export function useConversationStream(id: string | undefined, onMissing?: (id: string) => void) {
  const queryClient = useQueryClient();
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [deltas, setDeltas] = useState<Record<string, string>>({});
  const [busyAgents, setBusyAgents] = useState<GroupAgentId[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedConversationMessage[]>([]);
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [steps, setSteps] = useState<Record<string, AgentRunStep[]>>({});
  /** Bumped on each (re)connection so open runs read their steps again. */
  const [generation, setGeneration] = useState(0);
  const [ready, setReady] = useState(!id);
  const [connectionError, setConnectionError] = useState('');
  const [loadingAttempt, setLoadingAttempt] = useState(0);
  const onMissingRef = useRef(onMissing);
  useEffect(() => { onMissingRef.current = onMissing; });

  useEffect(() => {
    if (!id) return;
    const abort = new AbortController();
    let events: EventSource | undefined;
    let sequence = 0;

    const clearDelta = (runId: string) => setDeltas((current) => {
      if (!(runId in current)) return current;
      const next = { ...current };
      delete next[runId];
      return next;
    });

    function refreshRuns() {
      void api.conversationRuns(id!, abort.signal).then((list) => {
        if (abort.signal.aborted) return;
        // The list is current as of now; runs only seen through events while it was in flight are kept.
        setRuns((current) => [...list, ...current.filter((run) => !list.some((item) => item.id === run.id))].sort(newestFirst));
        setGeneration((value) => value + 1);
      }).catch(() => undefined);
    }

    // Queue events are not replayed by the stream, so a reconnection reads the queue again.
    function refreshQueue() {
      void api.conversation(id!, abort.signal).then((detail) => { if (!abort.signal.aborted) setQueuedMessages(detail.queuedMessages); }).catch(() => undefined);
    }

    function connect() {
      events?.close();
      const source = new EventSource(api.conversationEvents(id!, sequence));
      events = source;
      let dropped = false;
      // The browser reopens a dropped stream by itself; anything run-related that happened meanwhile is read again.
      source.onopen = () => { setDeltas({}); setConnectionError(''); if (dropped) { refreshRuns(); refreshQueue(); } dropped = false; };
      source.onerror = () => { dropped = true; setConnectionError('连接中断，正在重连…'); };
      source.onmessage = (event: MessageEvent<string>) => {
        const update = JSON.parse(event.data) as ConversationStreamEvent;
        switch (update.type) {
          case 'busy':
            setBusyAgents((current) => update.busy ? [...new Set([...current, update.agent])] : current.filter((agent) => agent !== update.agent));
            void queryClient.invalidateQueries({ queryKey: conversationsKey });
            break;
          case 'delta': setDeltas((current) => ({ ...current, [update.runId]: (current[update.runId] ?? '') + update.text })); break;
          case 'message': {
            const message = update.message;
            if (message.sequence <= sequence) break;
            sequence = message.sequence;
            setMessages((current) => [...current, message]);
            if (message.kind === 'note' && message.payload.runId) clearDelta(message.payload.runId);
            void queryClient.invalidateQueries({ queryKey: conversationsKey });
            break;
          }
          case 'run': setRuns((current) => upsertRun(current, update.run)); break;
          case 'run-step': setSteps((current) => ({ ...current, [update.runId]: upsertSteps(current[update.runId] ?? [], [update.step]) })); break;
          case 'queue': setQueuedMessages(update.queuedMessages); break;
        }
      };
    }

    const onVisible = () => { if (document.visibilityState !== 'visible') return; connect(); refreshRuns(); };

    void api.conversation(id, abort.signal).then((detail) => {
      if (abort.signal.aborted) return;
      setMessages(detail.messages);
      setBusyAgents(detail.conversation.busyAgents);
      setQueuedMessages(detail.queuedMessages);
      setReady(true);
      sequence = detail.messages.at(-1)?.sequence ?? 0;
      connect();
      refreshRuns();
      document.addEventListener('visibilitychange', onVisible);
    }).catch((cause: unknown) => {
      if (abort.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 404) { onMissingRef.current?.(id); return; }
      setConnectionError(errorText(cause));
    });

    return () => { abort.abort(); events?.close(); document.removeEventListener('visibilitychange', onVisible); };
  }, [id, loadingAttempt, queryClient]);

  const loadSteps = useCallback((runId: string) => {
    if (!id) return;
    void api.conversationRun(id, runId).then((detail) => {
      setSteps((current) => ({ ...current, [runId]: upsertSteps(current[runId] ?? [], detail.steps) }));
      setRuns((current) => upsertRun(current, detail.run));
    }).catch(() => undefined);
  }, [id]);

  return { messages, deltas, busyAgents, queuedMessages, runs, steps, generation, ready, connectionError, loadSteps, retry: () => setLoadingAttempt((attempt) => attempt + 1) };
}
