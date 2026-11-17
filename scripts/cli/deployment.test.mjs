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

test('CLI build keeps local module paths loadable by the project Bun runtime', () => {
  const built = spawnSync('pnpm', ['--filter', '@worklite/cli', 'build'], { cwd: root, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const loaded = spawnSync(join(root, 'apps/cli/node_modules/bun/bin/bun.exe'), ['--eval',
    'const m = await import("./apps/cli/dist/terminal.mjs"); if (typeof m.createOpenTuiTerminal !== "function") process.exit(1);',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(loaded.status, 0, loaded.stderr);
});
