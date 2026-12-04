import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { ApiClient, apiBaseUrl } from './client.mjs';
import { CliError } from './options.mjs';

const isToken = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function httpsOrigin(address) {
  try {
    const url = new URL(address);
    if (url.protocol === 'https:' && url.href === `${url.origin}/`) return url.origin;
  } catch { /* Report invalid origins consistently. */ }
  throw new CliError('Use an HTTPS server address, for example https://worklite.example.com:23443.', 2);
}

function sessionFile(env) {
  return join(env.WORKLITE_CLI_HOME || join(homedir(), '.worklite/cli'), 'remote-session.json');
}

export function readRemoteSession(env = process.env) {
  let data;
  try { data = JSON.parse(readFileSync(sessionFile(env), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new CliError('Cannot read the saved WorkLite login. Run worklite login again.');
  }
  if (!isToken(data?.token)) throw new CliError('Invalid saved WorkLite login. Run worklite login again.');
  return { origin: httpsOrigin(data.origin), token: data.token };
}

export function connectClient({ apiUrl, requestTimeout, env = process.env } = {}) {
  const override = apiUrl || env.WORKLITE_API_URL || undefined;
  const session = readRemoteSession(env);
  const baseUrl = apiBaseUrl(override ?? (session ? `${session.origin}/api` : undefined), env);
  return new ApiClient(baseUrl, {
    requestTimeout,
    token: session && baseUrl === `${session.origin}/api` ? session.token : undefined,
  });
}

async function readPassword(input, output) {
  const interactive = Boolean(input.isTTY);
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  if (interactive) output.write('WorkLite password: ');
  const lines = createInterface({ input, output: silent, terminal: interactive, historySize: 0, crlfDelay: Infinity });
  try {
    return await new Promise((resolve, reject) => {
      lines.once('line', resolve);
      lines.once('close', () => reject(new CliError('A password is required.')));
      lines.once('SIGINT', () => reject(new CliError('Interrupted.', 130)));
      lines.once('error', reject);
    });
  } finally {
    lines.close();
    if (interactive) output.write('\n');
  }
}

export async function loginRemote(address, { username = 'worklite', input = process.stdin, output = process.stderr, env = process.env } = {}) {
  const origin = httpsOrigin(address);
  const password = await readPassword(input, output);
  if (!password) throw new CliError('A password is required.');
  const client = new ApiClient(origin);
  const { token } = await client.request('/worklite/login', {
    method: 'POST',
    headers: { Origin: origin },
    redirect: 'error',
    body: JSON.stringify({ username, password }),
  }) ?? {};
  if (!isToken(token)) throw new CliError('The server did not return a valid WorkLite login.');
  const path = sessionFile(env);
  const temporary = `${path}.${randomUUID()}.tmp`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temporary, JSON.stringify({ origin, token }), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
  return origin;
}

export async function logoutRemote(env = process.env) {
  const session = readRemoteSession(env);
  if (!session) return;
  const client = new ApiClient(session.origin, { token: session.token });
  await client.request('/worklite/logout', { method: 'POST' });
  const current = readRemoteSession(env);
  if (current?.token === session.token) rmSync(sessionFile(env), { force: true });
}
