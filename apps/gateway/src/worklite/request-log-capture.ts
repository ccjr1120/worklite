import { createHash, timingSafeEqual } from 'node:crypto';

export function requestBodyCaptureEnabled(): boolean {
  return process.env.GATEWAY_REQUEST_LOG_CAPTURE_BODIES === 'true';
}

export function requestLogBodyLimit(): number {
  const configured = Number(process.env.GATEWAY_REQUEST_LOG_MAX_BODY_MIB);
  const mib = Number.isInteger(configured) && configured >= 1 && configured <= 64 ? configured : 16;
  return mib * 1024 * 1024;
}

export function canReadRequestLogBodies(authorization: string | undefined): boolean {
  const token = process.env.GATEWAY_REQUEST_LOG_REPLAY_TOKEN?.trim();
  if (!requestBodyCaptureEnabled() || !token || !authorization?.startsWith('Bearer ')) return false;

  const digest = (value: string) => new Uint8Array(createHash('sha256').update(value).digest());
  return timingSafeEqual(digest(authorization.slice('Bearer '.length)), digest(token));
}

function jsonBytes(value: unknown): number {
  return value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value));
}

/** UTF-8 sizes of JSON values, excluding field names and enclosing request punctuation. */
export function requestSectionBytes(request: unknown) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return null;

  const body = request as Record<string, unknown>;
  let system = jsonBytes(body.system) + jsonBytes(body.instructions);
  const tools = jsonBytes(body.tools) + jsonBytes(body.functions);
  let messages = jsonBytes(body.prompt);
  for (const input of [body.messages, body.input]) {
    if (!Array.isArray(input)) {
      messages += jsonBytes(input);
      continue;
    }
    for (const item of input) {
      const role = item && typeof item === 'object' ? (item as { role?: unknown }).role : undefined;
      if (role === 'system' || role === 'developer') system += jsonBytes(item);
      else messages += jsonBytes(item);
    }
  }
  return { system, tools, messages };
}
