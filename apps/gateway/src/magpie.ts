import { execFile, spawn, type ChildProcess, type ExecFileException } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { magpieVersion, prepareMagpie } from '../../../scripts/magpie-binary.mjs';
import { providerBaseURL, type GatewayProvider } from './worklite/provider-registry.ts';

const bridgeKey = randomBytes(32).toString('hex');
const registeredProviders = new Set<string>();
const providerWrites = new Map<string, { config: string; ready: Promise<void> }>();
let runtime: { url: string; adminKey: string; child: ChildProcess; stopped: Promise<void>; directory: string } | undefined;

const providerId = (id: string): string => `worklite-${createHash('sha256').update(id).digest('hex').slice(0, 24)}`;
const MAGPIE_PROTOCOL = {
  'openai/chat': 'chat',
  'openai/responses': 'responses',
  'anthropic/messages': 'anthropic',
  'codex/responses': 'responses',
  'typesafe/systemone': 'decide',
} as const;
const CODEX_HEADERS = [
  'openai-beta', 'session-id', 'thread-id', 'x-client-request-id', 'x-codex-turn-state',
  'x-codex-turn-metadata', 'x-codex-window-id', 'x-codex-parent-thread-id',
  'x-codex-beta-features', 'x-codex-routing-hint', 'x-openai-subagent', 'x-openai-memgen-request',
  'x-openai-internal-codex-responses-lite', 'x-oai-attestation',
];
const CODEX_REPLY_HEADERS = [
  'x-codex-turn-state', 'x-codex-primary-used-percent', 'x-codex-secondary-used-percent',
  'x-codex-primary-window-minutes', 'x-codex-secondary-window-minutes',
  'x-codex-primary-reset-at', 'x-codex-secondary-reset-at',
  'x-codex-credits-has-credits', 'x-codex-credits-unlimited', 'x-codex-credits-balance',
  'x-oai-request-id', 'openai-model', 'x-openai-model', 'x-reasoning-included',
  'openai-verification-recommendation', 'x-ratelimit-limit-requests',
  'x-ratelimit-remaining-requests', 'x-ratelimit-reset-requests',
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

export async function startMagpie(onExit: () => void): Promise<void> {
  const binary = await prepareMagpie();
  const port = await loopbackPort();
  const directory = await mkdtemp(join(tmpdir(), 'worklite-magpie-'));
  const address = `127.0.0.1:${port}`;
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(directory, 'config'),
    XDG_CACHE_HOME: join(directory, 'cache'),
    XDG_DATA_HOME: join(directory, 'data'),
    XDG_STATE_HOME: join(directory, 'state'),
    MAGPIE_NO_ACCOUNTS: '1',
    MAGPIE_ADDR: address,
    MAGPIE_DRAIN: '7s',
  };
  try {
    const adminKey = await command(binary, env, 'gateway-key', 'add', 'WorkLite');
    const listing = await command(binary, env, 'gateway-key', 'list');
    const id = listing.split('\n').map((line) => line.trim().split(/\s+/)).find(([, name]) => name === 'WorkLite')?.[0];
    if (!id || !adminKey) throw new Error('Magpie did not create a management key.');
    await command(binary, env, 'gateway-key', 'admin', id, 'local');
    const child = spawn(binary, ['serve'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
    const stopped = new Promise<void>((resolve) => child.once('close', resolve));
    runtime = { url: `http://${address}`, adminKey, child, stopped, directory };
    child.once('error', () => onExit());
    child.once('exit', () => onExit());
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) break;
      if (await magpieHealthy()) return;
      await delay(100);
    }
    throw new Error('Magpie did not become ready.');
  } catch (error) {
    if (runtime?.directory === directory) await stopMagpie();
    else await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function stopMagpie(): Promise<void> {
  const current = runtime;
  runtime = undefined;
  providerWrites.clear();
  registeredProviders.clear();
  if (!current) return;
  current.child.kill('SIGTERM');
  const timer = setTimeout(() => current.child.kill('SIGKILL'), 8_000);
  timer.unref();
  try {
    await current.stopped;
  } finally {
    clearTimeout(timer);
    await rm(current.directory, { recursive: true, force: true });
  }
}

function admin(action: string, body: Record<string, unknown>): Promise<void> {
  if (!runtime) return Promise.reject(new Error('Magpie is unavailable.'));
  const content = JSON.stringify(body);
  const headers = { authorization: `Bearer ${runtime.adminKey}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(content) };
  // Node fetch inserts Sec-Fetch-Mode, which Magpie refuses at the management API.
  const url = new URL(`/v1/magpie/admin/provider/${action}`, runtime.url);
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers, signal: AbortSignal.timeout(15_000) }, (response) => {
      response.resume();
      response.once('error', reject);
      response.once('end', () => {
        const status = response.statusCode ?? 502;
        if (status >= 200 && status < 300) resolve();
        else reject(new Error(`Magpie could not ${action} the provider (HTTP ${status}).`));
      });
    });
    req.once('error', reject);
    req.end(content);
  });
}

export async function removeMagpieProvider(id: string): Promise<void> {
  await providerWrites.get(id)?.ready.catch(() => undefined);
  if (registeredProviders.has(id)) {
    await admin('delete', { id: providerId(id) });
    registeredProviders.delete(id);
  }
  providerWrites.delete(id);
}

function configureProvider(provider: GatewayProvider): Promise<void> {
  const id = providerId(provider.id);
  const codex = provider.protocol === 'codex/responses';
  const baseURL = codex
    ? `http://127.0.0.1:${process.env.WORKLITE_GATEWAY_PORT ?? '23392'}/worklite/codex-upstream`
    : providerBaseURL(provider);
  const config = {
    id,
    name: provider.name,
    [MAGPIE_PROTOCOL[provider.protocol]]: baseURL,
    // Image generation uses Magpie's OpenAI image transport on the same vendor base.
    ...(provider.protocol === 'openai/responses' || codex ? { chat: baseURL } : {}),
    key: codex ? bridgeKey : provider.apiKey,
    models: provider.models,
    listOff: true,
    headers: provider.headers ?? {},
    pinUpstream: true,
    noStandIn: true,
    passHeaders: codex ? CODEX_HEADERS : [],
    replyHeaders: codex ? CODEX_REPLY_HEADERS : [],
    nativeCompaction: codex,
  };
  const value = JSON.stringify(config);
  const previous = providerWrites.get(provider.id);
  if (previous?.config === value) return previous.ready;
  const ready = (async () => {
    await previous?.ready.catch(() => undefined);
    await admin('save', { ...config, ...(registeredProviders.has(provider.id) ? { from: id } : { new: true }) });
    registeredProviders.add(provider.id);
  })().catch((error: unknown) => {
    if (providerWrites.get(provider.id)?.ready === ready) providerWrites.delete(provider.id);
    throw error;
  });
  providerWrites.set(provider.id, { config: value, ready });
  return ready;
}

export function codexBridgeAuthorized(authorization: string | undefined): boolean {
  return authorization === `Bearer ${bridgeKey}`;
}

export const magpieModelId = (id: string, model: string): string => `${providerId(id)}/${model}`;

export async function forwardToMagpie(provider: GatewayProvider, operation: string, model: string, body: Record<string, unknown>, headers: Headers, signal: AbortSignal, search = ''): Promise<Response> {
  await configureProvider(provider);
  if (!runtime) throw new Error('Magpie is unavailable.');
  const session = headers.get('x-worklite-conversation-id') ?? headers.get('x-worklite-agent-execution-id') ?? headers.get('x-worklite-workflow-run-id') ?? headers.get('x-worklite-team-run-id');
  const forwarded = new Headers({
    authorization: 'Bearer magpie-worklite',
    'content-type': 'application/json',
  });
  if (session) forwarded.set('X-Magpie-Session', session);
  for (const name of [...CODEX_HEADERS, 'anthropic-beta', 'anthropic-version', 'user-agent']) {
    const value = headers.get(name);
    if (value) forwarded.set(name, value);
  }
  return fetch(`${runtime.url}/v1/${operation}${search}`, {
    method: 'POST',
    headers: forwarded,
    body: JSON.stringify({ ...body, model: magpieModelId(provider.id, model) }),
    redirect: 'error',
    signal,
  });
}
