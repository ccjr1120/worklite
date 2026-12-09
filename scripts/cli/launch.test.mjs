import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { usesOpenTui, launchChat, RELOAD_EXIT_CODE, RELOAD_BY_PARENT_ENV } from './launch.mjs';

test('OpenTUI is the default only for an interactive capable terminal', () => {
  const tty = { input: { isTTY: true }, output: { isTTY: true }, env: { TERM: 'xterm' } };
  assert.equal(usesOpenTui({}, tty), true);
  assert.equal(usesOpenTui({ noColor: true }, tty), true);
  for (const flag of ['plain', 'print', 'json', 'noInput']) assert.equal(usesOpenTui({ [flag]: true }, tty), false);
  assert.equal(usesOpenTui({}, { ...tty, env: { TERM: 'dumb' } }), false);
  assert.equal(usesOpenTui({}, { ...tty, input: {} }), false);
  assert.equal(usesOpenTui({}, { ...tty, output: {} }), false);
});

test('print and plain modes never start or import the native runtime', async () => {
  let called = 0;
  const result = await launchChat({ print: true }, async (options) => { called++; assert.equal(options.print, true); return 3; });
  assert.equal(result, 3); assert.equal(called, 1);
});

const tty = { input: { isTTY: true }, output: { isTTY: true }, env: { TERM: 'xterm' } };
function children(receipts, onSpawn = () => {}) {
  const calls = [];
  const spawnChild = (runtime, args, settings) => {
    const child = new EventEmitter();
    child.kill = (signal) => { child.emit('exit', null, signal); };
    calls.push({ runtime, entry: args[0], options: JSON.parse(args[1]), settings });
    const receipt = receipts.shift();
    queueMicrotask(() => {
      onSpawn(child);
      if (receipt instanceof Error) child.emit('error', receipt);
      else child.emit('exit', receipt);
    });
    return child;
  };
  return { calls, spawnChild };
}

test('TUI reload starts fresh processes without replaying the prompt or resume options', async () => {
  const original = { command: 'chat', prompt: '只发送一次', resume: 'old-chat', apiUrl: 'http://localhost:1234/api', timeout: 90, noColor: true };
  const { calls, spawnChild } = children([RELOAD_EXIT_CODE, RELOAD_EXIT_CODE, 0]);
  const before = ['SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal));
  assert.equal(await launchChat(original, () => assert.fail('unexpected plain mode'), { ...tty, spawnChild }), 0);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].options, original);
  for (const call of calls.slice(1)) {
    assert.deepEqual(call.options, { command: 'chat', prompt: '', apiUrl: original.apiUrl, timeout: 90, noColor: true });
    assert.match(call.runtime, /bun\.exe$/); assert.match(call.entry, /apps\/cli\/(src|dist)\/main\.mjs$/);
    assert.deepEqual(call.settings, { stdio: 'inherit' });
  }
  assert.equal(original.resume, 'old-chat'); assert.equal(original.prompt, '只发送一次');
  assert.deepEqual(['SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal)), before);
});

test('plain reload uses fresh Node processes and drops new/continue flags', async () => {
  for (const mode of ['new', 'continue']) {
    const { calls, spawnChild } = children([RELOAD_EXIT_CODE, 0]);
    let plainRuns = 0;
    const result = await launchChat({ command: 'chat', plain: true, [mode]: true, prompt: 'hello' }, () => { plainRuns++; return RELOAD_EXIT_CODE; }, { ...tty, spawnChild });
    assert.equal(result, 0); assert.equal(plainRuns, 1); assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.runtime, process.execPath); assert.match(call.entry, /scripts\/cli\/main\.mjs$/);
      assert.deepEqual(call.options, { command: 'chat', plain: true, prompt: '' });
    }
  }
});

test('reload is handed to the parent launcher when it owns client updates', async () => {
  const env = { ...tty.env, [RELOAD_BY_PARENT_ENV]: '1' };
  const { calls, spawnChild } = children([RELOAD_EXIT_CODE]);
  assert.equal(await launchChat({ command: 'chat' }, () => assert.fail('unexpected plain mode'), { ...tty, env, spawnChild }), RELOAD_EXIT_CODE);
  assert.equal(calls.length, 1);
  let plainRuns = 0;
  assert.equal(await launchChat({ command: 'chat', plain: true }, () => { plainRuns++; return RELOAD_EXIT_CODE; }, { ...tty, env, spawnChild }), RELOAD_EXIT_CODE);
  assert.equal(plainRuns, 1);
});

test('launcher propagates child errors and signals without restarting or leaking handlers', async () => {
  const before = ['SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal));
  const failed = children([new Error('cannot spawn')]);
  await assert.rejects(launchChat({}, () => {}, { ...tty, spawnChild: failed.spawnChild }), /cannot spawn/);
  assert.equal(failed.calls.length, 1);
  for (const [signal, expected] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const { calls, spawnChild } = children([0], () => process.emit(signal));
    assert.equal(await launchChat({}, () => {}, { ...tty, spawnChild }), expected);
    assert.equal(calls.length, 1);
  }
  const failedExit = children([1]);
  assert.equal(await launchChat({}, () => {}, { ...tty, spawnChild: failedExit.spawnChild }), 1);
  assert.deepEqual(['SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal)), before);
});
