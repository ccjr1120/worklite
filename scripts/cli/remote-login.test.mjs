import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hash, readCredentials, writeCredentials } from '../remote-credentials.mjs';
import { createRemoteWeb, loadRemoteWebConfig } from '../remote-web.mjs';
import { clientReleaseRoute } from './client-release.mjs';

const entry = fileURLToPath(new URL('../worklite.mjs', import.meta.url));
const launcher = fileURLToPath(new URL('../wlc.mjs', import.meta.url));
const password = 'a-test-only-worklite-password';

async function cli(env, args, input = '', script = entry) {
  const child = spawn(process.execPath, [script, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(input);
  let out = '', err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const [code] = await once(child, 'close');
  return { code, out, err };
}

function browser(origin, certificate, path, { headers, method, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(origin + path, { ca: certificate, headers, method, agent: false }, async (response) => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() });
      } catch (error) { reject(error); }
    });
    request.on('error', reject);
    request.end(body);
  });
}

test('remote Web and the installed CLI authenticate over HTTPS before reaching WorkLite', { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-remote-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'remote-web.json');
  const certificatePath = join(directory, 'cert.pem');
  const releasePath = join(directory, 'client-release.json');
  await writeFile(join(directory, 'openssl.cnf'), `[req]
distinguished_name=subject
x509_extensions=extensions
[subject]
[extensions]
subjectAltName=IP:127.0.0.1
basicConstraints=critical,CA:TRUE
`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-config', join(directory, 'openssl.cnf'), '-keyout', join(directory, 'key.pem'), '-out', certificatePath], { stdio: 'ignore' });
  await writeFile(configPath, JSON.stringify({
    origin: 'https://127.0.0.1', listenHost: '127.0.0.1', username: 'operator',
    passwordFile: 'password', certificateFile: 'cert.pem', keyFile: 'key.pem',
  }));
  await writeFile(join(directory, 'password'), `${password}\n`, { mode: 0o600 });
  const config = loadRemoteWebConfig(configPath);
  const keysPath = '/api/gateway/api-keys';
  const calls = [];
  let closeEventStream;
  const eventStreamClosed = new Promise((resolve) => { closeEventStream = resolve; });
  const upstream = createServer(async (request, response) => {
    const { method, url, headers } = request;
    calls.push({ method, url, cookie: headers.cookie, authorization: headers.authorization, key: headers['x-api-key'], surface: headers['x-worklite-surface'] });
    if (url === keysPath || url.startsWith(keysPath + '/')) {
      assert.equal(headers.origin, undefined);
      const keys = readCredentials(config.gatewayKeyStorePath) ?? [];
      if (method === 'GET') return response.end(JSON.stringify(keys.map(({ id, name }) => ({ id, name }))));
      if (method === 'DELETE') {
        const id = url.slice(keysPath.length + 1);
        writeCredentials(config.gatewayKeyStorePath, keys.filter((entry) => entry.id !== id));
        return response.writeHead(204).end();
      }
      const { name } = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString());
      if (!name.trim()) return response.writeHead(400).end();
      const id = randomUUID();
      const key = 'wlg_' + randomBytes(32).toString('hex');
      writeCredentials(config.gatewayKeyStorePath, [...keys, { id, name, digest: hash(key).toString('hex') }]);
      return response.writeHead(201, { 'Cache-Control': 'no-store' }).end(JSON.stringify({ id, name, key }));
    }
    if (url === '/api/health') return response.end('{"status":"ok"}');
    if (url === '/api/gateway/v1/models') return response.end('{"data":[{"id":"test/model"}]}');
    if (url === '/api/gateway/v1/chat/completions') {
      const body = Buffer.concat(await Array.fromAsync(request)).toString();
      return response.end(body);
    }
    if (url === '/api/conversations') return response.end('{"id":"conv_remote","channel":"cli"}');
    if (url === '/api/conversations/conv_remote/messages') {
      assert.equal((await Array.fromAsync(request)).map(String).join(''), '{"text":"Hello from CLI"}');
      return response.writeHead(202).end();
    }
    if (url === '/api/conversations/conv_remote/events?after=0') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const message = { id: 'msg_remote', conversationId: 'conv_remote', kind: 'note', sequence: 1, payload: { text: 'Reply from remote' } };
      return response.end(`data: ${JSON.stringify({ type: 'message', message })}\n\ndata: {"type":"busy","busy":false}\n\n`);
    }
    if (url === '/api/open-events') {
      response.on('close', closeEventStream);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(': connected\n\n');
      return;
    }
    response.end('WorkLite preview');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => {
    upstream.closeAllConnections();
    return new Promise((resolve) => upstream.close(resolve));
  });
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const origin = `https://127.0.0.1:${port}`;
  Object.assign(config, { origin, host: new URL(origin).host });
  let remote;
  async function startRemote() {
    remote = createRemoteWeb(config, upstream.address().port, releasePath);
    remote.listen(port, '127.0.0.1');
    await once(remote, 'listening');
  }
  async function stopRemote() {
    if (!remote?.listening) return;
    remote.closeAllConnections();
    await new Promise((resolve) => remote.close(resolve));
  }
  t.after(stopRemote);
  await startRemote();
  const web = (path, options) => browser(origin, config.certificate, path, options);
  const form = (fields, sender = origin) => ({
    method: 'POST', body: new URLSearchParams({ username: 'operator', ...fields }).toString(),
    headers: { Origin: sender, 'Content-Type': 'application/x-www-form-urlencoded' },
  });

  assert.equal((await web('/api/health')).status, 401);
  assert.equal((await web(clientReleaseRoute, { method: 'HEAD' })).status, 401);
  assert.equal(calls.length, 0);
  const initialPage = await web('/architecture', { headers: { Accept: 'text/html' } });
  assert.equal(initialPage.headers.location, '/worklite/login?next=%2Farchitecture');
  assert.match((await web(initialPage.headers.location)).body, /登录 WorkLite/);
  assert.equal((await web('/worklite/login', form({ password }, 'https://other.example'))).status, 403);
  assert.equal((await web('/worklite/login', form({ password: 'incorrect' }))).status, 401);
  assert.equal((await web('/worklite/login', form({ username: 'worklite', password }))).status, 401);

  const loggedIn = await web('/worklite/login', form({ password, next: '/architecture' }));
  assert.equal(loggedIn.headers.location, '/architecture');
  const [cookie] = loggedIn.headers['set-cookie'];
  assert.match(cookie, /^__Host-worklite=[a-f0-9]{64}; Path=\/; Max-Age=34560000; HttpOnly; Secure; SameSite=Strict$/);
  const headers = { Cookie: cookie.split(';')[0] };
  assert.equal((await web('/architecture', { headers })).body, 'WorkLite preview');
  assert.equal((await web('/worklite/session', { headers })).status, 204);
  assert.equal((await web('/api/settings', { headers, method: 'PATCH' })).status, 403);
  const events = httpsRequest(`${origin}/api/open-events`, { ca: config.certificate, headers });
  events.end();
  const [eventResponse] = await once(events, 'response');
  assert.equal(eventResponse.statusCode, 200);
  eventResponse.resume();
  const browserLogout = await web('/worklite/logout', { method: 'POST', headers: { ...headers, Origin: origin } });
  assert.equal(browserLogout.headers.location, '/worklite/login');
  await eventStreamClosed;
  assert.equal((await web('/api/health', { headers })).status, 401);

  const env = { ...process.env, WORKLITE_CLI_HOME: directory, WORKLITE_API_URL: '', NODE_EXTRA_CA_CERTS: certificatePath };
  const login = await cli(env, ['login', origin, '--username', 'operator'], `${password}\n`);
  assert.equal(login.code, 0, login.err);
  const sessionPath = join(directory, 'remote-session.json');
  assert.equal((await stat(sessionPath)).mode & 0o777, 0o600);
  const { token } = JSON.parse(await readFile(sessionPath, 'utf8'));
  const chat = await cli(env, ['chat', '-p', 'Hello from CLI']);
  assert.equal(chat.code, 0, chat.err);
  assert.match(chat.out, /Reply from remote/);
  assert.equal((await cli(env, ['status'])).code, 0);
  assert.equal((await web('/api/health', { headers })).status, 401);

  const modelsPath = '/api/gateway/v1/models';
  const admin = { Authorization: `Bearer ${token}`, Origin: origin };
  const generate = (extraHeaders, name = 'External project') => web(keysPath, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...extraHeaders }, body: JSON.stringify({ name }),
  });
  assert.equal((await web(modelsPath)).status, 401);
  assert.equal((await web(modelsPath, { headers: admin })).status, 401);
  assert.equal((await web('/api/gateway/../gateway/V1/models/', { headers: admin })).status, 401);
  assert.equal((await generate({ Origin: origin })).status, 401);
  assert.equal((await generate({ Authorization: admin.Authorization })).status, 403);
  assert.equal((await generate({ ...admin, Origin: 'https://other.example' })).status, 403);
  assert.equal((await generate(admin, ' ')).status, 400);

  const webLogin = await web('/worklite/login', form({ password }));
  const browserHeaders = { Cookie: webLogin.headers['set-cookie'][0].split(';')[0] };
  assert.equal((await web(modelsPath, { headers: browserHeaders })).status, 401);

  const created = await generate({ ...browserHeaders, Origin: origin });
  assert.equal(created.status, 201);
  assert.equal(created.headers['cache-control'], 'private, no-store');
  const { id, name, key } = JSON.parse(created.body);
  assert.match(key, /^wlg_[a-f0-9]{64}$/);
  const modelAuth = { Authorization: `Bearer ${key}` };
  assert.deepEqual(JSON.parse((await web(keysPath, { headers: admin })).body), [{ id, name }]);
  assert.equal((await web(keysPath, { headers: modelAuth })).status, 401);
  assert.equal((await web('/api/gateway/providers', { headers: modelAuth })).status, 401);
  assert.equal((await generate({ ...modelAuth, Origin: origin })).status, 401);
  assert.equal((await web(`${keysPath}/${id}`, { method: 'DELETE', headers: { ...modelAuth, Origin: origin } })).status, 401);
  assert.equal((await web('/api/gateway/v1/unknown', { headers: modelAuth })).status, 404);
  assert.deepEqual(JSON.parse((await web(modelsPath, { headers: modelAuth })).body), { data: [{ id: 'test/model' }] });
  const completion = await web('/api/gateway/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-api-key': key, 'X-WorkLite-Surface': 'chat', 'Content-Type': 'application/json' },
    body: '{"model":"test/model"}',
  });
  assert.equal(completion.status, 200);
  assert.equal(JSON.parse(completion.body).model, 'test/model');
  assert.equal(calls.at(-1).surface, 'external');
  assert.equal((await stat(config.gatewayKeyStorePath)).mode & 0o777, 0o600);
  assert.equal((await stat(config.sessionFile)).mode & 0o777, 0o600);
  assert.ok(!(await readFile(config.gatewayKeyStorePath, 'utf8')).includes(key));
  const sessionFile = await readFile(config.sessionFile, 'utf8');
  assert.ok(!sessionFile.includes(token));
  assert.ok(!sessionFile.includes(browserHeaders.Cookie.split('=')[1]));
  assert.ok(JSON.parse(sessionFile).entries.every((entry) => /^[a-f0-9]{64}$/.test(entry)));

  await stopRemote();
  await startRemote();
  assert.equal((await cli(env, ['status'])).code, 0);
  const restoredBrowser = await web('/worklite/session', { headers: browserHeaders });
  assert.equal(restoredBrowser.status, 204);
  assert.match(restoredBrowser.headers['set-cookie'][0], /Max-Age=34560000/);
  assert.equal((await web('/worklite/session', { headers })).status, 401);
  assert.equal((await web(modelsPath, { headers: modelAuth })).status, 200);
  assert.equal((await web(`${keysPath}/${id}`, { method: 'DELETE', headers: admin })).status, 204);
  assert.equal((await web(modelsPath, { headers: modelAuth })).status, 401);
  assert.deepEqual(JSON.parse((await web(keysPath, { headers: admin })).body), []);
  assert.ok(calls.some((call) => call.method === 'POST' && call.url === keysPath));
  assert.ok(calls.some((call) => call.method === 'DELETE' && call.url === `${keysPath}/${id}`));
  await t.test('wlc installs only a changed client version before running it', async () => {
    const bin = join(directory, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'pnpm'), `#!/bin/sh
set -eu
mkdir -p apps/cli/node_modules/bun/bin
touch apps/cli/node_modules/bun/bin/bun.exe
printf 'installed\\n' >> "$WORKLITE_INSTALL_LOG"
`, { mode: 0o700 });
    const installLog = join(directory, 'installed');
    const wlcEnv = { ...env, PATH: `${bin}:${env.PATH}`, WORKLITE_INSTALL_LOG: installLog, WORKLITE_SERVER: origin };
    const makeRelease = (text) => JSON.stringify({
      'package.json': '{}',
      'pnpm-lock.yaml': '',
      'pnpm-workspace.yaml': '',
      'apps/cli/package.json': '{}',
      'apps/cli/src/main.mjs': '',
      'scripts/worklite-chat.mjs': '',
      'scripts/worklite.mjs': `console.log(${JSON.stringify(text)})`,
    });
    await writeFile(releasePath, makeRelease('client v1'));
    for (let i = 0; i < 2; i++) {
      const reuse = await cli(wlcEnv, [], '', launcher);
      assert.equal(reuse.code, 0, reuse.err);
      assert.equal(reuse.out.trim(), 'client v1');
    }
    assert.equal(await readFile(installLog, 'utf8'), 'installed\n');
    await writeFile(releasePath, makeRelease('client v2'));
    const update = await cli(wlcEnv, [], '', launcher);
    assert.equal(update.code, 0, update.err);
    assert.equal(update.out.trim(), 'client v2');
    assert.equal(await readFile(installLog, 'utf8'), 'installed\ninstalled\n');
    await writeFile(releasePath, JSON.stringify({ ...JSON.parse(makeRelease('invalid')), '../escape': '' }));
    const refused = await cli(wlcEnv, [], '', launcher);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /invalid client release/);
    assert.equal(await readFile(installLog, 'utf8'), 'installed\ninstalled\n');
  });
  assert.ok(calls.every((call) => call.authorization === undefined && call.cookie === undefined && call.key === undefined));
  const independent = JSON.parse((await generate(admin, 'Independent key')).body);
  assert.equal((await cli(env, ['logout'])).code, 0);
  await stopRemote();
  await startRemote();
  assert.equal((await web('/api/health', { headers: { Authorization: `Bearer ${token}` } })).status, 401);
  await assert.rejects(stat(sessionPath), { code: 'ENOENT' });
  assert.equal((await web(modelsPath, { headers: modelAuth })).status, 401);
  assert.equal((await web('/worklite/session', { headers: browserHeaders })).status, 204);

  await stopRemote();
  await writeFile(join(directory, 'password'), 'rotated password');
  Object.assign(config, { passwordHash: loadRemoteWebConfig(configPath).passwordHash });
  await startRemote();
  assert.equal((await web('/worklite/session', { headers: browserHeaders })).status, 401);
  assert.equal((await web(modelsPath, { headers: { Authorization: `Bearer ${independent.key}` } })).status, 200);
});
