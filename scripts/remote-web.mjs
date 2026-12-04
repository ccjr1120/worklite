import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { openSync, closeSync, fstatSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:https';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { clientReleaseRoute, clientReleaseVersion } from './cli/client-release.mjs';

const loginPath = '/worklite/login';
const sessionPath = '/worklite/session';
const logoutPath = '/worklite/logout';
const cookieName = '__Host-worklite';
const sessionSeconds = 12 * 60 * 60;
const loginWindow = 60_000;
const maxLoginBody = 4096;
const hash = (value) => createHash('sha256').update(value).digest();

export function loadRemoteWebConfig(path) {
  let source;
  try { source = readFileSync(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const { origin, listenHost, certificateFile, keyFile, username, passwordFile } = JSON.parse(source);
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.href !== `${url.origin}/` || !isIP(listenHost)) {
    throw new Error('remote-web.json requires an HTTPS origin and an explicit listenHost IP address.');
  }
  if (typeof username !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(username)) {
    throw new Error('remote-web.json requires a username with 1–64 letters, numbers, dots, underscores or hyphens.');
  }
  const relativeToConfig = (file) => resolve(dirname(path), file);
  const passwordFd = openSync(relativeToConfig(passwordFile), 'r');
  let password;
  try {
    const stat = fstatSync(passwordFd);
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > 1024) {
      throw new Error('The remote WorkLite password file must be a private regular file (mode 0600 or stricter).');
    }
    password = readFileSync(passwordFd, 'utf8').replace(/\r?\n$/, '');
  } finally { closeSync(passwordFd); }
  if (!password) throw new Error('The remote WorkLite password file is empty.');
  return {
    origin: url.origin,
    host: url.host,
    listenHost,
    port: Number(url.port || 443),
    certificate: readFileSync(relativeToConfig(certificateFile)),
    key: readFileSync(relativeToConfig(keyFile)),
    username,
    passwordHash: hash(password),
  };
}

function send(response, status, body = '', headers = {}) {
  response.writeHead(status, headers).end(body);
}

function redirect(response, location, headers) {
  send(response, 303, '', { Location: location, ...headers });
}

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function returnPath(value, origin) {
  if (!value?.startsWith('/') || value.includes('\\')) return '/';
  const url = new URL(value, origin);
  if (url.origin !== origin || url.pathname.startsWith('//') || url.pathname.startsWith('/worklite/')) return '/';
  return url.pathname + url.search;
}

function loginPage(response, next, status = 200, message = '') {
  send(response, status, `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录 WorkLite</title>
<style>
:root{color-scheme:light dark;font:16px system-ui,sans-serif}
body{display:grid;place-items:center;min-height:100dvh;margin:0;background:Canvas;color:CanvasText}
main{width:min(24rem,calc(100% - 3rem));margin:1rem 0}
h1{margin:0 0 1.5rem;font-size:1.75rem}
form{display:grid;gap:.75rem}
input,button{font:inherit;color:inherit;padding:.75rem;border:1px solid GrayText;border-radius:.5rem}
button{background:#245cd1;color:white;border:0;font-weight:600;cursor:pointer}
p{margin:0}
</style>
<main><h1>登录 WorkLite</h1>
<form method="post" action="${loginPath}">
<input type="hidden" name="next" value="${escapeHtml(next)}">
<label for="username">账号</label>
<input type="text" id="username" name="username" autocomplete="username" required autofocus>
<label for="password">管理员密码</label>
<input type="password" id="password" name="password" autocomplete="current-password" required>
${message ? `<p role="alert">${message}</p>` : ''}
<button type="submit">登录</button>
</form></main></html>`, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
}

function authError(response, status, message, headers) {
  send(response, status, JSON.stringify({ message }), { 'Content-Type': 'application/json; charset=utf-8', ...headers });
}

async function loginBody(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxLoginBody) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const hopHeaders = ['connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection'];

function proxyHeaders(headers, exclude) {
  const hop = new Set([...hopHeaders, ...exclude, ...(headers.connection ?? '').toLowerCase().split(',').map((part) => part.trim())]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hop.has(name) && !name.startsWith('x-forwarded-')));
}

function proxy(request, response, webPort, signal) {
  const upstream = httpRequest({
    hostname: '127.0.0.1',
    port: webPort,
    path: request.url,
    method: request.method,
    headers: { ...proxyHeaders(request.headers, ['authorization', 'cookie', 'forwarded', 'host']), host: `127.0.0.1:${webPort}` },
    signal,
  }, (incoming) => {
    response.writeHead(incoming.statusCode, proxyHeaders(incoming.headers, [
      'set-cookie', 'cache-control', 'x-worklite-auth', 'access-control-allow-origin', 'access-control-allow-credentials',
    ]));
    incoming.on('error', (error) => response.destroy(error));
    incoming.pipe(response);
  });
  upstream.on('error', (error) => {
    if (response.headersSent || signal.aborted) response.destroy(error);
    else authError(response, 502, 'WorkLite is starting or unavailable.');
  });
  response.on('close', () => { if (!response.writableFinished) upstream.destroy(); });
  request.pipe(upstream);
}

function serveClientRelease(request, response, path) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return authError(response, 405, 'Method not allowed.');
  let content;
  try { if (path) content = readFileSync(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!content) return authError(response, 503, 'This WorkLite server has no published client release.');
  send(response, 200, request.method === 'HEAD' ? '' : content, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': content.length,
    ETag: `"${clientReleaseVersion(content)}"`,
  });
}

export function createRemoteWeb(config, webPort, clientReleasePath) {
  const sessions = new Map();
  let attempts = new Map();
  let resetAttemptsAt = 0;
  let totalAttempts = 0;

  function revoke(token) {
    const session = sessions.get(token);
    if (!session) return;
    sessions.delete(token);
    clearTimeout(session.timer);
    session.controller.abort();
  }

  async function handle(request, response) {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    if (request.headers.host?.toLowerCase() !== config.host || !request.url?.startsWith('/') || request.url.startsWith('//') || request.url.includes('\\')) {
      return authError(response, 400, 'Invalid WorkLite request.');
    }
    const url = new URL(request.url, config.origin);
    const readOnly = request.method === 'GET' || request.method === 'HEAD';
    if (!readOnly && request.headers.origin !== config.origin) return authError(response, 403, 'Invalid request origin.');
    const bearer = request.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
    const cookie = request.headers.cookie?.match(/(?:^|;\s*)__Host-worklite=([a-f0-9]{64})(?:;|$)/)?.[1];
    const token = bearer ?? cookie;
    const session = sessions.get(token);

    if (url.pathname === loginPath) {
      if (request.method === 'GET') {
        const next = returnPath(url.searchParams.get('next'), config.origin);
        return session ? redirect(response, next) : loginPage(response, next);
      }
      if (request.method !== 'POST') return authError(response, 405, 'Method not allowed.');
      const now = Date.now();
      if (now >= resetAttemptsAt) {
        attempts = new Map();
        totalAttempts = 0;
        resetAttemptsAt = now + loginWindow;
      }
      const peer = request.socket.remoteAddress;
      const count = attempts.get(peer) ?? 0;
      if (count >= 10 || totalAttempts >= 120) {
        return authError(response, 429, 'Too many login attempts. Try again in a minute.', {
          'Retry-After': String(Math.ceil((resetAttemptsAt - now) / 1000)), Connection: 'close',
        });
      }
      attempts.set(peer, count + 1);
      totalAttempts++;
      const type = request.headers['content-type']?.split(';')[0];
      const cli = type === 'application/json';
      if (!cli && type !== 'application/x-www-form-urlencoded') return authError(response, 415, 'Unsupported login format.');
      const body = await loginBody(request);
      if (body === null) return authError(response, 413, 'Login request is too large.', { Connection: 'close' });
      let username, password, next = '/';
      if (cli) {
        try { ({ username, password } = JSON.parse(body) ?? {}); }
        catch { return authError(response, 400, 'Invalid login request.'); }
      } else {
        const form = new URLSearchParams(body);
        username = form.get('username');
        password = form.get('password');
        next = returnPath(form.get('next'), config.origin);
      }
      const validPassword = typeof password === 'string' && timingSafeEqual(hash(password), config.passwordHash);
      if (username !== config.username || !validPassword) {
        return cli ? authError(response, 401, 'Incorrect WorkLite username or password.') : loginPage(response, next, 401, '账号或密码错误，请重试。');
      }
      attempts.delete(peer);
      if (session) revoke(token);
      if (sessions.size >= 64) revoke(sessions.keys().next().value);
      const id = randomBytes(32).toString('hex');
      const controller = new AbortController();
      setMaxListeners(0, controller.signal);
      sessions.set(id, { controller, timer: setTimeout(() => revoke(id), sessionSeconds * 1000).unref() });
      if (cli) return send(response, 200, JSON.stringify({ token: id }), { 'Content-Type': 'application/json; charset=utf-8' });
      return redirect(response, next, { 'Set-Cookie': `${cookieName}=${id}; Path=/; Max-Age=${sessionSeconds}; HttpOnly; Secure; SameSite=Strict` });
    }

    if (url.pathname === logoutPath) {
      if (request.method !== 'POST') return authError(response, 405, 'Method not allowed.');
      revoke(token);
      if (bearer) return send(response, 204);
      return redirect(response, loginPath, { 'Set-Cookie': `${cookieName}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict` });
    }
    if (!session) {
      if (request.method === 'GET' && (request.headers['sec-fetch-mode'] === 'navigate'
        || (!url.pathname.startsWith('/api/') && request.headers.accept?.includes('text/html')))) {
        return redirect(response, `${loginPath}?${new URLSearchParams({ next: returnPath(request.url, config.origin) })}`);
      }
      return authError(response, 401, 'Log in to WorkLite first.', { 'X-WorkLite-Auth': 'required' });
    }
    if (url.pathname === sessionPath) {
      return request.method === 'GET' ? send(response, 204) : authError(response, 405, 'Method not allowed.');
    }
    if (url.pathname === clientReleaseRoute) return serveClientRelease(request, response, clientReleasePath);
    proxy(request, response, webPort, session.controller.signal);
  }

  const server = createServer({
    cert: config.certificate, key: config.key, minVersion: 'TLSv1.2', headersTimeout: 10_000, requestTimeout: 30_000,
  }, (request, response) => {
    void handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else authError(response, 400, 'Invalid WorkLite request.');
    });
  });
  server.on('close', () => { for (const token of sessions.keys()) revoke(token); });
  return server;
}
