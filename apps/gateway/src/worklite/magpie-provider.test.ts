import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import app from '../index.ts';
import { prepareGatewayDatabase, requestLogs } from './provider-registry.ts';

const directory = mkdtempSync(join(tmpdir(), 'worklite-magpie-provider-'));
const baseURL = 'http://127.0.0.1:3425/v1';
const config = { name: 'subscription', protocol: 'magpie/responses', baseURL, apiKey: 'test-gateway-key' };

const post = (path: string, body: unknown, headers = {}) => app.request(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

beforeAll(() => {
  vi.stubEnv('WORKLITE_GATEWAY_DB_PATH', join(directory, 'gateway.db'));
  vi.stubEnv('SECRET_ENCRYPTION_KEY', 'magpie-provider-test');
  prepareGatewayDatabase();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it('discovers subscription models and forwards Responses, compaction and images to Magpie', async () => {
  const upstream = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const path = new URL(url).pathname;
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-gateway-key');
    if (path === '/v1/models') {
      expect(new URL(url).searchParams.get('kind')).toBe('all');
      return Response.json({ data: [
        { id: 'codex/gpt-test' },
        { id: 'claude/sonnet-test' },
        { id: 'codex/gpt-image-test', kind: 'image' },
        { id: 'vendor/video-test', kind: 'video' },
      ] });
    }
    if (path === '/v1/responses') {
      expect(new Headers(init?.headers).get('x-magpie-session')).toBe('conversation-test');
      return new Response('data: {"type":"response.output_text.delta","delta":"hello"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (path === '/v1/responses/compact') return Response.json({ output: [{ type: 'compaction', encrypted_content: 'fixture' }] });
    return Response.json({ data: [{ b64_json: 'fixture' }] });
  });
  vi.stubGlobal('fetch', upstream);

  const discovered = await post('/worklite/discover-models', config);
  expect(discovered.status).toBe(200);
  const { models } = await discovered.json() as { models: string[] };
  expect(models).toEqual(['codex/gpt-test', 'claude/sonnet-test', 'codex/gpt-image-test']);
  const created = await post('/worklite/providers', { ...config, apiKey: '', models });
  expect(created.status).toBe(201);
  const provider = await created.json() as { id: string; status: string };
  expect(provider.status).toBe('unconfigured');
  const providerPath = `/worklite/providers/${provider.id}`;
  expect((await post(`${providerPath}/discover-models`, {})).status).toBe(502);
  const configured = await app.request(providerPath, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: config.apiKey }),
  });
  expect(await configured.json()).toMatchObject({ id: provider.id, status: 'connected' });

  const response = await post('/v1/responses', {
    model: 'subscription/codex/gpt-test', input: 'hello', stream: true, service_tier: 'fast',
  }, { 'x-worklite-conversation-id': 'conversation-test', 'x-worklite-log-id': 'subscription-stream' });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  expect(await response.text()).toContain('"delta":"hello"');
  expect(JSON.parse(String(upstream.mock.calls[1]?.[1]?.body))).toMatchObject({
    model: 'codex/gpt-test', input: 'hello', stream: true, service_tier: 'priority',
  });

  const compact = await post('/worklite/proxy/responses/compact', {
    model: 'claude/sonnet-test', input: 'hello',
  }, { 'x-worklite-provider-id': provider.id });
  expect(await compact.json()).toEqual({ output: [{ type: 'compaction', encrypted_content: 'fixture' }] });
  expect(upstream.mock.calls[2]?.[0]).toBe(baseURL + '/responses/compact');
  expect(JSON.parse(String(upstream.mock.calls[2]?.[1]?.body)).model).toBe('claude/sonnet-test');

  const image = await post('/v1/images/generations', { model: 'subscription/codex/gpt-image-test', prompt: 'a tree' });
  expect(await image.json()).toEqual({ data: [{ b64_json: 'fixture' }] });
  expect(upstream.mock.calls[3]?.[0]).toBe(baseURL + '/images/generations');
  expect(JSON.parse(String(upstream.mock.calls[3]?.[1]?.body)).model).toBe('codex/gpt-image-test');

  await vi.waitFor(() => expect(requestLogs({ provider: 'subscription' }).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'subscription-stream', model: 'codex/gpt-test', status: 200 }),
  ])));
});
