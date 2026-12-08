import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMMANDS, commandOptions } from './terminal.mjs';

test('only exposes the supported slash commands', () => {
  assert.deepEqual(Object.keys(COMMANDS), ['/new', '/clear', '/resume', '/model', '/split', '/unsplit', '/reload', '/exit']);
  assert.deepEqual(commandOptions('/s').map(([name]) => name), ['/split']);
});
