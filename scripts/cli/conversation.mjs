import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError } from './options.mjs';
import { conversationPath, executionPath, executionEvents } from './client.mjs';

export function isBusy(view) {
  if (view?.pendingQuestion || view?.status === 'waiting_for_input') return false;
  return view?.status === 'running';
}

/** Track persisted messages separately from live deltas, including replay and updated canonical messages. */
export class Transcript {
  constructor({ onText = () => {}, onBoundary = () => {}, onUser = () => {} } = {}) {
    this.messages = new Map(); this.rendered = new Map(); this.hidden = new Set(); this.persisted = new Set(); this.onText = onText; this.onBoundary = onBoundary; this.onUser = onUser; this.lastId = null;
  }
  append(id, text, message, streaming = false) {
    if (!text) return;
    if (this.lastId !== id) { if (this.lastId) this.onBoundary(); this.lastId = id; }
    // Rich renderers use the canonical message to replace revised text in place.
    this.onText(text, message, streaming);
  }
  render(message, final = false, streaming = false) {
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
  snapshot(view, { showUsers = false, silent = false } = {}) {
    this.executionId = view.id;
    for (const message of view.messages || []) {
      const old = this.messages.get(message.id);
      if (message.role === 'user') {
        if (!old && showUsers && !silent) { this.finish(); this.onUser(message.content); }
        this.messages.set(message.id, message); this.persisted.add(message.id); continue;
      }
      this.complete(message, silent);
    }
  }
  complete(message, silent = false) {
    const old = this.messages.get(message.id);
    const content = message.content || '';
    // Ignore an older snapshot that would truncate a live message.
    if (old && old.content.startsWith(content) && old.content !== content) return;
    this.messages.set(message.id, message); this.persisted.add(message.id);
    if (silent || message.kind === 'summary_divider') { this.rendered.set(message.id, content); return; }
    this.render(message, true);
  }
  apply(event) {
    const data = event.data;
    this.executionId = event.executionId;
    if (data.kind === 'snapshot') this.snapshot(data.execution);
    if (data.kind === 'message_delta' && !this.persisted.has(data.messageId)) {
      const old = this.messages.get(data.messageId);
      this.messages.set(data.messageId, { id: data.messageId, role: 'assistant', content: (old?.content || '') + data.delta });
      this.render(this.messages.get(data.messageId), false, true);
    }
    if (data.kind === 'agent_message') {
      const old = this.messages.get(data.messageId);
      if (old?.agentMessage?.seq >= data.seq) return;
      this.complete({ id: data.messageId, role: 'assistant', content: data.content, agentMessage: data });
    }
  }
  finish() { if (this.lastId) this.onBoundary(); this.lastId = null; }
  assistantMessages() { return [...this.messages.values()].filter((message) => message.role === 'assistant' && message.kind !== 'summary_divider' && !this.hidden.has(message.id)); }
}

export class Conversation {
  constructor(client, store, { onWarning = () => {} } = {}) { this.client = client; this.store = store; this.onWarning = onWarning; this.id = null; this.view = null; this.failedSubmission = null; this.sequence = 0; }
  remember() { try { this.store.save(this.id); } catch { this.onWarning('会话已连接，但无法保存本地恢复记录。可用 /status 查看会话 ID。'); } }
  async load(id, signal) {
    const result = await this.client.request(conversationPath(id), { signal });
    if (!result.execution) throw new CliError('该记录不是 Chat 会话，请选择其他会话。');
    if (result.conversation?.state && result.conversation.state !== 'active') throw new CliError('该会话已结束。请用 --new 或 /new 新建会话。');
    this.sequence = 0; this.id = id; this.view = result.execution; this.remember(); return this.view;
  }
  fresh() { this.sequence = 0; this.id = null; this.view = null; this.failedSubmission = null; this.remember(); }
  async refresh(signal) {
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
    if (result.reference?.kind !== 'conversation' || !result.reference.executionId) throw new CliError('服务未返回有效会话。');
    this.sequence = result.reference.afterSequence || 0; this.failedSubmission = null; this.id = result.reference.executionId; this.view = null; this.remember();
    return result.reference;
  }
  async queue(entry, signal) {
    if (!this.id) throw new CliError('等待首条消息返回会话后再投递。');
    // Native Chat steering is persisted and consumed FIFO at a safe model boundary.
    // /messages also accepts completed turns, covering settlement during transport.
    return this.client.request(`${executionPath(this.id)}/messages`, { method: 'POST', signal,
      body: JSON.stringify({ message: entry.text, mode: 'steering', messageId: entry.id.slice('queued_'.length) }) });
  }
  async cancel(signal) {
    if (!this.id) return;
    this.view = await this.client.request(`${executionPath(this.id)}/cancel`, { method: 'POST', signal, timeout: 5000 });
  }
  // Activity records may change without a Chat stream event. This read-only poll
  // updates only the sidebar; it never replaces stream state or transcript text.
  pollActivity(onActivity, { signal, interval = 2000 } = {}) {
    let pending = false, stopped = false;
    const timer = setInterval(async () => {
      if (pending || stopped || signal?.aborted || !this.id) return;
      const id = this.id, view = this.view;
      const active = view?.toolCalls?.some((call) => ['running', 'waiting_for_input', 'waiting_for_recovery', 'paused'].includes(call.agentInvocation?.status || call.projectTask?.status));
      if (!active) return;
      pending = true;
      try {
        const result = await this.client.request(conversationPath(id), { signal });
        if (!stopped && !signal?.aborted && this.id === id && this.view === view && result.execution) onActivity(result.execution);
      } catch { /* Stream reconnection owns connection errors; keep the last sidebar state. */ }
      finally { pending = false; }
    }, interval);
    timer.unref?.();
    return () => { stopped = true; clearInterval(timer); };
  }
  async observe(transcript, { signal, afterSequence = this.sequence, onState = () => {}, onActivity = () => {}, onReconnect = () => {}, retryDelays, idleTimeout, observeWhileWaiting = false } = {}) {
    let cursor = afterSequence, eofFailures = 0;
    // Interactive observers keep background Agents visible while the user answers a question.
    // Batch callers still return the pending question immediately.
    const observing = () => isBusy(this.view) || observeWhileWaiting;
    const reconcile = async () => {
      await this.refresh(signal);
      if (!this.view) throw new CliError('会话已不存在。');
      transcript.snapshot(this.view); if (!isBusy(this.view)) transcript.finish(); onState(this.view);
    };
    await reconcile();
    while (observing()) {
      for await (const event of executionEvents(this.client, this.id, { afterSequence: cursor, signal, onReconnect, retryDelays, idleTimeout, follow: observeWhileWaiting })) {
        transcript.apply(event);
        if (event.sequence > 0) this.sequence = cursor = event.sequence;
        if (event.data.kind === 'native_activity') onActivity(event.data);
        if (event.data.kind === 'snapshot') { this.view = event.data.execution; onState(this.view); }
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
          await reconcile();
          if (!observing()) { transcript.finish(); return this.view; }
        }
      }
      await reconcile();
      if (!observing()) break;
      if (++eofFailures > 5) throw new CliError('事件流反复中断。可用 /retry 重连，不会重新提交任务。');
      onReconnect(eofFailures, 1000);
      await delay(1000, undefined, { signal });
    }
    transcript.finish(); return this.view;
  }
}
