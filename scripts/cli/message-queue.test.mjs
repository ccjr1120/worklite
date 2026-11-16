import assert from 'node:assert/strict';
import test from 'node:test';
import { MessageQueue } from './message-queue.mjs';

test('receipts follow server evidence, remain ordered, and never regress consumed messages', () => {
  const queue = new MessageQueue();
  const one = queue.enqueue('one'), two = queue.enqueue('two');
  assert.deepEqual(queue.pending.map((entry) => entry.text), ['one', 'two']);
  const accepted = { status: 'running', queuedMessages: [{ id: one.id, message: one.text }] };
  queue.reconcile(accepted);
  assert.deepEqual(queue.rows().map((entry) => entry.status), ['delivered', 'queued']);
  queue.reconcile({ status: 'running', queuedMessages: [] });
  assert.equal(queue.rows()[0].status, 'delivered');
  queue.reconcile({ messages: [{ id: one.id, role: 'user', content: one.text }] });
  queue.reconcile(accepted);
  assert.deepEqual(queue.rows().map((entry) => entry.status), ['consumed', 'queued']);
  assert.deepEqual(queue.pending.map((entry) => entry.id), [two.id]);
});

test('restoring receipts uses persisted user ids and pending queue entries; cancellation is not consumption', () => {
  const queue = new MessageQueue();
  queue.reconcile({ messages: [{ id: 'queued_old', role: 'user', content: 'old' }, { id: 'reply', role: 'assistant', content: 'reply' }],
    queuedMessages: [{ id: 'queued_waiting', message: 'waiting' }] });
  const unsent = queue.enqueue('not sent');
  queue.cancelPending(); queue.reconcile({ status: 'cancelled', queuedMessages: [] });
  assert.deepEqual(queue.rows().map((entry) => entry.status), ['consumed', 'cancelled', 'cancelled']);
  assert.equal(queue.entries.get(unsent.id).text, 'not sent');
  assert.deepEqual(queue.pending, []);
});
