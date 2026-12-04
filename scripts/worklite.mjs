#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELP, parseArgs } from './cli/options.mjs';
import { readableError } from './cli/client.mjs';
import { launchChat } from './cli/launch.mjs';
import { connectClient, loginRemote, logoutRemote } from './cli/remote-session.mjs';
import { terminalText } from './cli/terminal.mjs';
import { formatSessions, listSessions, run } from './worklite-chat.mjs';

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(HELP); return 0; }
  if (options.command === 'chat') return launchChat(options, run);
  if (options.command === 'login') {
    const origin = await loginRemote(options.prompt, { username: options.username });
    console.log(`Signed in to ${origin}`);
    return 0;
  }
  if (options.command === 'logout') {
    await logoutRemote();
    console.log('Signed out of remote WorkLite.');
    return 0;
  }
  if (options.command === 'start' || options.command === 'restart') {
    const scripts = dirname(fileURLToPath(import.meta.url));
    const child = process.platform === 'darwin'
      ? spawn(join(scripts, 'worklite-start.sh'), [options.command], { stdio: 'inherit' })
      : spawn(process.execPath, [join(scripts, 'upgrade-runner.mjs'), options.command], { stdio: 'inherit' });
    return new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1))); });
  }
  const client = connectClient({ apiUrl: options.apiUrl, requestTimeout: options.timeout * 1000 });
  if (options.command === 'status') {
    await client.request('/health');
    const status = { status: 'ok', apiUrl: client.baseUrl };
    console.log(options.json ? JSON.stringify(status) : `WorkLite available\n${client.baseUrl}`);
  } else if (options.command === 'sessions') {
    const page = await listSessions(client, options);
    console.log(options.json ? JSON.stringify(page) : formatSessions(page));
  }
  return 0;
}

process.stdout.on('error', (error) => { if (error.code === 'EPIPE') process.exit(0); else throw error; });
try { process.exitCode = await main(); }
catch (error) { const failure = readableError(error); console.error(`Error: ${terminalText(failure.message)}`); process.exitCode = failure.exitCode; }
