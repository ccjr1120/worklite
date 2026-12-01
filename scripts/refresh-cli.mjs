import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

// Keep the command anchored to the operator checkout, never a prunable release.
export function refreshCli(projectRoot, log = 'inherit', execute = execFileSync) {
  const options = { cwd: projectRoot, env: process.env, stdio: ['ignore', log, log] };
  execute('pnpm', ['install', '--frozen-lockfile', '--filter', '@worklite/cli'], options);
  execute('pnpm', ['--filter', '@worklite/cli', 'build'], options);
  execute(process.execPath, [join(projectRoot, 'scripts/install-command.mjs')], options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('An operator project root is required.');
  refreshCli(process.argv[2]);
}
