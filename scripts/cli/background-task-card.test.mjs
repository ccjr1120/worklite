import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { BackgroundTaskWatcher, backgroundTaskCard, backgroundTaskCardText, resolveBackgroundReply } from './background-task-card.mjs';
import { ChatTerminal } from './terminal.mjs';

const call = (status, extra = {}) => ({ id: `call-${extra.runId ?? 'r1'}`, status: 'completed',
  agentInvocation: { runId: 'r1', executionId: extra.runId ?? 'task-1', agentName: 'Coder', task: '修复输入', status, ...extra } });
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

test('a dispatch first shown by its toolu_ runId and later bound to an execution yields one card', () => {
  const shown = [], watcher = new BackgroundTaskWatcher((task) => shown.push(`${task.id}:${task.status}`));
  watcher.update(view('chat-1'));
  const unbound = { id: 'toolu_x', status: 'running', agentInvocation: { runId: 'toolu_x', agentName: 'Coder', task: 't', status: 'running' } };
  watcher.update(view('chat-1', unbound));
  assert.deepEqual(shown, []);
  watcher.update(view('chat-1', { ...unbound, agentInvocation: { ...unbound.agentInvocation, runId: 'air_y', executionId: 'exec-1' } }));
  assert.deepEqual(shown, ['exec-1:running']);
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

const waiting = (extra = {}) => call('waiting_for_input', { executionId: 'task-1', ...extra });
const coder = (question, status = 'waiting_for_input') => ({ id: 'task-1', status, ...(question ? { pendingQuestion: question } : {}) });
const ask = (question, options = []) => ({ question, options });
const watching = () => {
  const shown = [], wanted = [];
  const watcher = new BackgroundTaskWatcher((task) => shown.push(`${task.id}:${task.status}:${task.question?.question ?? ''}`), { wantQuestions: () => wanted.push(true) });
  return { watcher, shown, wanted };
};

test('card shows the pending question and numbered options, flattened to one line', () => {
  const card = backgroundTaskCard({ id: 'r1', name: 'Coder', status: 'waiting_for_input', question: ask('Which\nbranch?', ['main', 'dev']) });
  assert.equal(card.icon, '?');
  assert.deepEqual(card.rows, [['Status', 'Waiting for input'], ['Question', 'Which branch?'], ['Options', '1. main  2. dev']]);
  assert.equal(backgroundTaskCard({ id: 'r', name: 'A', status: 'waiting_for_input', question: ask('q'.repeat(3000)) }).rows[1][1].length, 2000);
});

test('a waiting task holds its card until the question is read, then shows one card with it', () => {
  const { watcher, shown, wanted } = watching();
  watcher.update(view('chat-1', call('running')));
  watcher.update(view('chat-1', waiting()));
  assert.deepEqual(shown, []); assert.equal(wanted.length, 1);
  watcher.update(view('chat-1', waiting())); // Replayed state while holding does not ask again or emit.
  assert.deepEqual(shown, []); assert.equal(wanted.length, 1);
  watcher.setCoders([coder(ask('Continue?'))]);
  assert.deepEqual(shown, ['task-1:waiting_for_input:Continue?']);
});

test('the question may arrive before the status change and still yields a single card', () => {
  const { watcher, shown, wanted } = watching();
  watcher.update(view('chat-1', call('running')));
  watcher.setCoders([coder(ask('Continue?'))]);
  assert.deepEqual(shown, []);
  watcher.update(view('chat-1', waiting()));
  assert.deepEqual(shown, ['task-1:waiting_for_input:Continue?']); assert.equal(wanted.length, 0);
});

test('settle releases a held status card when no question exists', () => {
  const { watcher, shown } = watching();
  watcher.update(view('chat-1', call('running'))); watcher.update(view('chat-1', waiting()));
  watcher.setCoders([coder()]); assert.deepEqual(shown, []);
  watcher.settle(); assert.deepEqual(shown, ['task-1:waiting_for_input:']);
  watcher.settle(); assert.equal(shown.length, 1);
});

test('the same question is shown once and a changed question or options show again', () => {
  const { watcher, shown } = watching();
  watcher.update(view('chat-1', call('running'))); watcher.update(view('chat-1', waiting()));
  for (const question of [ask('Continue?', ['Yes', 'No']), ask('Continue?', ['Yes', 'No']), ask('  Continue?\n', ['Yes', 'No'])]) watcher.setCoders([coder(question)]);
  watcher.update(view('chat-1', waiting()));
  assert.deepEqual(shown, ['task-1:waiting_for_input:Continue?']);
  watcher.setCoders([coder(ask('Which file?'))]);
  watcher.setCoders([coder(ask('Which file?', ['a']))]);
  assert.deepEqual(shown, ['task-1:waiting_for_input:Continue?', 'task-1:waiting_for_input:Which file?', 'task-1:waiting_for_input:Which file?']);
});

test('answering updates the task through the normal status rule', () => {
  const { watcher, shown } = watching();
  watcher.update(view('chat-1', call('running'))); watcher.update(view('chat-1', waiting()));
  watcher.setCoders([coder(ask('Continue?'))]);
  watcher.setCoders([coder(undefined, 'running')]);
  assert.equal(shown.length, 1);
  watcher.update(view('chat-1', call('running', { executionId: 'task-1' })));
  watcher.update(view('chat-1', call('completed', { executionId: 'task-1' })));
  assert.deepEqual(shown, ['task-1:waiting_for_input:Continue?', 'task-1:running:', 'task-1:completed:']);
});

test('a question already pending when a session is opened is shown once without replaying statuses', () => {
  const { watcher, shown } = watching();
  watcher.update(view('chat-1', waiting(), call('completed', { runId: 'done' })));
  assert.deepEqual(shown, []);
  watcher.setCoders([coder(ask('Continue?'))]); watcher.setCoders([coder(ask('Continue?'))]);
  assert.deepEqual(shown, ['task-1:waiting_for_input:Continue?']);
});

test('questions of other executions never attach to a task and progress never emits', () => {
  const { watcher, shown } = watching();
  watcher.update(view('chat-1', call('running'))); watcher.setCoders([{ id: 'other', status: 'waiting_for_input', pendingQuestion: ask('Not mine') }]);
  watcher.update(view('chat-1', call('running', { executionId: 'task-1' })));
  assert.deepEqual(shown, []);
});

test('both terminals render the question fields', () => {
  const text = backgroundTaskCardText({ id: 'r1', name: 'Coder', status: 'waiting_for_input', question: ask('Continue?', ['Yes', 'No']) });
  assert.equal(text, '╭─ ? Background task · Coder\n│ Status   Waiting for input\n│ Question Continue?\n│ Options  1. Yes  2. No\n╰─');
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = true; input.setRawMode = () => {}; output.isTTY = true; output.columns = 60;
  let rendered = ''; output.on('data', (chunk) => { rendered += chunk; });
  const terminal = new ChatTerminal({ input, output, env: { TERM: 'xterm', NO_COLOR: '1' } });
  terminal.start();
  terminal.showBackgroundTask({ id: 'r1', name: 'Coder', status: 'waiting_for_input', question: ask('Continue?', ['Yes', 'No']) });
  terminal.close();
  assert.ok(rendered.includes(text));
});

const asked = (id, text = 'Continue?', options = [], extra = {}) => ({ id, question: text, options, ...extra });
const pendingFixture = (...questions) => {
  const { watcher, shown } = watching();
  const calls = questions.map((_, index) => call('running', { runId: `r${index + 1}`, executionId: `task-${index + 1}` }));
  watcher.update(view('chat-1', ...calls));
  watcher.update(view('chat-1', ...questions.map((_, index) => call('waiting_for_input', { runId: `r${index + 1}`, executionId: `task-${index + 1}` }))));
  watcher.setCoders(questions.map((question, index) => ({ id: `task-${index + 1}`, status: 'waiting_for_input', pendingQuestion: question })));
  return { watcher, shown };
};

test('questions get stable labels shown on the card with a reply hint', () => {
  assert.equal(backgroundTaskCard({ id: 'r', name: 'A', status: 'waiting_for_input', label: 3, question: asked('q', 'x', ['a', 'b']) }).rows.at(-1)[1], '/reply #3 <1-2 | text>');
  assert.equal(backgroundTaskCard({ id: 'r', name: 'A', status: 'waiting_for_input', label: 4, question: asked('q') }).rows.at(-1)[1], '/reply #4 <text>');
  assert.match(backgroundTaskCard({ id: 'r', name: 'A', status: 'waiting_for_input', label: 5, question: asked('q', 'x', [], { recovery: true }) }).rows.at(-1)[1], /Web/);
  const { watcher, shown } = pendingFixture(asked('qa'), asked('qb', 'Other?'));
  assert.equal(shown.length, 2);
  assert.deepEqual(watcher.pendingQuestions().map(({ label, taskId }) => [label, taskId]), [[1, 'task-1'], [2, 'task-2']]);
  watcher.markAnswered('qa');
  assert.deepEqual(watcher.pendingQuestions().map(({ label }) => label), [2]);
  // Labels are never reused: a later question gets a fresh number.
  watcher.setCoders([{ id: 'task-2', status: 'waiting_for_input', pendingQuestion: asked('qc', 'Newer?') }]);
  assert.deepEqual(watcher.pendingQuestions().map(({ label }) => label), [3]);
});

test('an identical question under a new id is a new question and gets a card', () => {
  const { watcher, shown } = pendingFixture(asked('q1'));
  watcher.setCoders([{ id: 'task-1', status: 'waiting_for_input', pendingQuestion: asked('q1') }]);
  assert.equal(shown.length, 1);
  watcher.setCoders([{ id: 'task-1', status: 'waiting_for_input', pendingQuestion: asked('q2') }]);
  assert.equal(shown.length, 2);
});

test('reply resolution picks options, free text and explicit targets, and rejects ambiguity', () => {
  const one = pendingFixture(asked('q1', 'Branch?', ['main', 'dev'])).watcher.pendingQuestions();
  assert.equal(resolveBackgroundReply('2', one).answer, 'dev');
  assert.equal(resolveBackgroundReply(' my own ', one).answer, 'my own');
  assert.equal(resolveBackgroundReply('#1 1', one).answer, 'main');
  assert.throws(() => resolveBackgroundReply('9', one), /Option 9 does not exist/);
  assert.throws(() => resolveBackgroundReply('', one), /Usage/);
  assert.throws(() => resolveBackgroundReply('#1', one), /Usage/);
  assert.throws(() => resolveBackgroundReply('#2 x', one), /not pending/);
  assert.throws(() => resolveBackgroundReply('x', []), /No background question/);
  const two = pendingFixture(asked('qa', 'A?'), asked('qb', 'B?')).watcher.pendingQuestions();
  assert.throws(() => resolveBackgroundReply('x', two), /Choose one with \/reply #n/);
  assert.equal(resolveBackgroundReply('#2 x', two).target.question.id, 'qb');
  const recovery = pendingFixture(asked('qr', 'Adopt?', [], { recovery: true })).watcher.pendingQuestions();
  assert.throws(() => resolveBackgroundReply('yes', recovery), /recovery decision/);
});
