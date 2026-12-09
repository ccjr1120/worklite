import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError } from './options.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
export const RELOAD_EXIT_CODE = 75;
export const RELOAD_BY_PARENT_ENV = 'WORKLITE_RELOAD_BY_PARENT';

export function usesOpenTui(options, { input = process.stdin, output = process.stdout, env = process.env } = {}) {
  return Boolean(input.isTTY && output.isTTY && !options.print && !options.json && !options.noInput && !options.plain && env.TERM !== 'dumb');
}

export async function launchChat(options, runPlain, settings = {}) {
  if (!usesOpenTui(options, settings)) {
    const code = await runPlain(options);
    if (code !== RELOAD_EXIT_CODE || reloadsByParent(settings)) return code;
    options = reloadOptions(options);
  }
  for (;;) {
    const tui = usesOpenTui(options, settings);
    const runtime = tui ? join(root, 'apps/cli/node_modules/bun/bin/bun.exe') : process.execPath;
    if (tui && !existsSync(runtime)) throw new CliError('OpenTUI is not installed. Run pnpm install --filter @worklite/cli in the project root, or use worklite --plain.');
    const built = join(root, 'apps/cli/dist/main.mjs');
    const entry = tui ? (existsSync(built) ? built : join(root, 'apps/cli/src/main.mjs')) : join(root, 'scripts/cli/main.mjs');
    const code = await runChild(runtime, entry, options, settings.spawnChild || spawn);
    if (code !== RELOAD_EXIT_CODE || reloadsByParent(settings)) return code;
    options = reloadOptions(options);
  }
}

function reloadsByParent({ env = process.env } = {}) {
  return env[RELOAD_BY_PARENT_ENV] === '1';
}

function reloadOptions(options) {
  const next = { ...options, prompt: '' };
  delete next.new; delete next.continue; delete next.resume;
  return next;
}

async function runChild(runtime, entry, options, spawnChild) {
  const child = spawnChild(runtime, [entry, JSON.stringify(options)], { stdio: 'inherit' });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)));
    });
  } finally { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); }
}
