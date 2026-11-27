import { Context } from 'hono';
import { getRuntimeKey } from 'hono/adapter';
import { recordRequestLog, recordRequestStat, type GatewayRequestLogResponse } from '../../worklite/provider-registry';
import { readAttribution } from '../../worklite/attribution';
import { createStreamUsageCollector, normalizeTokenUsage } from '../../worklite/token-usage';
import { requestBodyCaptureEnabled, requestLogBodyLimit } from '../../worklite/request-log-capture';

let logId = 0;

// Map to store all connected log clients
const logClients: Map<string | number, any> = new Map();

const addLogClient = (clientId: any, client: any) => {
  logClients.set(clientId, client);
};

const removeLogClient = (clientId: any) => {
  logClients.delete(clientId);
};

const broadcastLog = async (log: any) => {
  const message = {
    data: log,
    event: 'log',
    id: String(logId++),
  };

  const deadClients: any = [];

  // Run all sends in parallel
  await Promise.all(
    Array.from(logClients.entries()).map(async ([id, client]) => {
      try {
        await Promise.race([
          client.sendLog(message),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Send timeout')), 1000)
          ),
        ]);
      } catch (error: any) {
        console.error(`Failed to send log to client ${id}:`, error.message);
        deadClients.push(id);
      }
    })
  );

  // Remove dead clients after iteration
  deadClients.forEach((id: any) => {
    removeLogClient(id);
  });
};

type CapturedResponse = {
  response?: GatewayRequestLogResponse;
  usage?: unknown;
};

const MAX_USAGE_LINE_LENGTH = 1024 * 1024;

async function captureEventStream(clone: Response, enabled: boolean): Promise<CapturedResponse> {
  const reader = clone.body?.getReader();
  if (!reader) return {};
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: false });
  const usage = createStreamUsageCollector();
  const maxBytes = requestLogBodyLimit();
  let chunks: string[] | undefined = enabled ? [] : undefined;
  let bytes = 0;
  let line = '';
  let skipLine = false;

  const readLine = (value: string) => {
    const field = value.replace(/^\uFEFF/, '');
    if (!field.startsWith('data:')) return;
    const payload = field.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    try { usage.add(JSON.parse(payload)); } catch { /* SSE control or non-JSON event. */ }
  };

  const consume = (text: string) => {
    chunks?.push(text);
    const lines = text.split('\n');
    for (const fragment of lines.slice(0, -1)) {
      if (!skipLine && line.length + fragment.length <= MAX_USAGE_LINE_LENGTH) readLine(line + fragment);
      line = '';
      skipLine = false;
    }
    const tail = lines[lines.length - 1];
    if (skipLine || line.length + tail.length > MAX_USAGE_LINE_LENGTH) {
      line = '';
      skipLine = true;
    } else {
      line += tail;
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) chunks = undefined;
    consume(decoder.decode(value, { stream: true }));
  }
  consume(decoder.decode());
  if (!skipLine && line) readLine(line);

  const response: GatewayRequestLogResponse | undefined = chunks
    ? { kind: 'stream', body: chunks.join('') }
    : enabled ? { kind: 'unavailable', reason: 'The response exceeded the Gateway capture size limit.' } : undefined;
  return { response, usage: usage.usage() };
}

async function captureResponse(c: Context, eventStream: boolean, enabled: boolean): Promise<CapturedResponse> {
  try {
    const clone = c.res.clone();
    if (eventStream) return await captureEventStream(clone, enabled);
    const raw = await clone.text();
    try {
      const body: unknown = JSON.parse(raw);
      const usage = body && typeof body === 'object' ? (body as { usage?: unknown }).usage : undefined;
      return { response: enabled ? { kind: 'json', body } : undefined, usage };
    } catch {
      return { response: enabled ? { kind: 'text', body: raw } : undefined };
    }
  } catch {
    return { response: enabled ? { kind: 'unavailable', reason: 'The response could not be captured.' } : undefined };
  }
}

async function processLog(c: Context, startedAt: number, enabled: boolean, requestText?: string) {
  const responseTime = Date.now() - startedAt;
  const endpoint = c.req.path;
  if (!endpoint.startsWith('/v1/')) return;

  const requestOptions = c.get('requestOptions')?.[0];
  if (!requestOptions) return;

  const eventStream = c.res.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
  const streaming = eventStream || Boolean(requestOptions.requestParams?.stream);
  const captured = await captureResponse(c, eventStream, enabled);
  const requestedModel = typeof requestOptions.requestParams?.model === 'string' ? requestOptions.requestParams.model : 'Unknown';
  const explicitProvider = c.req.header('x-worklite-stat-provider') ?? '';
  const modelSeparator = requestedModel.indexOf('/');
  const provider = explicitProvider || (modelSeparator > 0 ? requestedModel.slice(0, modelSeparator) : 'Unknown');
  const model = modelSeparator > 0 ? requestedModel.slice(modelSeparator + 1) : requestedModel;
  const tokenUsage = normalizeTokenUsage(captured.usage, endpoint);
  const correlationHeader = (name: string): string | null => c.req.header(name)?.trim() || null;
  const stat = {
    provider,
    model,
    endpoint,
    status: c.res.status,
    durationMs: responseTime,
    ...tokenUsage,
    attribution: readAttribution(correlationHeader),
  };
  try { recordRequestStat(stat); } catch (error) { console.error('Error recording request stat:', error); }

  let request: unknown;
  if (requestText && Buffer.byteLength(requestText) <= requestLogBodyLimit()) {
    try { request = JSON.parse(requestText); } catch { request = requestText; }
  }
  try {
    recordRequestLog({
      ...stat,
      id: correlationHeader('x-worklite-log-id'),
      durationMs: Date.now() - startedAt,
      streaming,
      request,
      response: captured.response,
    });
  } catch (error) {
    console.error('Error recording request log:', error);
  }

  if (logClients.size) {
    await broadcastLog(JSON.stringify({
      time: new Date().toLocaleString(),
      method: c.req.method,
      endpoint,
      status: c.res.status,
      duration: responseTime,
    }));
  }
}

export const logHandler = () => {
  return async (c: Context, next: any) => {
    c.set('addLogClient', addLogClient);
    c.set('removeLogClient', removeLogClient);

    const start = Date.now();
    const enabled = requestBodyCaptureEnabled();
    // Read JSON before an adapter enriches or rewrites it. Hono reuses this text for req.json().
    const isJson = c.req.header('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
    const request = enabled && isJson && c.req.method === 'POST' && c.req.path.startsWith('/v1/')
      ? await c.req.text().catch(() => undefined)
      : undefined;

    await next();

    const runtime = getRuntimeKey();

    if (runtime == 'workerd') {
      c.executionCtx.waitUntil(processLog(c, start, enabled, request));
    } else if (['node', 'bun', 'deno'].includes(runtime)) {
      processLog(c, start, enabled, request).then().catch(console.error);
    }
  };
};
