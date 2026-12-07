import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request } from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GatewayKeysService } from './gateway-keys.service';
import { GatewayController } from './gateway.controller';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'worklite-gateway-keys-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function request(origin: string): Request {
  const headers: Record<string, string> = { host: '127.0.0.1:23391', origin };
  return { socket: { remoteAddress: '127.0.0.1' }, get: (name: string) => headers[name] } as Request;
}

it('manages keys from local Web and writes only digests to the remote key store', async () => {
  const controller = new GatewayController({} as never, new GatewayKeysService(), {} as never);
  const local = request('http://127.0.0.1:23390');
  await expect(controller.gatewayKeys(local)).resolves.toEqual([]);
  expect(() => controller.generateGatewayKey(local, { name: ' ' })).toThrow('API Key 名称');

  const [{ key, ...first }, { key: secondKey, ...second }] = await Promise.all([
    controller.generateGatewayKey(local, { name: ' Local client ' }),
    controller.generateGatewayKey(local, { name: 'Second client' }),
  ]);
  expect(first.name).toBe('Local client');
  expect(key).toMatch(/^wlg_[a-f0-9]{64}$/);
  expect(secondKey).not.toBe(key);
  await expect(controller.gatewayKeys(local)).resolves.toEqual([first, second]);
  const file = join(home, '.worklite', 'remote-gateway-keys.json');
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([
    { ...first, digest: createHash('sha256').update(key).digest('hex') },
    { ...second, digest: createHash('sha256').update(secondKey).digest('hex') },
  ]);
  await controller.revokeGatewayKey(local, first.id);
  await expect(new GatewayKeysService().list()).resolves.toEqual([second]);
});

it('rejects key management requests from a non-local origin', () => {
  const controller = new GatewayController({} as never, new GatewayKeysService(), {} as never);
  const crossSite = request('https://other.example');
  expect(() => controller.gatewayKeys(crossSite)).toThrow('请通过 WorkLite');
  expect(() => controller.generateGatewayKey(crossSite, { name: 'client' })).toThrow('请通过 WorkLite');
  expect(() => controller.revokeGatewayKey(crossSite, 'id')).toThrow('请通过 WorkLite');
});
