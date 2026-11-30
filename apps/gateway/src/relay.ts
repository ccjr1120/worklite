import { subscriptionProvider } from './subscriptions/store.ts';
import { relaySubscription } from './subscriptions/responses.ts';
import { SubscriptionCliError } from './subscriptions/rpc.ts';
import { readAttribution } from './worklite/attribution.ts';
import { providerBaseURL, recordRequestLog, recordRequestStat, type GatewayProvider } from './worklite/provider-registry.ts';
import { requestBodyCaptureEnabled, requestLogBodyLimit } from './worklite/request-log-capture.ts';
import { captureResponse } from './worklite/response-capture.ts';
import { normalizeTokenUsage } from './worklite/token-usage.ts';
import type { UnifiedProxyOperation } from './worklite/unified-proxy.ts';

async function recordModelRequest(upstream: Response, input: ModelRequest, startedAt: number, headersAt: number) {
  const endpoint = `/v1/${input.operation}`;
  const eventStream = upstream.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
  const enabled = requestBodyCaptureEnabled();
  const captured = await captureResponse(upstream, eventStream, enabled);
  const reported = normalizeTokenUsage(captured.usage, endpoint);
  // Responses requires numeric usage on completion, including segments that end at a tool call.
  const usage = input.provider.protocol === 'cli/responses' && reported.totalTokens === 0 ? normalizeTokenUsage(undefined, endpoint) : reported;
  const stat = {
    provider: input.provider.name,
    model: input.model,
    endpoint,
    status: upstream.status,
    durationMs: headersAt - startedAt,
    ...usage,
    attribution: readAttribution((name) => input.headers.get(name)),
  };
  recordRequestStat(stat);
  recordRequestLog({
    ...stat,
    id: input.headers.get('x-worklite-log-id'),
    durationMs: Date.now() - startedAt,
    streaming: eventStream || input.body.stream === true,
    request: enabled && Buffer.byteLength(JSON.stringify(input.body)) <= requestLogBodyLimit() ? input.body : undefined,
    response: captured.response,
  });
}

type ModelRequest = {
  provider: GatewayProvider;
  model: string;
  operation: UnifiedProxyOperation | 'responses/compact' | 'messages/count_tokens';
  body: Record<string, unknown>;
  headers: Headers;
  signal: AbortSignal;
  search?: string;
};

const UPSTREAM_HEADERS = [
  'openai-beta', 'session-id', 'thread-id', 'x-client-request-id', 'x-codex-turn-state',
  'x-codex-turn-metadata', 'x-codex-window-id', 'x-codex-parent-thread-id',
  'x-codex-beta-features', 'x-codex-routing-hint', 'x-openai-subagent', 'x-openai-memgen-request',
  'x-openai-internal-codex-responses-lite', 'x-oai-attestation', 'anthropic-beta', 'anthropic-version', 'user-agent',
];

async function forwardToProvider(input: ModelRequest): Promise<Response> {
  const { provider } = input;
  const headers = new Headers();
  for (const name of UPSTREAM_HEADERS) {
    const value = input.headers.get(name);
    if (value) headers.set(name, value);
  }
  for (const [name, value] of Object.entries(provider.headers ?? {})) headers.set(name, value);
  headers.set('content-type', 'application/json');
  if (provider.protocol === 'anthropic/messages') {
    if (!headers.has('anthropic-version')) headers.set('anthropic-version', '2023-06-01');
    if (!headers.has('x-api-key') && !headers.has('authorization') && provider.apiKey) headers.set('x-api-key', provider.apiKey);
  } else if (!headers.has('authorization') && provider.apiKey) {
    headers.set('authorization', `Bearer ${provider.apiKey}`);
  }
  const endpoint = `${providerBaseURL(provider)}/${input.operation}${input.search ?? ''}`;
  return fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ ...input.body, model: input.model }),
    redirect: 'error', signal: input.signal });
}

export async function relayModel(input: ModelRequest): Promise<Response> {
  const start = Date.now();
  let upstream: Response;
  try {
    if (input.provider.protocol === 'cli/responses') {
      if (input.operation !== 'responses') throw new SubscriptionCliError('This operation is not available for CLI subscriptions.', 400);
      const name = input.provider.name;
      if (!subscriptionProvider(name)) throw new SubscriptionCliError('Unknown CLI subscription provider.', 400);
      upstream = await relaySubscription({ ...input, provider: name });
    } else {
      upstream = await forwardToProvider(input);
    }
  } catch (error) {
    if (input.signal.aborted) throw error;
    upstream = error instanceof SubscriptionCliError
      ? Response.json({ error: { message: error.message } }, { status: error.status })
      : Response.json({ error: { message: 'The upstream provider request failed.' } }, { status: 502 });
  }
  const received = Date.now();
  const headers = new Headers(upstream.headers);
  // fetch decodes compressed responses before the body reaches this relay.
  headers.delete('content-encoding');
  headers.delete('content-length');
  headers.delete('transfer-encoding');
  const relayed = new Response(upstream.body, { status: upstream.status, headers });
  void recordModelRequest(relayed, input, start, received).catch((error) => console.error('Gateway request recording failed:', error));
  return relayed;
}

type DiscoveryProvider = Pick<GatewayProvider, 'protocol' | 'baseURL' | 'apiKey' | 'headers'>;

export async function discoverModels(provider: DiscoveryProvider, signal: AbortSignal): Promise<string[]> {
  if (provider.protocol === 'typesafe/systemone') throw new Error('This Provider protocol does not support model discovery.');
  if (provider.protocol === 'cli/responses') throw new Error('Select a subscription provider to read its models.');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  let response: Response;
  try {
    const url = new URL(`${providerBaseURL(provider)}/models`);
    const headers = new Headers(provider.headers);
    if (provider.protocol === 'anthropic/messages') {
      if (!headers.has('anthropic-version')) headers.set('anthropic-version', '2023-06-01');
      if (!headers.has('x-api-key')) headers.set('x-api-key', provider.apiKey);
    } else if (!headers.has('authorization')) {
      headers.set('authorization', `Bearer ${provider.apiKey}`);
    }
    response = await fetch(url, { headers, redirect: 'error', signal: deadline });
  } catch {
    throw new Error('Provider model discovery failed.');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`The provider did not return a model list (HTTP ${response.status}).`);
  }
  const payload: unknown = await response.json();
  const rows: unknown[] = Array.isArray(payload) ? payload : payload && typeof payload === 'object'
    ? Object.values(payload).find((value) => Array.isArray(value)) ?? [] : [];
  const models = [...new Set(rows.flatMap((row) => {
    if (typeof row === 'string') return [row.trim()];
    if (!row || typeof row !== 'object') return [];
    const { id, name, model } = row as Record<string, unknown>;
    const value = [id, name, model].find((item): item is string => typeof item === 'string' && Boolean(item.trim()));
    return value ? [value.trim()] : [];
  }).filter(Boolean))];
  if (models.length === 0) throw new Error('The provider returned no usable models.');
  return models;
}
