#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { clientReleaseRoute, clientReleaseVersion, maxClientReleaseBytes, readClientRelease } from './cli/client-release.mjs';
import { readRemoteSession, loginRemote, logoutRemote } from './cli/remote-session.mjs';
import { readableError } from './cli/client.mjs';
import { CliError, HELP, parseArgs } from './cli/options.mjs';
import { terminalText } from './cli/terminal.mjs';
import { RELOAD_BY_PARENT_ENV, RELOAD_EXIT_CODE } from './cli/launch.mjs';

function httpsOrigin(address) {
  const url = address ? URL.parse(address) : null;
  if (!url || url.protocol !== 'https:' || url.href !== `${url.origin}/`) {
    throw new CliError('Set WORKLITE_SERVER to your HTTPS WorkLite address or run wlc login https://host.', 2);
  }
  return url.origin;
}

async function run(executable, args, options) {
  const child = spawn(executable, args, { stdio: 'inherit', ...options });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    const [code, signal] = await once(child, 'exit');
    return code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

function releaseVersion(response) {
  const version = response.headers.get('etag')?.match(/^"([a-f0-9]{64})"$/)?.[1];
  if (!version) throw new CliError('The WorkLite server did not return a valid client version.');
  return version;
}

const entryPoint = 'scripts/worklite.mjs';

function isInstalled(directory) {
  return existsSync(join(directory, entryPoint))
    && existsSync(join(directory, 'apps/cli/node_modules/bun/bin/bun.exe'));
}

async function installRelease(response, versions) {
  const version = releaseVersion(response);
  const destination = join(versions, version);
  if (isInstalled(destination)) {
    await response.body?.cancel();
    return destination;
  }
  const size = Number(response.headers.get('content-length'));
  if (!Number.isSafeInteger(size) || size < 1 || size > maxClientReleaseBytes) {
    await response.body?.cancel();
    throw new CliError('The WorkLite server returned an invalid client download size.');
  }
  const content = Buffer.from(await response.arrayBuffer());
  if (content.length !== size || clientReleaseVersion(content) !== version) {
    throw new CliError('The WorkLite client download failed its version check.');
  }
  const files = readClientRelease(content);
  mkdirSync(versions, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(versions, '.update-'));
  try {
    for (const [path, source] of Object.entries(files)) {
      const file = join(staging, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source, { flag: 'wx', mode: 0o600 });
    }
    console.error(`Updating WorkLite client to ${version.slice(0, 12)}…`);
    const code = await run('pnpm', ['--filter', '@worklite/cli', 'install', '--prod', '--frozen-lockfile', '--prefer-offline'], {
      cwd: staging, stdio: ['ignore', 2, 'inherit'],
    });
    if (code !== 0 || !isInstalled(staging)) throw new CliError('Unable to install the WorkLite client update.', code || 1);
    try { renameSync(staging, destination); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !isInstalled(destination)) throw error;
    }
    return destination;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

async function checkRelease(origin, username, versions) {
  const session = readRemoteSession();
  let token = session?.origin === origin ? session.token : undefined;
  async function login() {
    if (!process.stdin.isTTY) throw new CliError('Log in first with wlc login.');
    await loginRemote(origin, { username });
    token = readRemoteSession()?.token;
  }
  async function request(method) {
    if (!token) await login();
    const fetchVersion = () => fetch(origin + clientReleaseRoute, {
      method, redirect: 'error', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000),
    });
    let response = await fetchVersion();
    if (response.status === 401) {
      await response.body?.cancel();
      await login();
      response = await fetchVersion();
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new CliError(`Unable to check the WorkLite client release (HTTP ${response.status}).`);
    }
    return response;
  }

  const version = releaseVersion(await request('HEAD'));
  const installed = join(versions, version);
  return isInstalled(installed) ? installed : installRelease(await request('GET'), versions);
}

async function main(args) {
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    const lines = HELP.split('\n').filter((line) => !/^\s{2}(start|restart)\s|--api-url/.test(line));
    console.log(lines.join('\n').replaceAll('worklite', 'wlc'));
    return 0;
  }
  if (args[0] === 'logout') {
    parseArgs(args);
    await logoutRemote();
    console.log('Signed out of remote WorkLite.');
    return 0;
  }
  const explicitLogin = args[0] === 'login' && args[1] && !args[1].startsWith('-');
  const server = explicitLogin ? args[1] : process.env.WORKLITE_SERVER || readRemoteSession()?.origin;
  const username = process.env.WORKLITE_USERNAME;
  if (args[0] === 'login') {
    if (server && (!args[1] || args[1].startsWith('-'))) args.splice(1, 0, server);
    const options = parseArgs(args);
    const origin = await loginRemote(options.prompt, { username: options.username ?? username });
    console.log(`Signed in to ${origin}`);
    return 0;
  }
  const options = parseArgs(args);
  if (options.command === 'start' || options.command === 'restart' || options.apiUrl) {
    throw new CliError('wlc uses the selected WorkLite server. Set WORKLITE_SERVER to change it.', 2);
  }
  const origin = httpsOrigin(server);
  const directory = process.env.WORKLITE_CLI_HOME || join(homedir(), '.worklite/cli');
  const versions = join(directory, 'client-releases');
  const env = { ...process.env, WORKLITE_API_URL: `${origin}/api`, [RELOAD_BY_PARENT_ENV]: '1' };
  let launchArgs = args;
  for (;;) {
    const release = await checkRelease(origin, username, versions);
    const code = await run(process.execPath, [join(release, entryPoint), ...launchArgs], { env });
    if (code !== RELOAD_EXIT_CODE) return code;
    launchArgs = reloadArgs(options);
  }
}

function reloadArgs(options) {
  return ['chat', ...(options.plain ? ['--plain'] : []), ...(options.noColor ? ['--no-color'] : []),
    ...(options.timeout === 300 ? [] : ['--timeout', String(options.timeout)])];
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const failure = readableError(error);
  console.error(`Error: ${terminalText(failure.message)}`);
  process.exitCode = failure.exitCode;
}
