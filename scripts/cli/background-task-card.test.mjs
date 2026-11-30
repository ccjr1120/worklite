import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { BackgroundTaskWatcher, backgroundTaskCard, backgroundTaskCardText } from './background-task-card.mjs';
import { ChatTerminal } from './terminal.mjs';

const call = (status, extra = {}) => ({ id: `call-${extra.runId ?? 'r1'}`, status: 'completed',
  agentInvocation: { runId: 'r1', executionId: 'task-1', agentName: 'Coder', task: '修复输入', status, ...extra } });
const view = (id, ...calls) => ({ id, status: 'completed', messages: [], toolCalls: calls });

test('card shows task, status, progress and error with sanitized single-line values', () => {
  const card = backgroundTaskCard({ id: 'r1', name: 'Coder', task: 'fix\n\x1b[31minput', status: 'failed', progress: 'step 2', error: 'boom' });
  assert.equal(card.icon, '✗'); assert.equal(card.title, 'Coder');
  assert.deepEqual(card.rows, [['Task', 'fix input'], ['Status', 'Failed'], ['Progress', 'step 2'], ['Error', 'boom']]);
  assert.equal(backgroundTaskCardText({ id: 'r1', name: 'Coder', status: 'running' }), '╭─ ◐ Background task · Coder\n│ Status   Running\n╰─');
  assert.equal(backgroundTaskCard({ id: 'r', name: 'A', status: 'running', progress: 'x'.repeat(500) }).rows[1][1].length, 240);
});

test('watcher seeds silently, then shows new tasks and status changes once', () => {
  const shown = [], watcher = new BackgroundTaskWatcher((task) => shown.push(`${task.id}:${task.status}`));
  watcher.update(view('chat-1', call('running', { runId: 'old' })));
  assert.deepEqual(shown, []);
  watcher.update(view('chat-1', call('running', { runId: 'old' }), call('running', { runId: 'new' })));
  watcher.update(view('chat-1', call('running', { runId: 'old' }), call('running', { runId: 'new' })));
  watcher.update(view('chat-1', call('completed', { runId: 'old' }), call('running', { runId: 'new' })));
  assert.deepEqual(shown, ['new:running', 'old:completed']);
  watcher.update(view('chat-2', call('completed', { runId: 'other' })));
  assert.deepEqual(shown, ['new:running', 'old:completed']);
  watcher.update(null); watcher.update(view('chat-2', call('running', { runId: 'late' })));
  assert.equal(shown.length, 2);
});

test('watcher never mutates the observed view', () => {
  const current = view('chat-1', call('running'));
  const before = JSON.stringify(current);
  const watcher = new BackgroundTaskWatcher(() => {});
  watcher.update(view('chat-1')); watcher.update(current);
  assert.equal(JSON.stringify(current), before);
});

test('ChatTerminal renders a card distinct from normal messages without disturbing the draft', (t) => {
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = true; input.isRaw = false; input.setRawMode = () => {}; output.isTTY = true; output.columns = 60;
  let rendered = ''; output.on('data', (chunk) => { rendered += chunk; });
  const terminal = new ChatTerminal({ input, output, env: { TERM: 'xterm', NO_COLOR: '1' } });
  terminal.start(); t.after(() => terminal.close());
  input.emit('keypress', 'draft', { sequence: 'draft', name: '' });
  terminal.showBackgroundTask({ id: 'r1', name: 'Coder', task: '修复输入', status: 'completed', progress: 'done' });
  assert.match(rendered, /╭─ ✓ Background task · Coder\n│ Task {5}修复输入\n│ Status {3}Completed\n│ Progress done\n╰─/);
  assert.equal(terminal.rl.line, 'draft');
});

test('terminals without the capability are unaffected', () => {
  const shown = [], terminal = { print: (text) => shown.push(text) };
  const watcher = new BackgroundTaskWatcher((task) => terminal.showBackgroundTask?.(task));
  watcher.update(view('chat-1')); watcher.update(view('chat-1', call('running')));
  assert.deepEqual(shown, []);
});
