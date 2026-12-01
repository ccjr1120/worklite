import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentExecutionEvent, AgentExecutionView } from '@worklite/contracts';
import { AgentsController } from './agents.controller';

const event = (sequence: number): AgentExecutionEvent => ({ executionId: 'chat', sequence, createdAt: '2026-11-15T00:00:00Z', data: { kind: 'message_delta', messageId: 'reply', delta: String(sequence) } });
function harness(status = 'running', conversationStatus = status) {
  const request = Object.assign(new EventEmitter(), { query: {} as Record<string, string> });
  const response = Object.assign(new EventEmitter(), { status: vi.fn(), setHeader: vi.fn(), flushHeaders: vi.fn(), write: vi.fn((_frame: string) => true), end: vi.fn(), destroy: vi.fn() });
  const execution = { id: 'chat', status, conversationStatus, toolCalls: [], messages: [] } as unknown as AgentExecutionView;
  const unsubscribe = vi.fn();
  let listener: (event: AgentExecutionEvent) => void = () => undefined;
  const executions = {
    get: vi.fn(async () => execution),
    subscribe: vi.fn((fn) => { listener = fn; return unsubscribe; }),
    events: vi.fn(async (_req, _workspace, _agent, _id, _cursor, _limit): Promise<AgentExecutionEvent[]> => []),
  };
  const controller = new AgentsController({} as never, executions as never, {} as never);
  const open = (header?: string) => controller.executionEvents(request as never, 'agent', 'chat', header, response as never);
  return { request, response, execution, executions, unsubscribe, open, publish: (value: AgentExecutionEvent) => listener(value) };
}
afterEach(() => vi.useRealTimers());

describe('execution SSE resume', () => {
  it('releases the subscription and heartbeat when replay fails, allowing a clean retry', async () => {
    vi.useFakeTimers();
    const h = harness();
    const error = new Error('temporary read failure');
    h.executions.events.mockRejectedValue(error);
    await h.open();
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
    expect(h.response.destroy).toHaveBeenCalledWith(error);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.response.listenerCount('close')).toBe(0);
    expect(h.response.listenerCount('error')).toBe(0);
  });
  it('resumes from the explicit cursor and deduplicates replay versus buffered live delivery', async () => {
    const h = harness();
    h.request.query.afterSequence = '4';
    h.executions.events.mockImplementation(async (_r, _w, _a, _id, cursor) => {
      expect(cursor).toBe(4);
      h.publish(event(5)); h.publish(event(6));
      return [event(5)];
    });
    await h.open('3');
    expect(h.response.write.mock.calls.map(([text]) => text.match(/^id: (\d+)/)?.[1])).toEqual(['5', '6']);
    h.publish(event(6)); h.publish(event(7));
    expect(h.response.write).toHaveBeenCalledTimes(3);
    h.response.emit('close');
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
    h.publish(event(8));
    expect(h.response.write).toHaveBeenCalledTimes(3);
  });
  it('keeps a completed foreground turn open while background work is still running', async () => {
    vi.useFakeTimers();
    const h = harness('completed', 'running');
    await h.open();
    expect(h.response.end).not.toHaveBeenCalled();
    vi.advanceTimersByTime(15_000);
    expect(h.response.write).toHaveBeenLastCalledWith('event: ping\ndata: {}\n\n');
    h.response.emit('close');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('follows a settled conversation for later background delivery and closes on disconnect', async () => {
    vi.useFakeTimers();
    const h = harness('completed'); h.request.query.follow = '1';
    await h.open(); expect(h.response.end).not.toHaveBeenCalled();
    h.publish(event(1)); expect(h.response.write).toHaveBeenCalledWith(expect.stringContaining('id: 1'));
    h.response.emit('close'); expect(h.unsubscribe).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });
  it('replays only the latest snapshot and its trailing deltas for a fresh observer', async () => {
    const h = harness();
    const snapshot: AgentExecutionEvent = { ...event(9), data: { kind: 'snapshot', execution: h.execution } };
    h.executions.events.mockResolvedValue([snapshot, event(10)]);
    await h.open();
    expect(h.response.write.mock.calls.map(([text]) => text.match(/^id: (\d+)/)?.[1])).toEqual(['9', '10']);
    h.response.emit('close');
  });
  it('ignores malformed cursors and closes a fully settled execution', async () => {
    vi.useFakeTimers();
    const h = harness('completed');
    h.request.query.afterSequence = '-99';
    await h.open('NaN');
    expect(h.executions.events).toHaveBeenCalledWith(h.request, 'personal', 'agent', 'chat', 0, 64);
    expect(h.response.end).toHaveBeenCalledTimes(1);
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for drain during paginated replay and keeps live frames ordered and deduplicated', async () => {
    const h = harness();
    h.request.query.afterSequence = '4';
    h.executions.events.mockResolvedValueOnce(Array.from({ length: 64 }, (_, index) => event(index + 5)))
      .mockResolvedValueOnce([event(69)]);
    h.response.write.mockReturnValueOnce(false);
    const opening = h.open();
    await vi.waitFor(() => expect(h.response.listenerCount('drain')).toBe(2));
    h.publish(event(5)); h.publish(event(69)); h.publish(event(70));
    expect(h.response.write).toHaveBeenCalledTimes(1);
    expect(h.executions.events).toHaveBeenCalledTimes(1);
    h.response.emit('drain');
    await opening;
    expect(h.executions.events).toHaveBeenLastCalledWith(h.request, 'personal', 'agent', 'chat', 68, 64);
    expect(h.response.write.mock.calls.map(([frame]) => Number(frame.match(/^id: (\d+)/)?.[1])))
      .toEqual(Array.from({ length: 66 }, (_, index) => index + 5));
    h.response.emit('close');
  });

  it('closes an overflowing slow subscription and releases a replay waiting on drain', async () => {
    const h = harness();
    h.request.query.afterSequence = '4';
    h.executions.events.mockResolvedValue([event(5), event(6)]);
    h.response.write.mockReturnValueOnce(false);
    const opening = h.open();
    await vi.waitFor(() => expect(h.response.listenerCount('drain')).toBe(2));
    for (let sequence = 7; sequence < 136; sequence++) h.publish(event(sequence));
    await opening;
    expect(h.response.write).toHaveBeenCalledTimes(1);
    expect(h.response.destroy).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('too slow') }));
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
    expect(h.response.listenerCount('drain')).toBe(0);
  });
});
