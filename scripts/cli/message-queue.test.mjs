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
  assert.deepEqual(queue.rows().map((entry) => entry.status), ['queued']);
  assert.deepEqual(queue.pending.map((entry) => entry.id), [two.id]);
  assert.equal(queue.entries.get(one.id).status, 'consumed');
});

test('restoring receipts uses persisted user ids and pending queue entries; cancellation is not consumption', () => {
  const queue = new MessageQueue();
  queue.reconcile({ messages: [{ id: 'queued_old', role: 'user', content: 'old' }, { id: 'reply', role: 'assistant', content: 'reply' }],
    queuedMessages: [{ id: 'queued_waiting', message: 'waiting' }] });
  const unsent = queue.enqueue('not sent');
  queue.cancelPending(); queue.reconcile({ status: 'cancelled', queuedMessages: [] });
  assert.deepEqual(queue.rows().map((entry) => entry.status), ['cancelled', 'cancelled']);
  assert.equal(queue.entries.get(unsent.id).text, 'not sent');
  assert.deepEqual(queue.pending, []);
});


test('consumption removes only the matching entry before any reply and stale snapshots cannot restore it', () => {
  const queue = new MessageQueue();
  const first = queue.enqueue('first'), second = queue.enqueue('second'), unsent = queue.enqueue('unsent');
  const waiting = [{ id: first.id, message: first.text }, { id: second.id, message: second.text }];
  queue.reconcile({ queuedMessages: waiting });
  assert.deepEqual(queue.rows().map((entry) => entry.status), ['delivered', 'delivered', 'queued']);
  const consumed = [{ id: first.id, role: 'user', content: first.text }];
  queue.reconcile({ messages: consumed, queuedMessages: waiting });
  assert.deepEqual(queue.rows().map((entry) => entry.id), [second.id, unsent.id]);
  queue.reconcile({ queuedMessages: waiting });
  assert.deepEqual(queue.rows().map((entry) => entry.id), [second.id, unsent.id]);
  queue.reconcile({ messages: [...consumed, { id: second.id, role: 'user', content: second.text }] });
  assert.deepEqual(queue.rows().map((entry) => entry.id), [unsent.id]);
});
