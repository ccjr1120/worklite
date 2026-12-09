#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HELP = `WorkLite

Usage: worklite <command>

Commands:
  start      Start the deployed release
  restart    Restart the deployed release

Options:
  -h, --help  Show help`;

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === '-h' || args[0] === '--help' || args[0] === 'help')) {
  console.log(HELP);
} else if (args.length === 1 && (args[0] === 'start' || args[0] === 'restart')) {
  const scripts = dirname(fileURLToPath(import.meta.url));
  const child = process.platform === 'darwin'
    ? spawn(join(scripts, 'worklite-start.sh'), [args[0]], { stdio: 'inherit' })
    : spawn(process.execPath, [join(scripts, 'upgrade-runner.mjs'), args[0]], { stdio: 'inherit' });
  child.once('error', (error) => { console.error(`Error: ${error.message}`); process.exitCode = 1; });
  child.once('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1); });
} else {
  console.error(`Usage: worklite start|restart. Run worklite --help for usage.`);
  process.exitCode = 2;
}
