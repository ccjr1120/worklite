import { InvalidToolInputError, JSONParseError } from 'ai';
import type { AgentStepResult, GatewayToolDefinition, WorkflowAgentToolCall } from './types.ts';
import { ModelGatewayError } from './errors.ts';
import { asRecord } from './json-utils.ts';

export function normalizeWorkflowSkillCall(
  toolCallId: string,
  input: { skillId: string; scriptPath: string; arguments: string[] },
): WorkflowAgentToolCall {
  const skillId = requiredString(input?.skillId, 200);
  const scriptPath = requiredString(input?.scriptPath, 240);
  const argumentsValue = argumentArray(input?.arguments);
  if (!skillId || !scriptPath || !argumentsValue) {
    throw new ModelGatewayError('INVALID_TOOL_REQUEST', 'The model returned an invalid Skill request. Skill arguments must be scalar command-line values.');
  }
  return { toolCallId, toolName: 'skill_script', input, skillId, scriptPath, arguments: argumentsValue };
}

/**
 * A small JSON Schema subset check (type, enum, const, required, properties, additionalProperties,
 * items, string/number/array bounds, anyOf/oneOf). It reports only definite violations, so a
 * schema feature it does not understand never rejects a call.
 */
export function toolInputIssues(value: unknown, schema: Record<string, unknown>, path = '$'): Array<{ path: string; rule: string }> {
  const issues: Array<{ path: string; rule: string }> = [];
  const fail = (rule: string) => issues.push({ path, rule });
  const branches = (Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null) as Array<Record<string, unknown>> | null;
  if (branches && branches.length && !branches.some((branch) => branch && typeof branch === 'object' && toolInputIssues(value, branch, path).length === 0)) fail(Array.isArray(schema.anyOf) ? 'anyOf' : 'oneOf');
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  const matches = (type: unknown) => type === 'null' ? value === null : type === 'array' ? Array.isArray(value)
    : type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
      : type === 'integer' ? typeof value === 'number' && Number.isInteger(value) : typeof value === type;
  if (types.length && !types.some(matches)) { fail(`type:${types.join('|')}`); return issues; }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => JSON.stringify(entry) === JSON.stringify(value))) fail('enum');
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) fail('const');
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) fail('minLength');
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) fail('maxLength');
    if (typeof schema.pattern === 'string') {
      try { if (!new RegExp(schema.pattern, 'u').test(value)) fail('pattern'); } catch { /* unsupported pattern syntax */ }
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) fail('minimum');
    if (typeof schema.maximum === 'number' && value > schema.maximum) fail('maximum');
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) fail('minItems');
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) fail('maxItems');
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) value.forEach((item, index) => issues.push(...toolInputIssues(item, schema.items as Record<string, unknown>, `${path}[${index}]`)));
  } else if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties && typeof schema.properties === 'object' ? schema.properties : {}) as Record<string, Record<string, unknown>>;
    for (const key of Array.isArray(schema.required) ? schema.required : []) if (typeof key === 'string' && !(key in record)) issues.push({ path: `${path}.${key}`, rule: 'required' });
    for (const key of Object.keys(record)) {
      if (properties[key] && typeof properties[key] === 'object') issues.push(...toolInputIssues(record[key], properties[key], `${path}.${key}`));
      else if (schema.additionalProperties === false) issues.push({ path: `${path}.${key}`, rule: 'additionalProperties' });
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') issues.push(...toolInputIssues(record[key], schema.additionalProperties as Record<string, unknown>, `${path}.${key}`));
    }
  }
  return issues;
}

function boundedString(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' && value.length <= maxLength ? value.trim() : null;
}

function requiredString(value: unknown, maxLength: number): string | null {
  const normalized = boundedString(value, maxLength);
  return normalized ? normalized : null;
}

function argumentArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean')) return null;
  return value.map(String);
}

export const CALL_TOOL_NAME = 'call_tool';

export const CALL_TOOL_DEFINITION: GatewayToolDefinition = {
  name: CALL_TOOL_NAME,
  description: 'Call a tool previously loaded with load_tool. name is its exact name; arguments must match the inputSchema load_tool returned.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['name', 'arguments'], properties: { name: { type: 'string', minLength: 1 }, arguments: { type: 'object' } } },
};

/** The tool a model call actually targets: a call_tool dispatch resolves to its inner tool and arguments. */
export function dispatchedToolCall(toolName: string, input: unknown): { toolName: string; input: unknown } {
  if (toolName !== CALL_TOOL_NAME) return { toolName, input };
  const record = asRecord(input);
  return typeof record?.name === 'string' && record.name ? { toolName: record.name, input: record.arguments ?? {} } : { toolName, input };
}

export function normalizeAgentToolCall(call: { toolCallId: string; toolName: string; input: unknown }, tools: Record<string, unknown>, typedScripts: ReadonlyMap<string, { skillId: string; path: string }>): AgentStepResult['toolCalls'] {
  const invalid = classifyInvalidToolRequest([call]);
  if (invalid) return [{ ...call, normalizationFailure: invalid.code }];
  if (!tools[call.toolName]) return [{ ...call, normalizationFailure: 'TOOL_UNKNOWN' }];
  // A typed script tool runs as the same skill_script invocation, with its JSON object as the single argument.
  const typedScript = typedScripts.get(call.toolName);
  if (typedScript) {
    return [{ toolCallId: call.toolCallId, toolName: 'skill_script', modelToolName: call.toolName, input: call.input, skillId: typedScript.skillId, scriptPath: typedScript.path, arguments: [JSON.stringify(call.input ?? {})] }];
  }
  if (call.toolName !== 'skill_script') return [{ toolCallId: call.toolCallId, toolName: call.toolName, input: call.input }];
  const input = asRecord(call.input);
  const skillId = requiredString(input?.skillId, 200);
  const scriptPath = requiredString(input?.scriptPath, 240);
  const argumentsValue = argumentArray(input?.arguments);
  if (!skillId || !scriptPath || !argumentsValue) {
    return [{ ...call, normalizationFailure: 'INVALID_TOOL_REQUEST' }];
  }
  return [{ toolCallId: call.toolCallId, toolName: 'skill_script', input: call.input, skillId, scriptPath, arguments: argumentsValue }];
}

export function classifyInvalidToolRequest(calls: readonly unknown[]): ModelGatewayError | null {
  for (const value of calls) {
    const call = asRecord(value);
    if (call?.invalid !== true) continue;
    const error = call.error;
    const cause = InvalidToolInputError.isInstance(error) ? error.cause : null;
    if (JSONParseError.isInstance(cause) && isUnexpectedJsonEnd(cause.cause)) {
      return new ModelGatewayError('INCOMPLETE_TOOL_REQUEST', 'The model returned an incomplete Skill request. Its JSON ended before the request was complete.');
    }
    return new ModelGatewayError('INVALID_TOOL_REQUEST', 'The model returned an invalid Skill request. Its arguments could not be parsed or did not match the required structure.');
  }
  return null;
}

function isUnexpectedJsonEnd(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /unterminated|string in json at position|unexpected end|end of json/i.test(error.message);
}
