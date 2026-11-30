import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { SubscriptionAccount, SubscriptionSignIn } from '@worklite/contracts';
import { createModelGateway } from '../../../../packages/model-gateway/src/index.ts';
import app from '../index.ts';
import { closeSubscriptionSignIns } from './accounts.ts';
import { closeSubscriptionTurns } from './responses.ts';
import { createSubscriptionProfile, subscriptionDirectory, writeSubscriptionProfile } from './store.ts';

const directory = mkdtempSync(join(tmpdir(), 'worklite-cli-gateway-test-'));
const home = join(directory, 'home');
const codexHome = join(home, '.codex');
const fixture = fileURLToPath(new URL('./fixtures/subscription-cli.mjs', import.meta.url));
const prefix = '/worklite/subscriptions';
let codexId: string;
let agyId: string;

beforeAll(() => {
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  mkdirSync(codexHome, { recursive: true });
  for (const command of ['codex', 'agy']) {
    copyFileSync(fixture, join(bin, command));
    chmodSync(join(bin, command), 0o700);
  }
  vi.stubEnv('PATH', bin + delimiter + process.env.PATH);
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEX_HOME', codexHome);
  vi.stubEnv('WORKLITE_AGY_BIN', join(bin, 'agy'));
  vi.stubEnv('WORKLITE_GATEWAY_DB_PATH', join(directory, 'gateway.db'));
});

afterAll(async () => {
  await Promise.all([closeSubscriptionSignIns(), closeSubscriptionTurns()]);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function post(path: string, body: unknown) {
  return app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-worklite-conversation-id': 'test-conversation' },
    body: JSON.stringify(body) });
}

async function signInState(id: string) {
  return (await app.request(`${prefix}/sign-in/${id}`)).json() as Promise<SubscriptionSignIn>;
}

it('connects the two official CLIs through isolated native sign-ins and lists their models', async () => {
  const blocked = await app.request(`${prefix}/accounts`, { headers: { origin: 'https://example.invalid' } });
  expect(blocked.status).toBe(403);
  expect((await post(`${prefix}/sign-in`, { provider: 'unsupported', method: 'cli' })).status).toBe(400);
  expect((await post(`${prefix}/sign-in`, { provider: 'codex', method: 'unsupported' })).status).toBe(400);
  const codex = await (await post(`${prefix}/sign-in`, { provider: 'codex', method: 'authorize' })).json() as SubscriptionSignIn;
  codexId = codex.id;
  await vi.waitFor(async () => expect(await signInState(codex.id)).toMatchObject({ state: 'done' }), { timeout: 5_000 });
  const agy = await (await post(`${prefix}/sign-in`, { provider: 'antigravity', method: 'authorize' })).json() as SubscriptionSignIn;
  agyId = agy.id;
  await vi.waitFor(async () => expect(await signInState(agy.id)).toMatchObject({ state: 'waiting', paste: 'code' }), { timeout: 5_000 });
  expect((await post(`${prefix}/sign-in/${agy.id}/code`, { value: 'terminal-fixture-code' })).status).toBe(204);
  await vi.waitFor(async () => expect(await signInState(agy.id)).toMatchObject({ state: 'done' }), { timeout: 5_000 });

  const accounts = await (await app.request(`${prefix}/accounts`)).json() as SubscriptionAccount[];
  expect(accounts).toEqual(expect.arrayContaining([
    { id: codex.id, provider: 'codex', label: 'codex@example.invalid', enabled: true, quota: [{ name: '5h', remaining: 86 }] },
    { id: agy.id, provider: 'antigravity', label: 'agy@example.invalid', enabled: true, quota: [] },
  ]));
  expect(await (await app.request('/worklite/providers')).json()).toMatchObject([
    { id: 'subscription-antigravity', name: 'antigravity', protocol: 'cli/responses', models: ['gemini-fixture'] },
    { id: 'subscription-codex', name: 'codex', protocol: 'cli/responses', models: ['gpt-fixture'] },
  ]);
  expect(await (await app.request('/v1/models')).json()).toMatchObject({ data: [
    { id: 'antigravity/gemini-fixture', owned_by: 'antigravity' },
    { id: 'codex/gpt-fixture', owned_by: 'codex' },
  ] });
  expect(await (await post('/worklite/providers/subscription-antigravity/discover-models', {})).json())
    .toEqual({ models: ['gemini-fixture'] });
  const reserved = await post('/worklite/providers', { name: 'antigravity', protocol: 'openai/chat', apiKey: 'test-key',
    baseURL: 'https://example.invalid/v1', models: ['other-model'] });
  expect(reserved.status).toBe(400);
  expect(await reserved.json()).toMatchObject({ message: 'The subscription provider is managed by WorkLite.' });
}, 12_000);

it.each([['codex', 'gpt-fixture'], ['antigravity', 'gemini-fixture']])('streams the %s CLI tool call and result through the WorkLite model client', async (provider, model) => {
  const fetch = globalThis.fetch;
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.pathname.endsWith('/v1/responses') ? app.request('/v1/responses', init) : fetch(input, init);
  });
  try {
    const client = createModelGateway();
    const request = {
      candidates: [{ provider: { id: `subscription-${provider}`, gatewayProviderName: provider, apiKey: 'worklite-gateway',
        adapter: 'openai' as const, operation: 'responses' as const }, model }],
      systemPrompt: 'Reply with the result of the caller tool.',
      messages: [{ role: 'user' as const, content: 'Use the echo tool.' }],
      builtinTools: [{ name: 'echo', description: 'Echo the argument.', inputSchema: { type: 'object' } }],
      skillScripts: [],
    };
    const initial = await client.generateAgentStep(request);
    expect(initial.toolCalls).toMatchObject([{ toolName: 'echo', input: { value: 'fixture' } }]);
    const call = initial.toolCalls[0];
    const onTextDelta = vi.fn();
    const response = await client.generateAgentStep({ ...request, onTextDelta,
      messages: [...request.messages, ...initial.responseMessages, { role: 'tool', content: [
        { type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName, output: { type: 'text', value: 'caller output' } },
      ] }] });
    expect(response.text).toBe('caller output');
    expect(onTextDelta).toHaveBeenCalledWith('caller output');
  } finally {
    mock.mockRestore();
  }
}, 10_000);

it('passes tool history to a fresh CLI turn when Chat adds a tool', async () => {
  const model = 'codex/gpt-fixture';
  const input = [{ role: 'user', content: 'Use the available tools.' }];
  const tool = { type: 'function', name: 'echo', parameters: { type: 'object' } };
  const load = await (await post('/v1/responses', { model, input, tools: [tool] })).json() as { output: Array<{ call_id: string }> };
  const history = [...input, load.output[0], { type: 'function_call_output', call_id: load.output[0].call_id, output: 'echo is loaded' }];
  const use = await (await post('/v1/responses', { model, input: history, tools: [{ ...tool, name: 'new_echo' }] })).json();
  expect(use).toMatchObject({ output: [{ name: 'new_echo', arguments: '{"value":"echo is loaded"}' }] });
  await closeSubscriptionTurns();
});

it('uses a second account after a pre-response quota error and rejects separate image and compaction requests', async () => {
  const id = await createSubscriptionProfile();
  await writeSubscriptionProfile({ id, provider: 'codex', label: 'limited@example.invalid', identity: 'limited', enabled: true,
    createdAt: 0, models: ['gpt-fixture'], quota: [] });
  const auth = join(subscriptionDirectory(id), 'auth');
  mkdirSync(auth);
  writeFileSync(join(auth, 'auth.json'), '{"fixtureQuota":true}');
  const model = 'codex/gpt-fixture';
  const response = await post('/v1/responses', { model, input: 'hello' });
  expect(await response.json()).toMatchObject({ model, output: [{ content: [{ text: 'Codex response' }] }] });
  expect((await post('/v1/responses/compact', { model, input: 'hello' })).status).toBe(400);
  expect((await post('/v1/images/generations', { model, prompt: 'hello' })).status).toBe(400);
  expect((await post(`${prefix}/accounts`, { id, action: 'remove' })).status).toBe(204);
  expect((await post(`${prefix}/accounts`, { id: agyId, action: 'disable' })).status).toBe(204);
  expect(await (await app.request('/v1/models')).json()).toMatchObject({ data: [{ id: model, owned_by: 'codex' }] });
  expect((await post(`${prefix}/accounts`, { id: codexId, action: 'disable' })).status).toBe(204);
  expect(await (await app.request('/v1/models')).json()).toEqual({ object: 'list', data: [] });
});

it.each(['request', 'notification'])('reports disabled Codex device auth from the CLI %s', async (failure) => {
  const marker = join(home, 'device-code-disabled');
  writeFileSync(marker, failure);
  try {
    const attempt = await (await post(`${prefix}/sign-in`, { provider: 'codex', method: 'authorize' })).json() as SubscriptionSignIn;
    await vi.waitFor(async () => expect(await signInState(attempt.id)).toMatchObject({
      state: 'failed', errorCode: 'deviceCodeDisabled',
    }));
  } finally {
    rmSync(marker);
  }
});

it.each(['codex', 'antigravity'])('asks for a host CLI login when %s has no cached account', async (provider) => {
  const attempt = await (await post(`${prefix}/sign-in`, { provider, method: 'cli' })).json() as SubscriptionSignIn;
  await vi.waitFor(async () => expect(await signInState(attempt.id)).toMatchObject({
    state: 'failed', errorCode: 'cliNotSignedIn',
  }));
});

it('runs requests with cached CLI logins and preserves the host credentials on removal', async () => {
  const codexAuth = join(codexHome, 'auth.json');
  const agyKeyring = join(home, 'agy-keyring');
  const credentials = { email: 'cli@example.invalid', tokens: { account_id: 'cli-workspace' } };
  writeFileSync(codexAuth, JSON.stringify(credentials));
  writeFileSync(agyKeyring, 'signed in');
  const accounts = await Promise.all(['codex', 'antigravity'].map(async (provider) => {
    const attempt = await (await post(`${prefix}/sign-in`, { provider, method: 'cli' })).json() as SubscriptionSignIn;
    await vi.waitFor(async () => expect(await signInState(attempt.id)).toEqual({ id: attempt.id, state: 'done' }));
    return attempt.id;
  }));
  expect(await (await app.request(`${prefix}/accounts`)).json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: accounts[0], provider: 'codex', label: credentials.email, enabled: true }),
    expect.objectContaining({ id: accounts[1], provider: 'antigravity', label: 'Antigravity CLI', enabled: true }),
  ]));

  const duplicate = await (await post(`${prefix}/sign-in`, { provider: 'codex', method: 'cli' })).json() as SubscriptionSignIn;
  await vi.waitFor(async () => expect(await signInState(duplicate.id)).toMatchObject({
    state: 'failed', error: 'This subscription account is already connected.',
  }));

  const codex = await post('/v1/responses', { model: 'codex/gpt-fixture', input: 'hello' });
  expect(await codex.json()).toMatchObject({ output: [{ content: [{ text: 'Codex response' }] }] });
  const agy = await post('/v1/responses', { model: 'antigravity/gemini-fixture', input: 'hello' });
  expect(await agy.json()).toMatchObject({ output: [{ content: [{ text: 'Antigravity response' }] }] });

  writeFileSync(codexAuth, JSON.stringify({ ...credentials, tokens: { account_id: 'other-workspace' } }));
  const changed = await post('/v1/responses', { model: 'codex/gpt-fixture', input: 'hello' });
  expect(changed.status).toBe(503);
  expect(await changed.json()).toMatchObject({
    error: { message: 'The Codex CLI signed-in account has changed. Reconnect it in WorkLite.' },
  });
  writeFileSync(codexAuth, JSON.stringify(credentials));
  await closeSubscriptionTurns();
  for (const id of accounts) expect((await post(`${prefix}/accounts`, { id, action: 'remove' })).status).toBe(204);
  expect(readFileSync(codexAuth, 'utf8')).toBe(JSON.stringify(credentials));
  expect(readFileSync(agyKeyring, 'utf8')).toBe('signed in');
});
