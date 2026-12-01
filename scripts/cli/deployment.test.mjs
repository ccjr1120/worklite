import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { refreshCli } from '../refresh-cli.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('CLI refresh installs and builds the operator checkout before installing its command', () => {
  const calls = [];
  refreshCli(root, 'pipe', (...args) => calls.push(args));
  assert.deepEqual(calls.map(([command, args]) => [command, args]), [
    ['pnpm', ['install', '--frozen-lockfile', '--filter', '@worklite/cli']],
    ['pnpm', ['--filter', '@worklite/cli', 'build']],
    [process.execPath, [join(root, 'scripts/install-command.mjs')]],
  ]);
  assert.ok(calls.every(([, , options]) => options.cwd === root));
  let count = 0;
  assert.throws(() => refreshCli(root, 'pipe', () => { if (++count === 2) throw new Error('build failed'); }), /build failed/);
  assert.equal(count, 2);
});

test('installer creates an idempotent command link and refuses foreign entries', () => {
  const directory = join(root, '.data');
  mkdirSync(directory, { recursive: true });
  const home = mkdtempSync(join(directory, 'cli-install-test-'));
  const install = () => spawnSync(process.execPath, [join(root, 'scripts/install-command.mjs')], {
    env: { ...process.env, HOME: home }, encoding: 'utf8',
  });
  try {
    assert.equal(install().status, 0);
    assert.equal(install().status, 0);
    const link = join(home, '.local/bin/worklite');
    assert.equal(readlinkSync(link), join(root, 'scripts/worklite.mjs'));
    rmSync(link);
    mkdirSync(link);
    const refused = install();
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /already exists and points elsewhere/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('deployed CLI build renders live tasks on the left with selection and current details', () => {
  const built = spawnSync('pnpm', ['--filter', '@worklite/cli', 'build'], { cwd: root, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const loaded = spawnSync(join(root, 'apps/cli/node_modules/bun/bin/bun.exe'), ['--eval',
    `import assert from 'node:assert/strict';
    import { createTestRenderer } from '@opentui/core/testing';
    import { OpenTuiTerminal, createOpenTuiTerminal } from './dist/terminal.mjs';
    assert.equal(typeof createOpenTuiTerminal, 'function');
    const setup = await createTestRenderer({ width: 180, height: 28 });
    const ui = new OpenTuiTerminal(setup.renderer);
    try {
      ui.start(); ui.selectTaskTab('agents'); ui.setText('保留草稿');
      const live = ['running', 'queued', 'waiting_for_input', 'waiting_for_recovery', 'paused'].map((status) => ({
        id: status, kind: 'execution', name: status, status, currentActivity: { phase: 'tool', toolName: 'exec_command' },
      }));
      const done = ['completed', 'succeeded', 'failed', 'cancelled'].map((status) => ({ id: status, status, name: status }));
      ui.setCoders([...live, ...done]); await setup.flush();
      assert.deepEqual([...ui.agentRows.keys()], live.map((item) => item.id));
      assert.equal(ui.sidebar.x, 0); assert.equal(ui.agentList.x, 0);
      assert.ok(ui.agentDetailScroll.x >= ui.agentList.x + ui.agentList.width);
      assert.ok(ui.chat.x > ui.agentDetailScroll.x);
      ui.selectAgent('queued'); assert.match(ui.agentDetail.plainText, /exec_command/);
      ui.setCoders([{ ...live[0], currentActivity: { phase: 'tool', toolName: 'read_file' } }, { ...live[1], status: 'completed' }]);
      await setup.flush();
      assert.equal(ui.selectedAgentId, 'running'); assert.match(ui.agentDetail.plainText, /read_file/);
      assert.equal(ui.editor.plainText, '保留草稿'); assert.equal(ui.editor.focused, true);
      setup.resize(120, 24); await setup.flush();
      assert.equal(ui.sidebar.x, 0); assert.ok(ui.chat.x > ui.sidebar.width); assert.equal(ui.agentDetailScroll.visible, false);
    } finally { ui.close(); await ui.whenClosed; }`,
  ], { cwd: join(root, 'apps/cli'), encoding: 'utf8' });
  assert.equal(loaded.status, 0, loaded.stderr);
});
