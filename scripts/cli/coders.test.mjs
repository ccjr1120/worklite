import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { formatCoders, pollCoderDetail, pollCoders, visibleCoders } from './coders.mjs';

const coder = (id, status = 'running', conversationId = 'chat-a') => ({ id, kind: 'execution', name: 'Coder', conversationId, conversationTitle: '标题', status, updatedAt: `2026-11-17T00:00:${String(id).padStart(2, '0')}Z` });
test('workspace presentation keeps all active coders across chats and the newest eight settled records', () => {
  const items = [coder('active-a'), coder('active-b', 'waiting_for_input', 'chat-b'), ...Array.from({ length: 12 }, (_, i) => coder(i, 'completed'))];
  assert.deepEqual(visibleCoders(items).map((item) => item.id), ['active-a', 'active-b', 11, 10, 9, 8, 7, 6, 5, 4]);
  assert.match(formatCoders([coder('id')]), /1\. id {2}Coder · 处理中\n {3}标题 \(chat-a\)/);
});

test('selected detail poll serializes, aborts switches and ignores stale responses and failures', async () => {
  const reads = [], updates = [], errors = [];
  const poll = pollCoderDetail({ request: (path, { signal }) => new Promise((resolve, reject) => reads.push({ path, signal, resolve, reject })) },
    (...args) => updates.push(args), { interval: 60000, onError: (...args) => errors.push(args) });
  try {
    const one = { ...coder('one'), agentId: 'agent/a' };
    poll.select(one); poll.select({ ...one }); const pending = poll.refresh();
    assert.equal(reads.length, 1); assert.equal(reads[0].path, '/agents/agent%2Fa/history/one');
    poll.select({ ...coder('two'), kind: 'project_task' });
    assert.equal(reads[0].signal.aborted, true); assert.equal(reads[1].path, '/chat/project-tasks/two?activities=full');
    reads[0].resolve({ run: { output: 'old' } }); await pending; assert.deepEqual(updates, []);
    const current = poll.refresh(); assert.equal(reads.length, 2);
    reads[1].resolve({ result: 'new' }); await current;
    assert.deepEqual(updates, [['two', { result: 'new' }, 'project_task']]);
    const failed = poll.refresh(); reads[2].reject(new Error('offline')); await failed;
    assert.equal(errors[0][0], 'two');
    const late = poll.refresh(); poll.select(undefined); reads[3].resolve({ result: 'late' }); await late;
    assert.equal(updates.length, 1); assert.equal(reads[3].signal.aborted, true);
    poll.select(one); const stopped = poll.refresh(); poll.stop(); reads[4].resolve({ run: {} }); await stopped;
    assert.equal(updates.length, 1); assert.equal(reads[4].signal.aborted, true);
  } finally { poll.stop(); }
});

test('global poll starts without a conversation, serializes reads and ignores late responses after stop', async () => {
  const reads = [], updates = []; let release;
  const poll = pollCoders({ request: (path) => { reads.push(path); return new Promise((resolve) => { release = resolve; }); } }, (items) => updates.push(items), { interval: 5 });
  try {
    await delay(20); assert.deepEqual(reads, ['/chat/coders']);
    const pending = poll.refresh(); release({ items: [coder('one')] }); await pending;
    assert.deepEqual(updates, [[coder('one')]]);
    await delay(15); assert.equal(reads.length, 2);
    poll.stop(); release({ items: [coder('late')] }); await delay(10);
    assert.equal(updates.length, 1);
  } finally { poll.stop(); }
});


test('fresh refresh serializes after an older in-flight ownership snapshot', async () => {
  const updates = [], releases = [];
  const poll = pollCoders({ request: () => new Promise((resolve) => releases.push(resolve)) }, (items) => updates.push(items), { interval: 60000 });
  try {
    const fresh = poll.refresh({ fresh: true });
    releases[0]({ items: [coder('one', 'running', 'old')] });
    await delay(0); assert.equal(releases.length, 2);
    releases[1]({ items: [coder('one', 'running', 'target')] }); await fresh;
    assert.equal(updates.at(-1)[0].conversationId, 'target');
  } finally { poll.stop(); }
});
