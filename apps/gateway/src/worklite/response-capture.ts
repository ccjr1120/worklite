import { type GatewayRequestLogResponse } from './provider-registry.ts';
import { createStreamUsageCollector } from './token-usage.ts';
import { requestLogBodyLimit } from './request-log-capture.ts';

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

export async function captureResponse(upstream: Response, eventStream: boolean, enabled: boolean): Promise<CapturedResponse> {
  try {
    const clone = upstream.clone();
    if (eventStream) return await captureEventStream(clone, enabled);
    const raw = await clone.text();
    try {
      const body: unknown = JSON.parse(raw);
      const usage = body && typeof body === 'object' ? (body as { usage?: unknown }).usage : undefined;
      return { response: enabled && Buffer.byteLength(raw) <= requestLogBodyLimit() ? { kind: 'json', body } : undefined, usage };
    } catch {
      return { response: enabled ? { kind: 'text', body: raw } : undefined };
    }
  } catch {
    return { response: enabled ? { kind: 'unavailable', reason: 'The response could not be captured.' } : undefined };
  }
}
