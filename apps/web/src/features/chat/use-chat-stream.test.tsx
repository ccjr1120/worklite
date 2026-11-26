import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentExecutionEvent, AgentExecutionView } from '@worklite/contracts';
import { applyChatStreamEvent, mergeChatSnapshot, useChatStream } from './use-chat-stream';

class Events {
  static instances: Events[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  ping: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) { Events.instances.push(this); }
  close() { this.closed = true; }
  addEventListener(_name: string, handler: () => void) { this.ping = handler; }
  message(sequence: number, executionId = 'chat') { this.onmessage?.({ data: JSON.stringify({ executionId, sequence, createdAt: '2026-11-15T00:00:00Z', data: { kind: 'message_delta', messageId: 'reply', delta: '好' } }) }); }
}
const last = () => Events.instances.at(-1)!;
beforeEach(() => { vi.useFakeTimers(); Events.instances = []; vi.stubGlobal('EventSource', Events); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('Chat stream reconnection', () => {
  it('reconnects with the last applied cursor, ignores duplicate frames and continues unfinished output', () => {
    const received: number[] = [];
    const { result } = renderHook(() => useChatStream('chat', true, (event) => received.push(event.sequence)));
    act(() => { last().onopen?.(); last().message(4); last().message(4); last().message(6, 'other'); });
    expect(received).toEqual([4]);
    const old = last();
    act(() => old.onerror?.());
    expect(old.closed).toBe(true);
    expect(result.current.state).toBe('reconnecting');
    act(() => vi.advanceTimersByTime(1_000));
    expect(last().url).toContain('afterSequence=4');
    act(() => { old.message(5); last().message(4); last().message(5); });
    expect(received).toEqual([4, 5]);
    expect(result.current.state).toBe('connected');
  });
  it('backs off to a bounded limit even if connections repeatedly open and immediately fail', () => {
    const { result } = renderHook(() => useChatStream('chat', true, vi.fn()));
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
      const count = Events.instances.length;
      act(() => { last().onopen?.(); last().onerror?.(); });
      act(() => vi.advanceTimersByTime(delay - 1));
      expect(Events.instances).toHaveLength(count);
      act(() => vi.advanceTimersByTime(1));
    }
    act(() => { last().onopen?.(); last().onerror?.(); });
    expect(result.current.state).toBe('failed');
    expect(result.current.attempt).toBe(5);
    act(() => vi.advanceTimersByTime(60_000));
    expect(Events.instances).toHaveLength(6);
    act(() => result.current.retry());
    expect(Events.instances).toHaveLength(7);
    expect(result.current.state).toBe('connected');
  });
  it('cancels scheduled retries and allows a manual reconnect without losing the cursor', () => {
    const { result, unmount } = renderHook(() => useChatStream('chat', true, vi.fn()));
    act(() => { last().message(8); last().onerror?.(); });
    act(() => result.current.cancel());
    act(() => vi.advanceTimersByTime(60_000));
    expect(Events.instances).toHaveLength(1);
    expect(result.current.state).toBe('cancelled');
    act(() => result.current.retry());
    expect(last().url).toContain('afterSequence=8');
    unmount();
    expect(last().closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('times out a stalled handshake and keeps healthy idle streams alive with server heartbeats', () => {
    renderHook(() => useChatStream('chat', true, vi.fn()));
    act(() => vi.advanceTimersByTime(15_000));
    expect(last().closed).toBe(true);
    act(() => vi.advanceTimersByTime(1_000));
    act(() => last().onopen?.());
    for (let i = 0; i < 4; i++) { act(() => vi.advanceTimersByTime(30_000)); act(() => last().ping?.()); }
    expect(Events.instances).toHaveLength(2);
    expect(last().closed).toBe(false);
    act(() => vi.advanceTimersByTime(45_000));
    expect(last().closed).toBe(true);
  });
  it('resets the cursor on conversation switch and stops on execution cancellation/completion', () => {
    const handler = vi.fn();
    const { rerender } = renderHook(({ id, enabled }) => useChatStream(id, enabled, handler), { initialProps: { id: 'chat', enabled: true } });
    act(() => last().message(7));
    const old = last();
    rerender({ id: 'next', enabled: true });
    expect(old.closed).toBe(true);
    expect(last().url).toContain('/next/events?afterSequence=0');
    act(() => old.message(8));
    expect(handler).toHaveBeenCalledTimes(1);
    rerender({ id: 'next', enabled: false });
    expect(last().closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does not advance the cursor for a malformed or unapplied event', () => {
    const handler = vi.fn().mockImplementationOnce(() => { throw new Error('apply failed'); });
    renderHook(() => useChatStream('chat', true, handler));
    act(() => last().message(9));
    act(() => vi.advanceTimersByTime(1_000));
    expect(last().url).toContain('afterSequence=0');
    act(() => last().onmessage?.({ data: '{broken' }));
    act(() => vi.advanceTimersByTime(2_000));
    expect(last().url).toContain('afterSequence=0');
  });
});

function view(messages: AgentExecutionView['messages'] = []): AgentExecutionView {
  return { id: 'chat', updatedAt: '2026-11-15T00:00:00Z', messages } as AgentExecutionView;
}
const delta = (text: string): AgentExecutionEvent => ({ executionId: 'chat', sequence: 2, createdAt: '2026-11-15T00:00:00Z', data: { kind: 'message_delta', messageId: 'reply', delta: text } });
describe('Chat replay state', () => {
  it('drops removed persisted messages while retaining only unfinished stream text', () => {
    const messages = ['removed', 'inflight'].map((id) => ({ id, role: 'assistant' as const, content: id, createdAt: '2026-11-15T00:00:00Z' }));
    const next = mergeChatSnapshot(view(messages), view(), new Set(['removed']));
    expect(next!.messages.map((message) => message.id)).toEqual(['inflight']);
  });
  it('never appends replayed deltas to REST or snapshot messages already persisted in full', () => {
    const message = { id: 'reply', role: 'assistant' as const, content: '你好', createdAt: '2026-11-15T00:00:00Z' };
    const ids = new Set(['reply']);
    const rest = view([message]);
    expect(applyChatStreamEvent(rest, delta('你好'), ids)).toBe(rest);
    const fresh = new Set<string>();
    const snapshot: AgentExecutionEvent = { ...delta(''), data: { kind: 'snapshot', execution: rest } };
    const current = applyChatStreamEvent(view(), snapshot, fresh)!;
    expect(applyChatStreamEvent(current, delta('你好'), fresh)!.messages).toEqual([message]);
  });
  it('keeps the current task progress block when an older snapshot or event arrives', () => {
    const progress = (seq: number, text: string): AgentExecutionEvent => ({
      executionId: 'chat', sequence: seq, createdAt: '2026-11-15T00:00:00Z',
      data: { kind: 'agent_message', format: 'progress', backgroundTaskId: 'aex_worker', messageId: 'block',
        agentName: 'Worker', executionId: 'aex_worker', seq, late: false, content: text,
        payload: { items: [{ id: 'check', kind: 'task', status: 'running', title: 'Check', progress: text }] } },
    });
    const ids = new Set<string>();
    const old = applyChatStreamEvent(view(), progress(1, 'Checking'), ids)!;
    const live = applyChatStreamEvent(old, progress(2, 'Checked'), ids)!;
    expect(applyChatStreamEvent(live, progress(1, 'Checking'), ids)).toBe(live);
    const snapshot: AgentExecutionEvent = { ...progress(1, 'Checking'), data: { kind: 'snapshot', execution: old } };
    const result = applyChatStreamEvent(live, snapshot, ids)!;
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({ id: 'block', agentMessage: { backgroundTaskId: 'aex_worker' }, progressReport: { items: [{ progress: 'Checked' }] } });
  });
  it('preserves in-flight text across snapshots and replaces it with the final persisted message by ID', () => {
    const ids = new Set<string>();
    let current = applyChatStreamEvent(view(), delta('你'), ids)!;
    current = mergeChatSnapshot(current, view())!;
    current = applyChatStreamEvent(current, delta('好'), ids)!;
    expect(current.messages[0].content).toBe('你好');
    const snapshot = { ...view([{ ...current.messages[0], content: '你好！' }]), updatedAt: '2026-11-15T00:00:01Z' };
    current = applyChatStreamEvent(current, { ...delta(''), data: { kind: 'snapshot', execution: snapshot } }, ids)!;
    current = applyChatStreamEvent(current, delta('好'), ids)!;
    expect(current.messages).toHaveLength(1);
    expect(current.messages[0].content).toBe('你好！');
  });
});


describe('Chat background task status events', () => {
  it('updates the persisted task state without appending a chat message', () => {
    const current: AgentExecutionView = { id: 'chat', agentId: 'agt_system_helper_chat', status: 'running', phase: 'model', executionAuthorization: null,
      errorCode: null, error: null, messages: [], toolCalls: [], plan: [], pendingQuestion: null, contextDropped: 0, createdAt: '2026-11-17T00:00:00Z', updatedAt: '2026-11-17T00:00:00Z' };
    const task = { kind: 'chat' as const, id: 'cbt_task', executionId: 'chat', userMessageId: 'user', status: 'waiting_for_input' as const, phase: 'skill' as const,
      errorCode: null, error: null, createdAt: current.createdAt, updatedAt: current.updatedAt, startedAt: current.createdAt, finishedAt: null };
    const event: AgentExecutionEvent = { sequence: 1, executionId: 'chat', createdAt: current.createdAt, data: { kind: 'background_task', task } };
    expect(applyChatStreamEvent(current, event, new Set())).toEqual({ ...current, backgroundTask: task });
    expect(applyChatStreamEvent(current, { ...event, data: { kind: 'background_task', task: { ...task, executionId: 'other' } } }, new Set())).toBe(current);
    expect(applyChatStreamEvent(current, { ...event, data: { kind: 'background_task',
      task: { ...task, kind: 'agent', id: 'aex_agent', executionId: 'aex_agent', conversationId: 'chat', agentId: 'agent' } } }, new Set())).toBe(current);
  });
});
