import { agentStateText, completedAgentLimit } from './agents.mjs';
import { terminalText } from './terminal.mjs';

export function visibleCoders(items) {
  const terminal = new Set(['completed', 'succeeded', 'failed', 'cancelled']);
  const active = items.filter((item) => !terminal.has(item.status));
  const settled = items.filter((item) => terminal.has(item.status)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, completedAgentLimit);
  return [...active, ...settled];
}

export function formatCoders(items) {
  const clean = (value) => terminalText(value || '').replace(/\s+/g, ' ').trim();
  return items.length ? items.map((item, index) => `${index + 1}. ${item.id}  ${clean(item.name)} · ${clean(agentStateText(item))}\n   ${clean(item.conversationTitle) || item.conversationId || '未绑定对话'}${item.conversationTitle && item.conversationId ? ` (${item.conversationId})` : ''}`).join('\n') : '没有 coder。';
}

/** One workspace poll survives conversation switches, including an unsent new Chat. */
export function pollCoders(client, onUpdate, { signal, interval = 2000, onError = () => {} } = {}) {
  let pending, stopped = false;
  const refresh = ({ fresh = false } = {}) => {
    if (stopped || signal?.aborted) return Promise.resolve();
    if (pending) return fresh ? pending.then(() => refresh()) : pending;
    pending = client.request('/chat/coders', { signal }).then((page) => {
      if (!stopped && !signal?.aborted) onUpdate(page.items);
      return page.items;
    }).catch((error) => { if (!stopped && !signal?.aborted) onError(error); })
      .finally(() => { pending = undefined; });
    return pending;
  };
  const timer = setInterval(() => { void refresh(); }, interval); timer.unref?.();
  void refresh();
  return { refresh, stop: () => { stopped = true; clearInterval(timer); } };
}

/** Only the selected coder is read. Switching/exit aborts and discards older reads. */
export function pollCoderDetail(client, onUpdate, { signal, interval = 2000, onError = () => {} } = {}) {
  let selected, controller, pending, stopped = false;
  const refresh = () => {
    if (stopped || !selected || signal?.aborted) return Promise.resolve();
    if (pending) return pending;
    const coder = selected, current = controller;
    const path = coder.kind === 'project_task' ? `/chat/project-tasks/${encodeURIComponent(coder.id)}?activities=full`
      : coder.agentId ? `/agents/${encodeURIComponent(coder.agentId)}/history/${encodeURIComponent(coder.id)}` : null;
    if (!path) return Promise.resolve();
    const request = client.request(path, { signal: AbortSignal.any([current.signal, ...(signal ? [signal] : [])]) })
      .then((detail) => { if (!stopped && !current.signal.aborted && !signal?.aborted) onUpdate(coder.id, detail, coder.kind); })
      .catch((error) => { if (!stopped && !current.signal.aborted && !signal?.aborted) onError(coder.id, error); })
      .finally(() => { if (pending === request) pending = undefined; });
    pending = request;
    return request;
  };
  const timer = setInterval(() => { void refresh(); }, interval); timer.unref?.();
  return {
    select(coder) {
      if (stopped || (selected?.id === coder?.id && selected?.kind === coder?.kind && selected?.agentId === coder?.agentId)) return;
      controller?.abort(); selected = coder; controller = new AbortController(); pending = undefined;
      void refresh();
    },
    refresh,
    stop() { stopped = true; controller?.abort(); clearInterval(timer); },
  };
}
