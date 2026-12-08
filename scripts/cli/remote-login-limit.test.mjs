import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRemoteWeb } from '../remote-web.mjs';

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
