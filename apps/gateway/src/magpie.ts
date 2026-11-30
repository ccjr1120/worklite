import { execFile, spawn, type ChildProcess, type ExecFileException } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MAGPIE_SUBSCRIPTION_PROVIDERS } from '@worklite/contracts';
import { magpieVersion, prepareMagpie } from '../../../scripts/magpie-binary.mjs';
import type { GatewayProvider, GatewayProviderProtocol } from './worklite/provider-registry.ts';

const providerWrites = new Map<string, { config: string; ready: Promise<void> }>();
let runtime: {
  url: string;
  adminKey: string;
  child: ChildProcess;
  stopped: Promise<void>;
  models?: { expiresAt: number; promise: Promise<string[]> };
} | undefined;

const providerPrefix = 'worklite-';

const providerId = (id: string): string => `${providerPrefix}${createHash('sha256').update(id).digest('hex').slice(0, 24)}`;
const MAGPIE_PROTOCOL = {
  'openai/chat': 'chat',
  'openai/responses': 'responses',
  'anthropic/messages': 'anthropic',
  'typesafe/systemone': 'decide',
} as const;
const CODEX_HEADERS = [
  'openai-beta', 'session-id', 'thread-id', 'x-client-request-id', 'x-codex-turn-state',
  'x-codex-turn-metadata', 'x-codex-window-id', 'x-codex-parent-thread-id',
  'x-codex-beta-features', 'x-codex-routing-hint', 'x-openai-subagent', 'x-openai-memgen-request',
  'x-openai-internal-codex-responses-lite', 'x-oai-attestation',
];

function loopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const address = listener.address();
      listener.close((error) => {
        if (error || !address || typeof address === 'string') reject(error ?? new Error('Could not reserve a port for Magpie.'));
        else resolve(address.port);
      });
    });
  });
}

function command(binary: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { env, timeout: 10_000 }, (error: ExecFileException | null, stdout) => {
      if (error) reject(new Error(`Magpie setup failed (${args.slice(0, 2).join(' ')}).`));
      else resolve(stdout.trim());
    });
  });
}

export async function magpieHealthy(): Promise<boolean> {
  if (!runtime) return false;
  try {
    const response = await fetch(`${runtime.url}/api/hello`, { signal: AbortSignal.timeout(500) });
    if (!response.ok) return false;
    const identity = await response.json() as { name?: string; version?: string };
    return identity.name === 'magpie' && identity.version === magpieVersion;
  } catch {
    return false;
  }
}

export async function startMagpie(directory: string, onExit: () => void): Promise<void> {
  const binary = await prepareMagpie();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const address = `127.0.0.1:${await loopbackPort()}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_CONFIG_HOME: join(directory, 'config'),
    XDG_CACHE_HOME: join(directory, 'cache'),
    XDG_DATA_HOME: join(directory, 'data'),
    XDG_STATE_HOME: join(directory, 'state'),
    MAGPIE_ADDR: address,
    MAGPIE_DRAIN: '7s',
  };
  delete env.MAGPIE_NO_ACCOUNTS;
  if (process.env.WORKLITE_PREFLIGHT === '1') env.MAGPIE_NO_ACCOUNTS = '1';
  const keyId = async () => (await command(binary, env, 'gateway-key', 'list'))
    .split('\n').map((line) => line.trim().split(/\s+/)).find(([, name]) => name === 'WorkLite')?.[0];
  const existing = await keyId();
  const adminKey = existing
    ? await command(binary, env, 'gateway-key', 'rotate', existing)
    : await command(binary, env, 'gateway-key', 'add', 'WorkLite');
  const id = existing ?? await keyId();
  if (!id || !adminKey) throw new Error('Magpie did not create a management key.');
  await command(binary, env, 'gateway-key', 'admin', id, 'local');

  const child = spawn(binary, ['serve'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  const stopped = new Promise<void>((resolve) => child.once('close', resolve));
  runtime = { url: `http://${address}`, adminKey, child, stopped };
  child.once('error', onExit);
  child.once('exit', onExit);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) break;
    if (await magpieHealthy()) return;
    await delay(100);
  }
  await stopMagpie();
  throw new Error('Magpie did not become ready.');
}

export async function stopMagpie(): Promise<void> {
  const current = runtime;
  runtime = undefined;
  providerWrites.clear();
  if (!current) return;
  current.child.kill('SIGTERM');
  const timer = setTimeout(() => current.child.kill('SIGKILL'), 8_000);
  timer.unref();
  try { await current.stopped; }
  finally { clearTimeout(timer); }
}

export class MagpieError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function magpieJson<T>(path: string, body?: Record<string, unknown>): Promise<T> {
  const current = runtime;
  if (!current) return Promise.reject(new MagpieError(503, 'Magpie is unavailable.'));
  const content = body === undefined ? undefined : JSON.stringify(body);
  const headers = { authorization: `Bearer ${current.adminKey}`,
    ...(content === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(content) }) };
  // Native management requests use node:http because Magpie rejects Sec-Fetch-Mode.
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, current.url), {
      method: content === undefined ? 'GET' : 'POST', headers, signal: AbortSignal.timeout(15_000),
    }, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { raw += chunk; });
      response.once('error', reject);
      response.once('end', () => {
        const status = response.statusCode ?? 502;
        if (status >= 200 && status < 300) {
          try { resolve((raw ? JSON.parse(raw) : undefined) as T); }
          catch { reject(new MagpieError(502, 'Magpie returned an invalid response.')); }
        } else {
          let message = `Magpie returned HTTP ${status}.`;
          try {
            const data = JSON.parse(raw) as { error?: unknown };
            if (typeof data?.error === 'string') message = data.error;
          } catch { /* Retain the status if Magpie did not send a JSON error. */ }
          reject(new MagpieError(status, message));
        }
      });
    });
    req.once('error', reject);
    req.end(content);
  });
}

export function invalidateMagpieModels(): void {
  if (runtime) runtime.models = undefined;
}

export async function magpieModels(): Promise<string[]> {
  const current = runtime;
  if (!current) return [];
  if (current.models && Date.now() < current.models.expiresAt) return current.models.promise;
  const promise = magpieJson<{ data: Array<{ id: string; kind?: string }> }>('/v1/models?kind=all')
    .then(({ data }) => [...new Set(data.filter(({ id, kind }) => typeof id === 'string' &&
      MAGPIE_SUBSCRIPTION_PROVIDERS.some((provider) => id.startsWith(`${provider}/`)) &&
      (!kind || kind === 'chat' || kind === 'image')).map(({ id }) => id))])
    .catch(() => []);
  current.models = { promise, expiresAt: Date.now() + 3_000 };
  return promise;
}

export async function removeMagpieProvider(id: string): Promise<void> {
  await providerWrites.get(id)?.ready.catch(() => undefined);
  try { await magpieJson('/v1/magpie/admin/provider/delete', { id: providerId(id) }); }
  catch (error) {
    if (!(error instanceof MagpieError && error.status === 400 && error.message === `no provider "${providerId(id)}"`)) throw error;
  }
  providerWrites.delete(id);
}

function configureProvider(provider: GatewayProvider, protocol: Exclude<GatewayProviderProtocol, 'magpie/responses'>, baseURL: string): Promise<void> {
  const id = providerId(provider.id);
  const config = {
    id,
    name: provider.name,
    [MAGPIE_PROTOCOL[protocol]]: baseURL,
    // Image generation uses Magpie's OpenAI image transport on the same vendor base.
    ...(protocol === 'openai/responses' ? { chat: baseURL } : {}),
    key: provider.apiKey,
    models: provider.models,
    listOff: true,
    headers: provider.headers ?? {},
    pinUpstream: true,
    noStandIn: true,
  };
  const value = JSON.stringify(config);
  const previous = providerWrites.get(provider.id);
  if (previous?.config === value) return previous.ready;
  const ready = (async () => {
    await previous?.ready.catch(() => undefined);
    await magpieJson('/v1/magpie/admin/provider/save', { ...config, from: id });
  })().catch((error: unknown) => {
    if (providerWrites.get(provider.id)?.ready === ready) providerWrites.delete(provider.id);
    throw error;
  });
  providerWrites.set(provider.id, { config: value, ready });
  return ready;
}

export const magpieModelId = (id: string, model: string): string => `${providerId(id)}/${model}`;

export async function forwardToMagpie(provider: GatewayProvider, operation: string, model: string, body: Record<string, unknown>, headers: Headers, signal: AbortSignal, search = '', baseURL?: string): Promise<Response> {
  if (!runtime) throw new Error('Magpie is unavailable.');
  const { url, adminKey } = runtime;
  const session = headers.get('x-worklite-conversation-id') ?? headers.get('x-worklite-agent-execution-id') ?? headers.get('x-worklite-workflow-run-id') ?? headers.get('x-worklite-team-run-id');
  const forwarded = new Headers({ authorization: `Bearer ${adminKey}`, 'content-type': 'application/json' });
  if (session) forwarded.set('X-Magpie-Session', session);
  for (const name of [...CODEX_HEADERS, 'anthropic-beta', 'anthropic-version', 'user-agent']) {
    const value = headers.get(name);
    if (value) forwarded.set(name, value);
  }
  const managed = provider.protocol === 'magpie/responses';
  if (provider.protocol !== 'magpie/responses') {
    if (!baseURL || !Object.hasOwn(MAGPIE_PROTOCOL, provider.protocol)) throw new Error('Unsupported model provider protocol.');
    await configureProvider(provider, provider.protocol, baseURL);
  }
  const parameters = managed && model.startsWith('codex/') && body.service_tier === 'fast' ? { service_tier: 'priority' } : {};
  return fetch(`${url}/v1/${operation}${search}`, {
    method: 'POST',
    headers: forwarded,
    body: JSON.stringify({ ...body, ...parameters, model: managed ? model : magpieModelId(provider.id, model) }),
    redirect: 'error',
    signal,
  });
}
