import { expect, it, vi } from 'vitest';
import type { ModelProviderView } from '@worklite/contracts';
import { GatewayService } from './gateway.service';

function serviceWith(providers: Array<Pick<ModelProviderView, 'name' | 'status' | 'protocol' | 'models'>>): GatewayService {
  const service = new GatewayService();
  vi.spyOn(service, 'providers').mockResolvedValue(providers as ModelProviderView[]);
  return service;
}

it('returns provider/model ids only for connected providers', async () => {
  const service = serviceWith([
    { name: 'a', status: 'connected', protocol: 'responses', models: ['m1'] },
    { name: 'b', status: 'unconfigured', protocol: 'responses', models: ['m2'] },
    { name: 'c', status: 'invalid', protocol: 'messages', models: ['m3'] },
  ] as never);
  await expect(service.agentModelIds()).resolves.toEqual(['a/m1']);
});

it('excludes typesafe/systemone providers even when connected', async () => {
  const service = serviceWith([
    { name: 'sys', status: 'connected', protocol: 'typesafe/systemone', models: ['x'] },
    { name: 'a', status: 'connected', protocol: 'messages', models: ['m1'] },
  ] as never);
  await expect(service.agentModelIds()).resolves.toEqual(['a/m1']);
});

it('expands multiple providers and models in original order', async () => {
  const service = serviceWith([
    { name: 'z', status: 'connected', protocol: 'responses', models: ['b', 'a'] },
    { name: 'y', status: 'connected', protocol: 'chat/completions', models: ['c'] },
    { name: 'x', status: 'connected', protocol: 'messages', models: [] },
  ] as never);
  await expect(service.agentModelIds()).resolves.toEqual(['z/b', 'z/a', 'y/c']);
});

it('returns an empty list for no providers or no connected providers', async () => {
  await expect(serviceWith([]).agentModelIds()).resolves.toEqual([]);
  await expect(serviceWith([
    { name: 'a', status: 'invalid', protocol: 'responses', models: ['m'] },
    { name: 's', status: 'connected', protocol: 'typesafe/systemone', models: ['m'] },
  ] as never).agentModelIds()).resolves.toEqual([]);
});

function systemOneService(protocol: string) {
  const service = serviceWith([{ id: 'prov_1', name: 'jev', status: 'connected', protocol, models: ['jev-latest'] }] as never);
  vi.spyOn(service as never, 'ensureGatewayForDiscovery').mockResolvedValue(undefined as never);
  return service;
}

it('sends a System One request through the provider and returns the answers', async () => {
  const fetchMock = vi.fn(async () => Response.json({ answers: { q: { type: 'noul', noul: 0.9 } } }));
  vi.stubGlobal('fetch', fetchMock);
  try {
    const answers = await systemOneService('typesafe/systemone').systemOne('jev/jev-latest', { state: 's', questions: { q: { type: 'noul' } } }, 'conv_1');
    expect(answers).toEqual({ q: { type: 'noul', noul: 0.9 } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/worklite\/proxy\/systemone$/);
    expect(init.headers).toMatchObject({ 'x-worklite-provider-id': 'prov_1', 'x-worklite-conversation-id': 'conv_1' });
    expect(JSON.parse(init.body as string)).toEqual({ state: 's', questions: { q: { type: 'noul' } }, model: 'jev-latest' });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('rejects a provider that is not System One, and treats a failed response as an error', async () => {
  await expect(systemOneService('anthropic/messages').systemOne('jev/jev-latest', { state: 's', questions: {} }, 'c')).rejects.toThrow('不可用于 System One');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ message: 'upstream down' }, { status: 502 })));
  try {
    await expect(systemOneService('typesafe/systemone').systemOne('jev/jev-latest', { state: 's', questions: {} }, 'c')).rejects.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});
