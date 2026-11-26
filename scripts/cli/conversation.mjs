import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError } from './options.mjs';
import { conversationPath, executionPath, executionEvents, isRetryableConnectionError } from './client.mjs';

export function isBusy(view) {
  if (view?.pendingQuestion || view?.status === 'waiting_for_input') return false;
  return view?.status === 'running';
}

function callTimestamp(call, userTimesBySecond) {
  const created = Date.parse(call.createdAt);
  if (!Number.isFinite(created)) return Infinity;
  if (created % 1000 !== 0) return created;
  // Stored tool rows can have whole-second precision. A user message from that second can have
  // started the call, provided the call hadn't already finished when it was admitted.
  const finished = Date.parse(call.finishedAt);
  const userTime = userTimesBySecond.get(created / 1000)?.findLast((at) =>
    at > created && (!Number.isFinite(finished) || at < finished));
  return userTime ?? created;
}

/** Track persisted messages separately from live deltas, including replay and updated canonical messages. */
export class Transcript {
  constructor({ onText = () => {}, onBoundary = () => {}, onUser, onTool, onReplyComplete } = {}) {
    this.messages = new Map(); this.rendered = new Map(); this.hidden = new Set(); this.persisted = new Set(); this.onText = onText; this.onBoundary = onBoundary; this.onUser = onUser; this.lastId = null;
    this.onTool = onTool; this.toolCalls = new Map(); this.onReplyComplete = onReplyComplete;
  }
  append(id, text, message, streaming = false) {
    if (!text) return;
    if (this.lastId !== id) { if (this.lastId) this.onBoundary(); this.lastId = id; }
    // Rich renderers use the canonical message to replace revised text in place.
    this.onText(text, message, streaming);
  }
  render(message, final = false, streaming = false) {
    // Keep progress as evidence for Running Task, including legacy reports, but never print it.
    if (this.hidden.has(message.id) || message.agentMessage?.format === 'progress' || message.progressReport) { this.hidden.add(message.id); return; }
    const before = [...this.messages.values()].slice(0, [...this.messages.keys()].indexOf(message.id));
    const previous = before.at(-1);
    const ownResult = (entry) => entry?.agentMessage?.format === 'result' && entry.agentMessage.executionId === this.executionId;
    // Old servers saved both a delivered result and independently generated final text.
    // Provenance and the user-turn boundary, rather than text equality, choose the reply.
    const turn = before.slice(before.map((entry) => entry.role).lastIndexOf('user') + 1);
    const hasResult = turn.some(ownResult);
    const echoedUpdate = turn.some((entry) => entry.agentMessage?.executionId === this.executionId
      && ['note', 'progress'].includes(entry.agentMessage.format)
      && (final ? entry.content.trim() === message.content.trim() : entry.content.trim().startsWith(message.content.trim())));
    if (!message.agentMessage && (hasResult || echoedUpdate)) {
      if (final || hasResult) this.hidden.add(message.id);
      return;
    }
    const mirrored = previous?.role === 'assistant' && ownResult(message) && !previous.agentMessage;
    if (mirrored && final && previous.content === message.content) {
      if (final) this.hidden.add(message.id);
      return;
    }
    const shown = this.rendered.get(message.id) || '';
    const content = message.content || '';
    const suffix = content.startsWith(shown) ? content.slice(shown.length) : `\n${content}`;
    this.rendered.set(message.id, content);
    this.append(message.id, suffix, message, streaming);
  }
  snapshot(view, { silent = false } = {}) {
    this.executionId = view.id;
    const messages = view.messages || [];
    const calls = [];
    if (this.onTool && !silent && view.toolCalls?.length) {
      const userTimes = messages.filter((message) => message.role === 'user').map((message) => Date.parse(message.createdAt));
      const userTimesBySecond = Map.groupBy(userTimes, (at) => Math.floor(at / 1000));
      for (const call of view.toolCalls) calls.push({ call, at: callTimestamp(call, userTimesBySecond) });
      calls.sort((a, b) => a.at - b.at);
    }
    let nextCall = 0;
    for (const message of messages) {
      const at = Date.parse(message.createdAt);
      while (nextCall < calls.length && calls[nextCall].at < at) {
        this.tool(calls[nextCall++].call);
      }
      const old = this.messages.get(message.id);
      if (message.role === 'user') {
        if (!old && this.onUser && !silent) { this.finish(); this.onUser(message.content); }
        this.messages.set(message.id, message); this.persisted.add(message.id); continue;
      }
      this.complete(message, silent);
    }
    for (; nextCall < calls.length; nextCall++) this.tool(calls[nextCall].call);
  }
  tool(call) {
    if (!this.onTool || !call.id || !call.status) return;
    const old = this.toolCalls.get(call.id);
    // Reconciliation may already know the outcome when a running event is replayed.
    if (old && old.status !== 'running' && call.status === 'running') return;
    call = { ...old, ...call };
    const before = old?.agentInvocation;
    const invocation = call.agentInvocation;
    if (old?.status === call.status && old.mcpToolName === call.mcpToolName && old.skillName === call.skillName
      && before?.status === invocation?.status && before?.agentId === invocation?.agentId
      && before?.agentName === invocation?.agentName && before?.task === invocation?.task) return;
    this.toolCalls.set(call.id, call);
    this.onTool(call);
  }
  complete(message, silent = false, canonical = false) {
    const old = this.messages.get(message.id);
    const wasPersisted = this.persisted.has(message.id);
    const content = message.content || '';
    // Ignore an older snapshot that would truncate a live message.
    if (old?.agentMessage && message.agentMessage && old.agentMessage.seq > message.agentMessage.seq) return;
    if (old && !message.agentMessage && old.content.startsWith(content) && old.content !== content && !canonical) return;
    if (wasPersisted && Number.isFinite(old?.replyDurationMs) && !Number.isFinite(message.replyDurationMs)) {
      message = { ...message, replyDurationMs: old.replyDurationMs };
    }
    this.messages.set(message.id, message); this.persisted.add(message.id);
    if (silent || message.kind === 'summary_divider') { this.rendered.set(message.id, content); return; }
    this.render(message, true);
    const changed = !wasPersisted || old?.replyDurationMs !== message.replyDurationMs || old?.content !== content;
    if (this.onReplyComplete && changed && content.trim() && !this.hidden.has(message.id)) {
      this.onReplyComplete(message);
      if (this.lastId === message.id) this.lastId = null;
    }
  }
  apply(event) {
    const data = event.data;
    this.executionId = event.executionId;
    if (data.kind === 'snapshot') this.snapshot(data.execution);
    if (data.kind === 'tool_call') this.tool(data.call);
    if (data.kind === 'message_delta' && !this.persisted.has(data.messageId)) {
      if (typeof data.finalText === 'string') {
        this.complete({ id: data.messageId, role: 'assistant', content: data.finalText, replyDurationMs: data.replyDurationMs }, false, true);
        return;
      }
      const old = this.messages.get(data.messageId);
      this.messages.set(data.messageId, { id: data.messageId, role: 'assistant', content: (old?.content || '') + data.delta, ...(data.progressReport || old?.progressReport ? { progressReport: data.progressReport || old.progressReport } : {}) });
      this.render(this.messages.get(data.messageId), false, true);
    }
    if (data.kind === 'agent_message') {
      const old = this.messages.get(data.messageId);
      if (old?.agentMessage?.seq >= data.seq) return;
      this.complete({ id: data.messageId, role: 'assistant', content: data.content, createdAt: event.createdAt, replyDurationMs: data.replyDurationMs, agentMessage: data });
    }
  }
  finish() { if (this.lastId) this.onBoundary(); this.lastId = null; }
  assistantMessages() { return [...this.messages.values()].filter((message) => message.role === 'assistant' && message.kind !== 'summary_divider' && !this.hidden.has(message.id)); }
}

export class Conversation {
  constructor(client, store, { onWarning = () => {} } = {}) { this.client = client; this.store = store; this.onWarning = onWarning; this.id = null; this.view = null; this.failedSubmission = null; this.sequence = 0; }
  remember() { try { this.store.save(this.id); } catch { this.onWarning('Connected, but could not save local session state. Run /status to view session ID.'); } }
  async readSession(id, signal) {
    const result = await this.client.request(conversationPath(id), { signal });
    signal?.throwIfAborted();
    if (!result.execution) throw new CliError('Record is not a Chat session. Choose another session.');
    if (result.conversation?.state && result.conversation.state !== 'active') throw new CliError('Session has ended. Start a new session with --new or /new.');
    return result.execution;
  }
  selectSession(id, view) {
    if (this.id !== id) this.failedSubmission = null;
    this.sequence = 0; this.id = id; this.view = view; this.remember();
    return view;
  }
  async load(id, signal) {
    return this.selectSession(id, await this.readSession(id, signal));
  }
  fresh() { this.sequence = 0; this.id = null; this.view = null; this.failedSubmission = null; this.remember(); }
  async refresh(signal) {
    signal?.throwIfAborted();
    if (!this.id) return null;
    const id = this.id;
    const result = await this.client.request(conversationPath(id), { signal });
    signal?.throwIfAborted();
    if (this.id !== id) return this.view;
    this.view = result.execution; return this.view;
  }
  async send(text, signal, extra = {}) {
    const question = this.view?.pendingQuestion;
    const answer = question?.options?.length && /^\d+$/.test(text.trim()) ? question.options[Number(text.trim()) - 1] ?? text : text;
    const body = { submissionId: `cli_${randomUUID()}`, message: answer, target: { kind: 'conversation' }, executionId: this.id,
      ...(question ? { questionId: question.id } : {}), ...extra };
    this.failedSubmission = body;
    return this.submit(body, signal);
  }
  async submit(body, signal) {
    const result = await this.client.dispatch(body, signal);
    if (result.reference?.kind !== 'conversation' || !result.reference.executionId) throw new CliError('Server did not return a valid session.');
    this.sequence = result.reference.afterSequence || 0; this.failedSubmission = null; this.id = result.reference.executionId; this.view = null; this.remember();
    return result.reference;
  }
  async queue(entry, signal) {
    if (!this.id) throw new CliError('Waiting for first message to create a session before queuing.');
    // Normal CLI input waits for the current Chat turn to finish.
    // /messages also accepts completed turns, covering settlement during transport.
    return this.client.request(`${executionPath(this.id)}/messages`, { method: 'POST', signal,
      body: JSON.stringify({ message: entry.text, mode: 'follow_up', messageId: entry.id.slice('queued_'.length) }) });
  }
  async removeQueuedMessage(id, signal) {
    return this.client.request(`${executionPath(this.id)}/queued-messages/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
  }
  async cancel(signal) {
    if (!this.id) return;
    this.view = await this.client.request(`${executionPath(this.id)}/cancel`, { method: 'POST', signal, timeout: 5000 });
  }
  async observe(transcript, { signal, afterSequence = this.sequence, onState = () => {}, onActivity = () => {}, onReconnect = () => {}, retryDelays, idleTimeout, recoveryDelay = 2000, observeWhileWaiting = false } = {}) {
    let cursor = afterSequence, eofFailures = 0;
    // Interactive observers keep background Agents visible while the user answers a question.
    // Batch callers still return the pending question immediately.
    const observing = () => isBusy(this.view) || observeWhileWaiting;
    const reconcile = async (retry = false) => {
      for (;;) {
        try { await this.refresh(signal); break; }
        catch (error) {
          if (!retry || signal?.aborted || !isRetryableConnectionError(error)) throw error;
          await delay(recoveryDelay, undefined, { signal });
        }
      }
      signal?.throwIfAborted();
      if (!this.view) throw new CliError('Session no longer exists.');
      transcript.snapshot(this.view); if (!isBusy(this.view)) transcript.finish(); onState(this.view);
    };
    const onExhausted = async () => {
      await delay(recoveryDelay, undefined, { signal });
      await reconcile(true);
      // REST has the current state but no event cursor. A fresh subscription starts
      // at the server's latest snapshot, avoiding replay of old status transitions.
      if (observing()) return 0;
    };
    await reconcile(observeWhileWaiting);
    while (observing()) {
      for await (const event of executionEvents(this.client, this.id, { afterSequence: cursor, signal, onReconnect, onExhausted, retryDelays, idleTimeout, follow: observeWhileWaiting })) {
        signal?.throwIfAborted();
        transcript.apply(event);
        if (event.sequence > 0) {
          cursor = event.sequence;
          this.sequence = Math.max(this.sequence, cursor);
          eofFailures = 0;
        }
        if (event.data.kind === 'native_activity') onActivity(event.data);
        if (event.data.kind === 'snapshot') {
          const execution = event.data.execution;
          // A replayed snapshot can precede the cumulative usage already loaded by REST.
          const usage = this.view?.usage;
          this.view = usage?.requests > (execution.usage?.requests ?? 0) ? { ...execution, usage } : execution;
          onState(this.view);
        }
        if (event.data.kind === 'status') { this.view = { ...this.view, ...event.data, conversationStatus: event.data.conversationStatus }; onState(this.view); }
        if (event.data.kind === 'tool_call') {
          const call = event.data.call, calls = this.view.toolCalls || [];
          const old = calls.find((entry) => entry.id === call.id);
          // Incremental calls may omit the invocation/task metadata enriched by snapshots.
          const updated = { ...old, ...call };
          this.view = { ...this.view, toolCalls: old ? calls.map((entry) => entry.id === call.id ? updated : entry) : [...calls, updated] };
          onState(this.view);
        }
        if (event.data.kind === 'agent_message') {
          this.view = { ...this.view, messages: [...transcript.messages.values()] };
          onState(this.view);
        }
        if (!isBusy(this.view)) transcript.finish();
        // Reconcile after settling so final messages and pending questions are never lost.
        if ((event.data.kind === 'status' && event.data.status !== 'running') || (['snapshot', 'agent_message'].includes(event.data.kind) && !observing())) {
          await reconcile(true);
          if (!observing()) { transcript.finish(); return this.view; }
        }
      }
      if (!observing()) break;
      await reconcile(true);
      if (!observing()) break;
      if (++eofFailures <= 5) onReconnect(eofFailures, 1000);
      await delay(eofFailures <= 5 ? 1000 : recoveryDelay, undefined, { signal });
    }
    transcript.finish(); return this.view;
  }
}
