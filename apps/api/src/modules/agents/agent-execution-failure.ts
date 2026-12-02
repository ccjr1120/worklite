import { ServiceUnavailableException } from '@nestjs/common';
import type { AgentExecutionErrorCode, AgentExecutionPhase } from '@worklite/contracts';
import { ModelGatewayError } from '@worklite/model-gateway';

export type ExecutionFailure = { message: string; code: AgentExecutionErrorCode; phase: AgentExecutionPhase };

export function executionFailure(error: unknown): ExecutionFailure {
  if (error instanceof Error && error.message === 'The Agent reached its maximum tool rounds for this turn.') {
    return { code: 'too_many_tool_calls', phase: 'model', message: '本轮已达到工具调用上限。已有结果保存在执行记录中，请发送一条新消息指定要继续的步骤。' };
  }
  if (error instanceof ModelGatewayError) {
    if (error.code === 'INCOMPLETE_TOOL_REQUEST') return { message: error.message, code: 'incomplete_tool_request', phase: 'model' };
    if (error.code === 'INVALID_TOOL_REQUEST') return { message: error.message, code: 'invalid_tool_request', phase: 'model' };
    if (error.code === 'INVALID_PROVIDER') return { message: 'The Agent provider configuration is invalid. Check the provider settings and try again.', code: 'provider', phase: 'model' };
    if (error.code === 'PROVIDER_REQUEST_FAILED') return { message: error.message, code: 'provider_request', phase: 'model' };
    if (error.code === 'INVALID_REQUEST') return { message: error.message, code: 'invalid_request', phase: 'model' };
  }
  if (error instanceof ServiceUnavailableException && error.message === 'WorkLite Gateway is unavailable.') return { message: 'WorkLite Gateway is unavailable. Retry after it recovers.', code: 'provider_request', phase: 'model' };
  if (error instanceof Error && error.name === 'AI_MissingToolResultsError') return { message: 'The Agent conversation was missing a tool result. Retry repairs the recorded tool exchange before contacting the model.', code: 'missing_tool_results', phase: 'model' };
  if (error instanceof Error && error.message === 'Skill execution failed') return { message: 'The Agent Skill script could not be completed.', code: 'skill', phase: 'skill' };
  if (error instanceof Error && (
    /\b(?:HTTP(?:\/\d+(?:\.\d+)?)?\s+(?:status(?: code)?[ :]+)?|(?:unexpected |response )?status(?: code)?[ :=]+)(?:403|500)\b/i.test(error.message)
    || /\b(?:403 Forbidden|500 Internal Server Error|TLS (?:handshake|connection|error)|TLSv1(?:\.\d+)? alert|SSL certificate problem)\b/i.test(error.message)
  )) return { message: error.message, code: 'provider_request', phase: 'model' };
  // Context compaction failures (native-context.ts) are self-explanatory and never retained the
  // original history on disk when they throw, so the message is safe and useful to surface
  // verbatim instead of folding into the generic internal-error bucket below.
  if (error instanceof Error && /context (summary|checkpoint|cannot be reduced|remains too large|budget)/i.test(error.message)) return { message: error.message, code: 'invalid_request', phase: 'model' };
  return { message: 'The Agent could not complete this turn because an internal execution error occurred. Retry the request.', code: 'internal', phase: 'model' };
}

export function executionFailureSource(error: unknown): string {
  const name = error instanceof Error && /^[A-Za-z0-9_.-]+$/.test(error.name) ? error.name : typeof error;
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  // SQLite codes identify lock/snapshot failures without exposing SQL, inputs or credentials.
  return typeof code === 'string' && /^SQLITE_[A-Z_]+$/.test(code) ? `${name}:${code}` : name;
}
