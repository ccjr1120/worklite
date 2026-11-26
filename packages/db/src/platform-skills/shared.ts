import { PLATFORM_FAILURE_CONTRACT } from '../platform-failure';

export const WORKLITE_PLATFORM_LIB_MJS = `import { createHash } from 'node:crypto';
const baseUrl = process.env.WORKLITE_API_URL;

export function input(required = true) {
  if (process.argv.length > 3) throw new Error('Exactly one JSON object string argument is required; received ' + (process.argv.length - 2) + ' arguments.');
  const value = process.argv[2];
  if (!value) {
    if (!required) return {};
    throw new Error('One JSON object string argument is required; pass "{}" when no options are needed.');
  }
  const parsed = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('The script argument must be a JSON object.');
  return parsed;
}

export function noInput() {
  exactKeys(input(false), []);
}

export function exactKeys(value, allowed) {
  const allowedKeys = new Set(allowed);
  const unexpected = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unexpected) throw new Error('Unsupported input field: ' + unexpected + ' (supported fields: ' + allowed.join(', ') + ')');
}

export function requiredString(value, field, maxLength) {
  if (value === undefined) throw new Error(field + ' is required.');
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) throw new Error(field + ' must be a non-empty string no longer than ' + maxLength + ' characters.');
  return value.trim();
}

export function boundedString(value, field, maxLength) {
  if (value === undefined) throw new Error(field + ' is required.');
  if (typeof value !== 'string' || value.length > maxLength) throw new Error(field + ' must be a string no longer than ' + maxLength + ' characters.');
  return value.trim();
}

export function stringValue(value, field) {
  if (typeof value !== 'string') throw new Error(field + ' must be a string.');
  return value.trim();
}

export function text(value, field, maxLength) {
  if (value === undefined) throw new Error(field + ' is required.');
  if (typeof value !== 'string' || value.length > maxLength) throw new Error(field + ' must be text no longer than ' + maxLength + ' characters.');
  return value;
}

export function nullableString(value, field, maxLength) {
  return value === null ? null : requiredString(value, field, maxLength);
}

export function optionalString(value, field, maxLength) {
  return value === undefined ? undefined : boundedString(value, field, maxLength);
}

export function oneOf(value, field, values) {
  if (!values.includes(value)) throw new Error(field + ' must be one of: ' + values.join(', '));
  return value;
}

export function stringArray(value, field, maxItems, maxLength) {
  if (!Array.isArray(value) || value.length > maxItems || value.some((item) => typeof item !== 'string' || !item.trim() || item.length > maxLength)) throw new Error(field + ' must be an array of non-empty strings.');
  return [...new Set(value.map((item) => item.trim()))];
}

export function modelSelection(value, field, maxLength = 240) {
  if (typeof value === 'string') return boundedString(value, field, maxLength);
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string' || !item.trim() || item.length > maxLength)) {
    throw new Error(field + ' must be a model id or a non-empty ordered array of model ids.');
  }
  return value.map((item) => item.trim());
}

export function packageFiles(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) throw new Error('files must be a non-empty array of at most 100 package file objects shaped like { "path": string, "content": string }.');
  return value.map((file) => {
    if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error('Every package file must be an object shaped like { "path": string, "content": string }.');
    exactKeys(file, ['path', 'content']);
    return { path: requiredString(file.path, 'file path', 240), content: text(file.content, 'file content', 262144) };
  });
}

const requestEvidence = [];
process.on('uncaughtException', (error) => {
  process.stdout.write(JSON.stringify({ workliteFailure: { contract: '${PLATFORM_FAILURE_CONTRACT}', code: error.workliteCode || 'PLATFORM_SCRIPT_ERROR', requests: requestEvidence } }) + '\\n');
  process.exitCode = 1;
});
if (!baseUrl) throw Object.assign(new Error('WORKLITE_API_URL is unavailable.'), { workliteCode: 'PLATFORM_CONFIGURATION_INVALID' });

export async function call(path, options = {}) {
  const evidence = { method: options.method || 'GET', pathHash: createHash('sha256').update(path).digest('hex'), state: 'sent', status: null, requestId: null, apiCode: null };
  requestEvidence.push(evidence);
  try {
  const response = await fetch(baseUrl + path, {
    method: options.method || 'GET',
    headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: options.redirect,
  });
  evidence.state = 'responded';
  evidence.status = response.status;
  evidence.requestId = response.headers.get('x-request-id');
  const text = await response.text();
  let value = null;
  if (text) {
    try { value = JSON.parse(text); } catch {
      throw Object.assign(new Error('Invalid API JSON response.'), { workliteCode: response.ok ? 'PLATFORM_API_RESPONSE_INVALID' : 'PLATFORM_HTTP_ERROR' });
    }
  }
  evidence.state = 'decoded';
  if (value && typeof value.code === 'string' && /^[A-Z][A-Z0-9_]{1,100}$/.test(value.code)) evidence.apiCode = value.code;
  if (!response.ok) {
    // Preserve domain validation diagnostics, without copying request values or the response body.
    if ([400, 404, 409, 422].includes(response.status) && typeof value?.message === 'string') evidence.message = value.message.slice(0, 1000);
    throw Object.assign(new Error('WorkLite API request failed.'), { workliteCode: 'PLATFORM_HTTP_ERROR' });
  }
  return value;
  } catch (error) {
    if (!error.workliteCode) error.workliteCode = 'PLATFORM_TRANSPORT_ERROR';
    throw error;
  }
}

export function print(value) {
  process.stdout.write(JSON.stringify({ ...value, workliteEvidence: { contract: '${PLATFORM_FAILURE_CONTRACT}', requests: requestEvidence } }) + '\\n');
}

export function chatExecution(id) {
  return call('/agents/agt_system_helper_chat/executions/' + encodeURIComponent(id));
}

// A background conversation's first user message ends with this note; it names the conversation that started it.
export function backgroundOriginNote(parentId) {
  return '——由 Chat 在对话 ' + parentId + ' 中发起的后台对话';
}

export function backgroundOrigin(execution) {
  const first = execution.messages?.find((message) => message.role === 'user')?.content ?? '';
  return /——由 Chat 在对话 (aex_[A-Za-z0-9-]+) 中发起的后台对话$/.exec(first)?.[1] ?? null;
}
`;

export const toolString = (description?: string) => ({ type: 'string', ...(description ? { description } : {}) });

export const toolStrings = (description?: string) => ({ type: 'array', items: { type: 'string' }, ...(description ? { description } : {}) });

export const toolInput = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: 'object', additionalProperties: false, properties, required });

export const NAVIGATION_TARGETS = ['home', 'chat', 'skills', 'mcp-servers', 'model-providers', 'logs', 'agents', 'settings-appearance', 'settings-usage', 'settings-audit-log'];

export const ABSOLUTE_INSTANT = 'Absolute ISO-8601 instant with timezone, such as 2026-10-09T08:00:00+08:00.';

const GATEWAY_SURFACES = ['chat', 'chat_project_task', 'chat_investigation', 'agent', 'workflow', 'coder', 'coder_project_task', 'provider_test', 'external', 'unattributed'];

export const GATEWAY_STATS_GROUP_BYS = ['surface', 'conversation', 'executor', 'coder', 'workflow', 'team_run', 'node_run', 'agent_run'];

export const GATEWAY_ATTRIBUTION_TOOL_FILTERS = {
  surface: { type: 'string', enum: [...GATEWAY_SURFACES], description: 'Platform feature the request came from. chat is the Chat model loop, chat_project_task its historical project tasks, chat_investigation its read-only investigator, coder a Coder role loop, coder_project_task a Coder role running on an execution engine, unattributed a request that reached the Gateway without attribution.' },
  conversationId: toolString('Chat conversation (Agent execution) id; matches both its model loop and its project tasks.'),
  agentRunId: toolString('Exact Agent invocation id (air_..., or aex_... for direct execution), or comma-separated ids. Does not implicitly include descendants.'),
  agentExecutionId: toolString('Owning Agent execution id (aex_...); includes its model loops and executors across the invocation tree.'),
  projectTaskId: toolString('Chat project task id.'),
  executor: { type: 'string', enum: ['claude', 'codex'], description: 'Execution engine that issued the request.' },
  coderId: toolString('Coder id from inspect_coders.'),
  teamRunId: toolString('Coder Run id, or a comma-separated list of Run ids.'),
  workflowId: toolString(),
  workflowRunId: toolString(),
  nodeRunId: toolString('Node id: a Coder role task attempt id (from inspect_coder_run tasks) or a Workflow node run id; accepts a comma-separated list.'),
};

export function readOnlyQueryScript(toolName: string, prefixes: readonly string[]): string {
  return `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';

// Keep this result below the 60000-character Chat script-output limit and mark every omission.
const MAX_OUTPUT_CHARS = 50000;
const RESERVE_CHARS = 3000;
const BACKSLASH = String.fromCharCode(92);
const READ_PREFIXES = ${JSON.stringify(prefixes)};
const SENSITIVE_KEYS = new Set(['apikey', 'token', 'accesstoken', 'refreshtoken', 'idtoken', 'secret', 'clientsecret', 'password', 'passwd', 'credential', 'credentials', 'authorization', 'privatekey', 'accesskey', 'sessionkey', 'bearer', 'cookie', 'encryptedstorage', 'storagestate', 'encryptedkey', 'encryptionkey']);

const raw = input();
exactKeys(raw, ['method', 'path', 'query', 'cursor']);
if (raw.method !== undefined && raw.method !== 'GET') throw new Error('Only GET is allowed.');
const path = requiredString(raw.path, 'path', 2000);
const cursor = raw.cursor === undefined ? undefined : requiredString(raw.cursor, 'cursor', 2000);

function reject(message) {
  throw new Error(message + ' ${toolName} accepts one site-relative GET under a supported read-only prefix; pass query parameters through query.');
}
if (path.charAt(0) !== '/') reject('path must begin with /.');
if (path.length < 2) reject('path must name a resource.');
if (path.charAt(1) === '/') reject('Protocol-relative paths are not allowed.');
if (path.charAt(path.length - 1) === '/') reject('path must not end with /.');
if (path.indexOf('?') !== -1) reject('Put query parameters in query, not in path.');
if (path.indexOf('#') !== -1) reject('Fragments are not allowed.');
if (path.indexOf(':') !== -1) reject('Absolute URLs and protocols are not allowed.');
if (path.indexOf(BACKSLASH) !== -1) reject('Backslashes are not allowed.');
if (path.indexOf('//') !== -1) reject('Empty path segments are not allowed.');
for (let index = 0; index < path.length; index += 1) {
  const code = path.charCodeAt(index);
  if (code < 32 || code === 127 || code === 32) reject('Control characters and spaces are not allowed; percent-encode them.');
}
for (const segment of path.slice(1).split('/')) {
  if (!segment) reject('Empty path segments are not allowed.');
  let decoded;
  try { decoded = decodeURIComponent(segment); } catch { reject('Malformed percent-encoding in path.'); }
  if (decoded === '.' || decoded === '..') reject('Path traversal is not allowed.');
  if (decoded.indexOf('/') !== -1 || decoded.indexOf(BACKSLASH) !== -1) reject('Encoded path separators are not allowed.');
  for (let index = 0; index < decoded.length; index += 1) {
    const code = decoded.charCodeAt(index);
    if (code < 32 || code === 127) reject('Control characters are not allowed.');
  }
}
const allowed = READ_PREFIXES.some((prefix) => path === prefix || path.indexOf(prefix + '/') === 0);
if (!allowed) reject('path is outside the supported read-only prefixes.');
if (path.slice(-7) === '/events') reject('Event streams are not supported; read a saved execution or history record instead.');

function normalizeQuery(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('query must be a flat object of string, number or boolean values.');
  const keys = Object.keys(value);
  if (keys.length > 30) throw new Error('query may contain at most 30 parameters.');
  const normalized = {};
  for (const key of keys) {
    if (!key || key.length > 120) throw new Error('Every query key must be a non-empty string no longer than 120 characters.');
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new Error('Unsupported query key: ' + key + '.');
    for (let index = 0; index < key.length; index += 1) {
      const code = key.charCodeAt(index);
      if (code < 32 || code === 127) throw new Error('Query keys must not contain control characters.');
    }
    const item = value[key];
    if (item === undefined || item === null) continue;
    const type = typeof item;
    if (type !== 'string' && type !== 'number' && type !== 'boolean') throw new Error('Query value for ' + key + ' must be a string, number or boolean.');
    if (type === 'number' && !Number.isFinite(item)) throw new Error('Query number for ' + key + ' must be finite.');
    if (type === 'string' && item.length > 2000) throw new Error('Query string for ' + key + ' must be no longer than 2000 characters.');
    normalized[key] = item;
  }
  return normalized;
}
const query = normalizeQuery(raw.query);
if (cursor !== undefined) query.cursor = cursor;
const params = new URLSearchParams();
for (const [key, value] of Object.entries(query)) params.set(key, String(value));
const requestPath = path + (params.size > 0 ? '?' + params.toString() : '');
// Internal API only: never follow a redirect out of the WorkLite host.
const body = await call(requestPath, { redirect: 'error' });

const redactedFields = [];
function sensitiveKey(key) {
  const normalized = key.toLowerCase().replaceAll('-', '').replaceAll('_', '').replaceAll(' ', '');
  if (normalized === 'maskedkey' || normalized === 'maskedapikey' || normalized === 'hasapikey' || normalized === 'apikeyset') return false;
  if (SENSITIVE_KEYS.has(normalized)) return true;
  // Only suffix matches for short words so usage counters such as tokenCount stay readable.
  if (normalized.includes('secret') || normalized.includes('password') || normalized.includes('credential')) return true;
  return normalized.endsWith('apikey') || normalized.endsWith('accesskey') || normalized.endsWith('privatekey') || normalized.endsWith('token');
}
function redact(value, trail) {
  if (Array.isArray(value)) return value.map((item, index) => redact(item, trail + '[' + index + ']'));
  if (!value || typeof value !== 'object') return value;
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    const keyPath = trail ? trail + '.' + key : key;
    if (sensitiveKey(key) && typeof item !== 'boolean' && item !== null) {
      if (typeof item === 'string' && item.length === 0) { output[key] = item; continue; }
      output[key] = '[redacted]';
      if (redactedFields.length < 50 && !redactedFields.includes(keyPath)) redactedFields.push(keyPath);
      continue;
    }
    output[key] = redact(item, keyPath);
  }
  return output;
}
const redacted = redact(body, '');
const serialized = JSON.stringify(redacted);
const meta = { method: 'GET', path, query, redactedFields };
if (JSON.stringify(meta).length + serialized.length + RESERVE_CHARS <= MAX_OUTPUT_CHARS) {
  print({ worklite: { type: 'snapshot' }, data: { ...meta, truncated: false, body: redacted } });
} else {
  const note = 'The response body exceeded the size limit; narrow the request with filters, limit or cursor. bodyPreview is a character prefix and may cut JSON mid-structure.';
  const probe = { ...meta, truncated: true, bodyCharacters: serialized.length, maxCharacters: MAX_OUTPUT_CHARS, bodyPreview: '', note };
  const available = Math.max(0, MAX_OUTPUT_CHARS - RESERVE_CHARS - JSON.stringify(probe).length);
  print({ worklite: { type: 'snapshot' }, data: { ...probe, bodyPreview: serialized.slice(0, available) } });
}
`;
}
