import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError } from './options.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
export function usesOpenTui(options, { input = process.stdin, output = process.stdout, env = process.env } = {}) {
  return Boolean(input.isTTY && output.isTTY && !options.print && !options.json && !options.noInput && !options.plain && env.TERM !== 'dumb');
}

export async function launchChat(options, runPlain) {
  if (!usesOpenTui(options)) return runPlain(options);
  const runtime = join(root, 'apps/cli/node_modules/bun/bin/bun.exe');
  if (!existsSync(runtime)) throw new CliError('OpenTUI 尚未安装。请在项目目录运行 pnpm install --filter @worklite/cli；也可用 worklite --plain 进入纯文本模式。');
  const built = join(root, 'apps/cli/dist/main.mjs');
  const entry = existsSync(built) ? built : join(root, 'apps/cli/src/main.mjs');
  const child = spawn(runtime, [entry, JSON.stringify(options)], { stdio: 'inherit' });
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
