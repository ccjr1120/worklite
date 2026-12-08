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
