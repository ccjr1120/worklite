import { afterEach, expect, it, vi } from 'vitest';
import { createModelGateway, type GatewayToolDefinition } from './index';

const progress: GatewayToolDefinition = { name: 'read_progress', description: 'Read progress.', inputSchema: { type: 'object', additionalProperties: false, required: ['taskId'], properties: { taskId: { type: 'string' } } } };
afterEach(() => vi.unstubAllGlobals());

it('marks both Anthropic cache breakpoints with the requested one-hour lifetime', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }));
  await createModelGateway().generateAgentStep({
    candidates: [{ provider: { id: 'p', adapter: 'anthropic', operation: 'messages', apiKey: 'key' }, model: 'model' }],
    systemPrompt: 'You are Chat.', messages: [{ role: 'user', content: 'Wait for the task.' }], skillScripts: [], builtinTools: [progress], promptCacheTtl: '1h',
  }).catch(() => undefined);
  expect(JSON.stringify(bodies[0]?.system)).toContain('"ttl":"1h"');
  expect(JSON.stringify(bodies[0]?.messages)).toContain('"ttl":"1h"');
});
