import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRemoteWeb } from './remote-web.mjs';

test('remote login allows three attempts per source IP in two hours', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-limit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const origin = 'https://relay.test';
  const server = createRemoteWeb({
    origin, host: 'relay.test', caddyExecutable: '/unused', username: 'operator', passwordHash: randomBytes(32),
    sessionFile: join(directory, 'sessions.json'), gatewayKeyStorePath: join(directory, 'keys.json'),
  }, 0);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const attempt = (ip) => new Promise((resolve, reject) => {
    request({
      port: server.address().port, host: '127.0.0.1', path: '/worklite/login', method: 'POST', agent: false,
      headers: { Host: 'relay.test', Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded', 'X-Real-IP': ip },
    }, (response) => {
      response.resume();
      response.on('end', () => resolve({ status: response.statusCode, retry: response.headers['retry-after'] }));
    }).on('error', reject).end('username=nobody');
  });

  for (let count = 0; count < 3; count++) assert.equal((await attempt('203.0.113.1')).status, 401);
  assert.deepEqual(await attempt('203.0.113.1'), { status: 429, retry: '7200' });
  assert.equal((await attempt('203.0.113.2')).status, 401);
  t.mock.timers.tick(2 * 60 * 60_000 - 1000);
  assert.equal((await attempt('203.0.113.1')).status, 429);
  t.mock.timers.tick(1000);
  assert.equal((await attempt('203.0.113.1')).status, 401);
});

test('remote entry serves only the home-screen manifest and its icons without a login', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-install-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const reached = [];
  const web = createHttpServer((incoming, outgoing) => { reached.push(incoming.url); outgoing.end(`web:${incoming.url}`); });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  t.after(() => new Promise((resolve) => { web.closeAllConnections(); web.close(resolve); }));
  const origin = 'https://relay.test';
  const server = createRemoteWeb({
    origin, host: 'relay.test', caddyExecutable: '/unused', username: 'operator', passwordHash: randomBytes(32),
    sessionFile: join(directory, 'sessions.json'), gatewayKeyStorePath: join(directory, 'keys.json'),
  }, web.address().port);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const fetchPath = (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    request({
      port: server.address().port, host: '127.0.0.1', path, method, agent: false,
      headers: { Host: 'relay.test', Origin: origin, ...headers },
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, location: response.headers.location, body }));
    }).on('error', reject).end();
  });

  for (const path of ['/manifest.webmanifest', '/brand/worklite-logo-180.png', '/brand/worklite-logo-192.png', '/brand/worklite-logo.png']) {
    assert.deepEqual(await fetchPath(path), { status: 200, location: undefined, body: `web:${path}` }, path);
  }
  reached.length = 0;
  const navigate = { 'Sec-Fetch-Mode': 'navigate' };
  assert.equal((await fetchPath('/chat', { headers: navigate })).status, 303);
  assert.equal((await fetchPath('/brand/worklite-logo-64.png')).status, 401);
  assert.equal((await fetchPath('/brand/worklite-desk.svg')).status, 401);
  assert.equal((await fetchPath('/brand/../manifest.webmanifest.map')).status, 401);
  assert.equal((await fetchPath('/Manifest.webmanifest')).status, 401);
  assert.equal((await fetchPath('/manifest.webmanifest', { method: 'POST' })).status, 401);
  assert.equal((await fetchPath('/api/conversations')).status, 401);
  assert.deepEqual(reached, []);
});
