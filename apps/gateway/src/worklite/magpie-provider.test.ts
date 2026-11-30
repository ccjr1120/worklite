import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import app from '../index.ts';
import { forwardToMagpie, invalidateMagpieModels, magpieJson, magpieModels } from '../magpie.ts';
import { prepareGatewayDatabase } from './provider-registry.ts';

vi.mock('../magpie.ts', async (original) => ({
  ...await original<typeof import('../magpie.ts')>(),
  forwardToMagpie: vi.fn(),
  magpieJson: vi.fn(),
  magpieModels: vi.fn(),
  invalidateMagpieModels: vi.fn(),
}));

const directory = mkdtempSync(join(tmpdir(), 'worklite-managed-magpie-'));

function post(path: string, body: unknown) {
  return app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

beforeAll(() => {
  vi.stubEnv('WORKLITE_GATEWAY_DB_PATH', join(directory, 'gateway.db'));
  prepareGatewayDatabase();
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it('exposes models automatically and routes requests via the managed provider', async () => {
  vi.mocked(magpieModels).mockResolvedValueOnce([]).mockResolvedValue(['codex/gpt-test']);
  expect(await (await app.request('/worklite/providers')).json()).toEqual([]);
  expect((await post('/worklite/providers', { name: 'magpie', protocol: 'magpie/responses', baseURL: 'http://127.0.0.1:3425/v1', models: [] })).status).toBe(400);
  const providers = await (await app.request('/worklite/providers')).json();
  expect(providers).toEqual([expect.objectContaining({ name: 'magpie', status: 'connected', apiKey: '', baseURL: '', models: ['codex/gpt-test'] })]);

  vi.mocked(forwardToMagpie).mockResolvedValueOnce(new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  }));
  const response = await post('/v1/responses', { model: 'magpie/codex/gpt-test', input: 'hello', stream: true });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('"delta":"ok"');
  expect(forwardToMagpie).toHaveBeenCalledWith(expect.objectContaining({ name: 'magpie' }), 'responses', 'codex/gpt-test',
    expect.objectContaining({ input: 'hello', stream: true }), expect.any(Headers), expect.any(AbortSignal), '', undefined);
});

it('delegates sign-in, quota and account changes to Magpie and refreshes models', async () => {
  const account = { pin: 'codex/fixture', provider: 'codex', kind: 'account', label: 'fixture', user: 'fixture@example.invalid', on: true };
  vi.mocked(magpieJson).mockImplementation(async (path) => {
    if (path === '/v1/magpie/accounts') return { data: [account] };
    if (path === '/v1/magpie/quotas') return { data: [{ provider: 'codex', user: account.user, windows: [{ name: 'Week', remaining: 70 }] }] };
    if (path === '/v1/magpie/admin/signin') return { id: 'test-session', state: 'waiting', url: 'https://auth.openai.com/', code: 'fixture' };
    if (path === '/v1/magpie/admin/signin/test-session') return { id: 'test-session', state: 'done' };
  });
  const browser = await app.request('/worklite/magpie/accounts', { headers: { origin: 'https://example.invalid' } });
  expect(browser.status).toBe(403);
  const start = await post('/worklite/magpie/sign-in', { provider: 'codex' });
  expect(await start.json()).toMatchObject({ state: 'waiting', url: 'https://auth.openai.com/' });
  expect(magpieJson).toHaveBeenCalledWith('/v1/magpie/admin/signin', { agent: 'codex', linkOnly: true });
  const done = await app.request('/worklite/magpie/sign-in/test-session');
  expect(await done.json()).toMatchObject({ state: 'done' });
  const listed = await app.request('/worklite/magpie/accounts');
  expect(await listed.json()).toEqual([{ id: account.pin, provider: 'codex', label: 'fixture', enabled: true, quota: [{ name: 'Week', remaining: 70 }] }]);
  expect((await post('/worklite/magpie/accounts', { id: account.pin, action: 'disable' })).status).toBe(204);
  expect(magpieJson).toHaveBeenCalledWith('/v1/magpie/admin/login/off', { agent: 'codex', user: account.user });
  expect(invalidateMagpieModels).toHaveBeenCalledTimes(2);
});
