import { forwardToMagpie, magpieModelId } from './magpie.ts';
import { readAttribution } from './worklite/attribution.ts';
import { codexModels } from './worklite/codex-transport.ts';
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
  const stat = {
    provider: input.provider.name,
    model: input.model,
    endpoint,
    status: upstream.status,
    durationMs: headersAt - startedAt,
    ...normalizeTokenUsage(captured.usage, endpoint),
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

function replaceModelField(json: string, internalId: string, publicId: string): string {
  if (!json.includes(internalId)) return json;
  try {
    const value = JSON.parse(json) as Record<string, unknown> | null;
    if (!value || typeof value !== 'object') return json;
    let changed = false;
    for (const object of [value, value.response, value.message]) {
      if (object && typeof object === 'object' && 'model' in object && object.model === internalId) {
        object.model = publicId;
        changed = true;
      }
    }
    return changed ? JSON.stringify(value) : json;
  } catch {
    return json;
  }
}

function restoreStreamingModel(body: ReadableStream<Uint8Array>, internalId: string, publicId: string) {
  let pending = '';
  const rewriteLine = (line: string) => {
    const match = /^(data: *)(.*?)(\r?)$/.exec(line);
    return match ? match[1] + replaceModelField(match[2], internalId, publicId) + match[3] : line;
  };
  return body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string, string>({
    transform(chunk, controller) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop() ?? '';
      if (lines.length) controller.enqueue(lines.map(rewriteLine).join('\n') + '\n');
    },
    flush(controller) {
      if (pending) controller.enqueue(rewriteLine(pending));
    },
  })).pipeThrough(new TextEncoderStream());
}

export async function relayModel(input: ModelRequest): Promise<Response> {
  const start = Date.now();
  let upstream: Response;
  try {
    upstream = await forwardToMagpie(input.provider, input.operation, input.model, input.body, input.headers, input.signal, input.search);
  } catch (error) {
    if (input.signal.aborted) throw error;
    upstream = Response.json({ error: { message: error instanceof Error ? error.message : 'Magpie request failed.' } }, { status: 502 });
  }
  const received = Date.now();
  const headers = new Headers(upstream.headers);
  // fetch decodes compressed responses before the body reaches this relay.
  headers.delete('content-encoding');
  headers.delete('content-length');
  headers.delete('transfer-encoding');
  const contentType = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const internalId = magpieModelId(input.provider.id, input.model);
  let body: ConstructorParameters<typeof Response>[0] = upstream.body;
  if (upstream.ok && upstream.body && contentType === 'text/event-stream') {
    body = restoreStreamingModel(upstream.body, internalId, input.model);
  } else if (upstream.ok && contentType === 'application/json') {
    body = replaceModelField(await upstream.text(), internalId, input.model);
  }
  const relayed = new Response(body, { status: upstream.status, headers });
  void recordModelRequest(relayed, input, start, received).catch((error) => console.error('Gateway request recording failed:', error));
  return relayed;
}

type DiscoveryProvider = Pick<GatewayProvider, 'protocol' | 'baseURL' | 'apiKey' | 'headers'>;

export async function discoverModels(provider: DiscoveryProvider, signal: AbortSignal, owner?: string): Promise<string[]> {
  if (provider.protocol === 'typesafe/systemone') throw new Error('This Provider protocol does not support model discovery.');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  let response: Response;
  try {
    if (provider.protocol === 'codex/responses') {
      response = await codexModels(new Request('http://localhost/v1/models', { signal: deadline }));
    } else {
      const url = new URL(providerBaseURL(provider));
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
      const headers = new Headers(provider.protocol === 'anthropic/messages'
        ? { 'x-api-key': provider.apiKey, 'anthropic-version': '2023-06-01' }
        : { authorization: `Bearer ${provider.apiKey}` });
      for (const [name, value] of Object.entries(provider.headers ?? {})) headers.set(name, value);
      response = await fetch(url, { headers, redirect: 'error', signal: deadline });
    }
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
    if (typeof row === 'string') return owner ? [] : [row.trim()];
    if (!row || typeof row !== 'object') return [];
    const { id, name, model, owned_by } = row as Record<string, unknown>;
    if (owner && owned_by !== owner) return [];
    const value = [id, name, model].find((item): item is string => typeof item === 'string' && Boolean(item.trim()));
    return value ? [value.trim()] : [];
  }).filter(Boolean))];
  if (models.length === 0) throw new Error(owner === 'antigravity'
    ? '本机 CLIProxyAPI 未返回 Antigravity 模型。请先完成 Google 授权。'
    : 'The provider returned no usable models.');
  return models;
}
