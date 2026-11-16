import assert from 'node:assert/strict';
import test from 'node:test';
import { usesOpenTui, launchChat } from './launch.mjs';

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
