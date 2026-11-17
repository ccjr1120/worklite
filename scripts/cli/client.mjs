import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError } from './options.mjs';

export const CHAT_AGENT_ID = 'agt_system_helper_chat';
export const executionPath = (id) => `/agents/${CHAT_AGENT_ID}/executions/${encodeURIComponent(id)}`;
export const conversationPath = (id) => `/chat/conversations/${encodeURIComponent(id)}`;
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
    if (!existsSync(currentPath)) throw new CliError('未找到本地部署。请先运行 worklite start；连接其他服务可用 --api-url URL。');
    let state;
    try { state = JSON.parse(readFileSync(currentPath, 'utf8')); } catch { throw new CliError('部署状态文件无法读取。请运行 worklite start 修复。'); }
    const port = state.ports?.[1];
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CliError('部署状态中缺少有效 API 端口。请运行 worklite start。');
    value = `http://127.0.0.1:${port}/api`;
  }
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    url.pathname = url.pathname.replace(/\/+$/, '') || '/api';
    return url.toString().replace(/\/$/, '');
  } catch { throw new CliError('--api-url / WORKLITE_API_URL 需要有效的 HTTP(S) 地址，例如 http://127.0.0.1:23391/api。', 2); }
}

export class SessionStore {
  constructor(baseUrl, directory = process.env.WORKLITE_CLI_HOME || join(homedir(), '.worklite/cli'), legacy = false) {
    this.baseUrl = baseUrl;
    this.path = join(directory, 'last-conversation.json');
    this.legacy = legacy;
  }
  read() { try { return JSON.parse(readFileSync(this.path, 'utf8')); } catch { return {}; } }
  load() {
    const state = this.read();
    const value = state.servers?.[this.baseUrl] ?? (this.legacy ? state.conversationId : null);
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
  if (error?.name === 'AbortError') return new CliError('操作已中断。', 130);
  if (error?.name === 'TimeoutError') return new CliError('请求超时，请检查服务连接后重试。', 124);
  if (error instanceof TypeError && /fetch|network/i.test(error.message)) return new CliError('无法连接 WorkLite。请运行 worklite start，或检查 --api-url 指定的地址。');
  return new CliError(error?.message || String(error));
}

export class ApiClient {
  constructor(baseUrl, { fetchImpl = fetch, requestTimeout = 15000 } = {}) { this.baseUrl = baseUrl; this.fetch = fetchImpl; this.requestTimeout = requestTimeout; }
  async response(path, { signal, timeout = this.requestTimeout, ...init } = {}) {
    try {
      const response = await this.fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: { Accept: 'application/json', 'X-Chat-Channel': 'cli', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
        signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
      });
      if (!response.ok) {
        let message = `请求失败（HTTP ${response.status}）。`;
        try { const body = await response.json(); if (body.message) message = Array.isArray(body.message) ? body.message.join('；') : String(body.message); } catch { /* Preserve HTTP status for non-JSON errors. */ }
        if (/belongs to another Chat instance/.test(message)) message = '该会话属于其他渠道，不能从 CLI 发送消息。请用 /new 新建 CLI 会话。';
        throw new CliError(message, 1, response.status);
      }
      return response;
    } catch (error) { if (signal?.aborted) throw signal.reason; throw readableError(error); }
  }
  async request(path, init = {}) {
    const response = await this.response(path, init);
    try { return response.status === 204 ? undefined : await response.json(); }
    catch (error) { if (init.signal?.aborted) throw init.signal.reason; if (error.name === 'TimeoutError' || error.name === 'AbortError') throw readableError(error); throw new CliError(`服务返回了无效响应：${error.message}`); }
  }
  async dispatch(body, signal) {
    // The server's submissionId makes retrying an ambiguous network failure idempotent.
    for (let attempt = 0; ; attempt++) {
      try { return await this.request('/chat/dispatch', { method: 'POST', body: JSON.stringify(body), signal }); }
      catch (error) {
        if (attempt || error.status || signal?.aborted) throw error;
        await delay(300, undefined, { signal });
      }
    }
  }
}

/** SSE framing handles CRLF, chunked UTF-8, comments and multiline data. */
export async function* sseFrames(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', event = '', data = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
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
        if (buffer.length > 4 * 1024 * 1024) throw new CliError('事件流帧过大。');
      }
      if (buffer.length > 4 * 1024 * 1024 || data.reduce((sum, line) => sum + line.length, 0) > 4 * 1024 * 1024) throw new CliError('事件流帧过大。');
      if (done) break;
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

export async function* executionEvents(client, id, { afterSequence = 0, signal, onReconnect = () => {}, retryDelays = [500, 1000, 2000, 4000, 8000], idleTimeout = 45000, follow = false } = {}) {
  let cursor = afterSequence, failures = 0;
  while (!signal?.aborted) {
    const connection = new AbortController();
    let watchdog;
    const arm = () => { clearTimeout(watchdog); watchdog = setTimeout(() => connection.abort(new CliError('事件流长时间没有响应。')), idleTimeout); };
    try {
      watchdog = setTimeout(() => connection.abort(new CliError('连接事件流超时。')), 15000);
      const response = await client.response(`${executionPath(id)}/events?afterSequence=${cursor}${follow ? '&follow=1' : ''}`, {
        signal: AbortSignal.any([connection.signal, ...(signal ? [signal] : [])]), timeout: 86400000,
        headers: { Accept: 'text/event-stream' },
      });
      if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) throw new CliError('服务未返回有效的 Chat 事件流。');
      arm();
      for await (const frame of sseFrames(response.body)) {
        arm();
        if (frame.event === 'ping') { failures = 0; continue; }
        let event;
        try { event = JSON.parse(frame.data); } catch { throw new CliError('Chat 事件格式无效。'); }
        if (event.executionId !== id || !Number.isSafeInteger(event.sequence) || event.sequence < 0 || typeof event.data?.kind !== 'string') throw new CliError('Chat 事件内容无效。');
        if (event.sequence > 0 && event.sequence <= cursor) continue;
        yield event;
        // The consumer applies an event before the cursor advances.
        if (event.sequence > 0) cursor = event.sequence;
        failures = 0;
      }
      // EOF can be a normal settled execution or a broken transport. The caller reconciles REST state.
      return;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error.status && error.status < 500 && error.status !== 429) throw error;
      if (failures >= retryDelays.length) throw new CliError('Chat 连接已断开。可用 /retry 重连，或 --resume 恢复会话。');
      const wait = retryDelays[failures++];
      onReconnect(failures, wait);
      clearTimeout(watchdog);
      await delay(wait, undefined, { signal });
    } finally { clearTimeout(watchdog); connection.abort(); }
  }
}
