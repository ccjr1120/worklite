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
