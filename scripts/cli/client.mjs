import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError } from './options.mjs';

export const conversationPath = (id) => `/conversations/${encodeURIComponent(id)}`;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function deploymentPath(projectRoot = root) {
  let canonical = projectRoot;
  // Worktrees share deployment state with the primary checkout.
  try {
    const git = readFileSync(join(projectRoot, '.git'), 'utf8').trim();
    if (git.startsWith('gitdir: ')) {
      const gitdir = resolve(projectRoot, git.slice(8));
      canonical = dirname(resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim()));
    }
  } catch { /* Primary checkout or a packaged copy. */ }
  return join(canonical, '.data/deployment/runtime/current.json');
}

export function apiBaseUrl(override, env = process.env, currentPath = deploymentPath()) {
  const explicit = override ?? env.WORKLITE_API_URL;
  let value = explicit;
  if (!value) {
    if (!existsSync(currentPath)) throw new CliError('No WorkLite connection. Run worklite login <https://host> for a remote server or worklite start for a local deployment.');
    let state;
    try { state = JSON.parse(readFileSync(currentPath, 'utf8')); } catch { throw new CliError('Cannot read deployment state. Run worklite start to repair.'); }
    const port = state.ports?.[1];
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CliError('Deployment state is missing a valid API port. Run worklite start.');
    value = `http://127.0.0.1:${port}/api`;
  }
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    url.pathname = url.pathname.replace(/\/+$/, '') || '/api';
    return url.toString().replace(/\/$/, '');
  } catch { throw new CliError('--api-url / WORKLITE_API_URL must be a valid HTTP(S) URL. Example:\nhttp://127.0.0.1:23391/api', 2); }
}

export class SessionStore {
  constructor(baseUrl, directory = process.env.WORKLITE_CLI_HOME || join(homedir(), '.worklite/cli')) {
    this.baseUrl = baseUrl;
    this.path = join(directory, 'last-conversation.json');
  }
  read() { try { return JSON.parse(readFileSync(this.path, 'utf8')); } catch { return {}; } }
  load() {
    const state = this.read();
    const value = state.servers?.[this.baseUrl];
    return typeof value === 'string' && value ? value : null;
  }
  save(id) {
    const state = this.read();
    const servers = { ...state.servers, [this.baseUrl]: id || null };
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, servers }), { mode: 0o600 });
    renameSync(temporary, this.path);
  }
}

export function readableError(error) {
  if (error instanceof CliError) return error;
  if (error?.name === 'AbortError') return new CliError('Operation interrupted.', 130);
  if (error?.name === 'TimeoutError') return new CliError('Request timed out. Check the service connection and retry.', 124);
  if (error instanceof TypeError && /fetch|network/i.test(error.message)) return new CliError('Cannot connect to WorkLite. Run worklite start or check --api-url.');
  return new CliError(error?.message || String(error));
}

export class ApiClient {
  constructor(baseUrl, { fetchImpl = fetch, requestTimeout = 15000, token } = {}) {
    this.baseUrl = baseUrl;
    this.fetch = fetchImpl;
    this.requestTimeout = requestTimeout;
    this.token = token;
  }
  async response(path, { signal, timeout = this.requestTimeout, ...init } = {}) {
    try {
      const headers = new Headers({ Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers });
      if (this.token) {
        headers.set('Authorization', `Bearer ${this.token}`);
        headers.set('Origin', new URL(this.baseUrl).origin);
      }
      const response = await this.fetch(`${this.baseUrl}${path}`, {
        ...init,
        ...(this.token ? { redirect: 'error' } : {}),
        headers,
        signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
      });
      if (response.status === 401 && response.headers.get('x-worklite-auth') === 'required') {
        throw new CliError(`WorkLite login required. Run worklite login ${new URL(this.baseUrl).origin}.`, 1, 401);
      }
      if (!response.ok) {
        let message = `Request failed (HTTP ${response.status}).`;
        try { const body = await response.json(); if (body.message) message = Array.isArray(body.message) ? body.message.join('; ') : String(body.message); } catch { /* Preserve HTTP status for non-JSON errors. */ }
        throw new CliError(message, 1, response.status);
      }
      return response;
    } catch (error) { if (signal?.aborted) throw signal.reason; throw readableError(error); }
  }
  async request(path, init = {}) {
    const response = await this.response(path, init);
    try { const text = await response.text(); return text ? JSON.parse(text) : undefined; }
    catch (error) { if (init.signal?.aborted) throw init.signal.reason; if (error.name === 'TimeoutError' || error.name === 'AbortError') throw readableError(error); throw new CliError(`Invalid response from server: ${error.message}`); }
  }
}

/** SSE framing handles CRLF, chunked UTF-8, comments and multiline data. */
export async function* sseFrames(body, onActivity = () => {}) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', event = '', data = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) onActivity();
      buffer += decoder.decode(value, { stream: !done });
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, '');
        buffer = buffer.slice(end + 1);
        if (!line) {
          if (data.length) yield { event, data: data.join('\n') };
          event = ''; data = [];
        } else if (!line.startsWith(':')) {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'data') data.push(value);
          if (field === 'event') event = value;
        }
        if (buffer.length > 4 * 1024 * 1024) throw new CliError('Event stream frame exceeds size limit.');
      }
      if (buffer.length > 4 * 1024 * 1024 || data.reduce((sum, line) => sum + line.length, 0) > 4 * 1024 * 1024) throw new CliError('Event stream frame exceeds size limit.');
      if (done) break;
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}


export async function* conversationEvents(client, id, { after = 0, signal, onRetry = () => {} } = {}) {
  let cursor = after;
  for (let failures = 0; !signal?.aborted;) {
    const connection = new AbortController();
    const streamSignal = signal ? AbortSignal.any([signal, connection.signal]) : connection.signal;
    let timer = setTimeout(() => connection.abort(), 15_000);
    const resetTimeout = () => {
      clearTimeout(timer);
      timer = setTimeout(() => connection.abort(), 40_000);
    };
    try {
      const response = await client.response(`${conversationPath(id)}/events?after=${cursor}`, {
        signal: streamSignal,
        timeout: 86_400_000,
        headers: { Accept: 'text/event-stream' },
      });
      if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
        throw new CliError('WorkLite did not return a conversation event stream.');
      }
      resetTimeout();
      for await (const { data } of sseFrames(response.body, resetTimeout)) {
        const event = JSON.parse(data);
        if (event.type === 'message') {
          if (event.message.conversationId !== id || !Number.isSafeInteger(event.message.sequence)) {
            throw new CliError('Invalid conversation message.');
          }
          if (event.message.sequence <= cursor) continue;
          cursor = event.message.sequence;
        }
        failures = 0;
        yield event;
      }
      throw new CliError('Conversation stream disconnected.');
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if ((error.status && error.status < 500 && error.status !== 429) || failures >= 5) throw error;
      const wait = 500 * 2 ** failures++;
      onRetry();
      await delay(wait, undefined, { signal });
    } finally {
      clearTimeout(timer);
      connection.abort();
    }
  }
}
