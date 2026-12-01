import { agentStateText } from './agents.mjs';
import { terminalText } from './terminal.mjs';

export function formatCoders(items) {
  const clean = (value) => terminalText(value || '').replace(/\s+/g, ' ').trim();
  return items.length ? items.map((item, index) => `${index + 1}. ${item.id}  ${clean(item.name)} · ${clean(agentStateText(item))}\n   ${clean(item.conversationTitle) || item.conversationId || 'Unassigned'}${item.conversationTitle && item.conversationId ? ` (${item.conversationId})` : ''}`).join('\n') : 'No coders.';
}

/** One workspace poll survives conversation switches, including an unsent new Chat. */
export function pollCoders(client, onUpdate, { signal, interval = 2000, onError = () => {} } = {}) {
  return pollWorkspace(() => client.request('/chat/coders', { signal }).then((page) => page.items), onUpdate, { signal, interval, onError });
}

export function pollStatusPanels(client, onUpdate, { signal, interval = 10_000, onError }) {
  return pollWorkspace(() => client.request('/status-panels', { signal }).then((page) => page.panels), onUpdate, { signal, interval, onError });
}

function pollWorkspace(read, onUpdate, { signal, interval, onError }) {
  let pending, stopped = false;
  const refresh = ({ fresh = false } = {}) => {
    if (stopped || signal?.aborted) return Promise.resolve();
    if (pending) return fresh ? pending.then(() => refresh()) : pending;
    pending = read().then((items) => {
      if (!stopped && !signal?.aborted) onUpdate(items);
      return items;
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
    const path = coder.agentId ? `/agents/${encodeURIComponent(coder.agentId)}/history/${encodeURIComponent(coder.id)}` : null;
    if (!path) return Promise.resolve();
    const request = client.request(path, { signal: AbortSignal.any([current.signal, ...(signal ? [signal] : [])]) })
      .then((detail) => { if (!stopped && !current.signal.aborted && !signal?.aborted) onUpdate(coder.id, detail); })
      .catch((error) => { if (!stopped && !current.signal.aborted && !signal?.aborted) onError(coder.id, error); })
      .finally(() => { if (pending === request) pending = undefined; });
    pending = request;
    return request;
  };
  const timer = setInterval(() => { void refresh(); }, interval); timer.unref?.();
  return {
    select(coder) {
      if (stopped || (selected?.id === coder?.id && selected?.agentId === coder?.agentId)) return;
      controller?.abort(); selected = coder; controller = new AbortController(); pending = undefined;
      void refresh();
    },
    refresh,
    stop() { stopped = true; controller?.abort(); clearInterval(timer); },
  };
}
