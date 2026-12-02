import { isContextOverflow } from './context-recovery.ts';
import { APICallError, NoOutputGeneratedError, RetryError } from 'ai';

export class ModelGatewayError extends Error {
  readonly code: 'INVALID_PROVIDER' | 'INVALID_REQUEST' | 'INVALID_TOOL_REQUEST' | 'INCOMPLETE_TOOL_REQUEST' | 'PROVIDER_REQUEST_FAILED';
  // The upstream HTTP status, when known, carried past modelFailure()'s wrapping so the
  // candidate-fallback loop can classify retryability without re-inspecting the AI SDK error.
  statusCode?: number;

  constructor(code: ModelGatewayError['code'], message: string) {
    super(message);
    this.name = 'ModelGatewayError';
    this.code = code;
  }
}

export class IncompleteAgentStreamError extends ModelGatewayError {
  constructor() {
    super('PROVIDER_REQUEST_FAILED', 'The model response stream ended before its completion signal.');
  }
}

// A JSON-output Agent ended with text that holds no JSON value. The text is kept so a caller with
// a correction loop can show the model what it returned instead of failing outright.
export class AgentJsonOutputError extends Error {
  readonly output: string;

  constructor(output: string) {
    super('Agent JSON output requires valid JSON.');
    this.name = 'AgentJsonOutputError';
    this.output = output;
  }
}

// The model hit the request's max output tokens before finishing a JSON reply. Retrying the
// same request reproduces it, so callers report it instead of re-running unchanged.
export class AgentOutputTruncatedError extends Error {
  readonly model: string;
  readonly maxOutputTokens: number | undefined;

  constructor(model: string, maxOutputTokens: number | undefined) {
    super(`模型 ${model} 的输出达到单次上限 ${maxOutputTokens ?? '模型自身限制'} tokens（finishReason=length，思考 token 也计入此上限），JSON 结果被截断。请提高节点的 maxOutputTokens，或缩短要求一次输出的内容。`);
    this.name = 'AgentOutputTruncatedError';
    this.model = model;
    this.maxOutputTokens = maxOutputTokens;
  }
}

export function modelFailure(error: unknown, streamCause: unknown): Error {
  if (error instanceof ModelGatewayError) return error;
  if ([error, streamCause].some(isContextOverflow)) {
    return new ModelGatewayError('INVALID_REQUEST', '模型服务拒绝了超出上下文容量的请求，自动整理未能完成。完整执行记录已保留；请检查当前输入或历史记录后继续，原样重试不会解决问题。');
  }
  // The AI SDK's own retries wrap the provider error in a RetryError; the status lives on its last error.
  const unwrap = (value: unknown) => RetryError.isInstance(value) ? value.lastError : value;
  const [providerError, providerStreamCause] = [unwrap(error), unwrap(streamCause)];
  const cause = APICallError.isInstance(providerStreamCause) ? providerStreamCause : APICallError.isInstance(providerError) ? providerError : undefined;
  const status = cause?.statusCode;
  if (status) {
    const detail = providerErrorMessage(cause.responseBody);
    const hint = status === 401 || status === 403 ? '请检查 Provider 凭据和模型访问权限。'
      : status === 429 ? '请检查额度或限流恢复时间。' : '';
    const failure = new ModelGatewayError('PROVIDER_REQUEST_FAILED', `模型服务请求失败（HTTP ${status}）${detail ? `：${detail}` : ''}${hint ? ' ' + hint : detail ? '' : '，请稍后重试。'}`);
    failure.statusCode = status;
    return failure;
  }
  if (isTransportFailure(providerError) || isTransportFailure(providerStreamCause)) {
    return new ModelGatewayError('PROVIDER_REQUEST_FAILED', '模型服务响应流中断或超时，请稍后重试。');
  }
  if (NoOutputGeneratedError.isInstance(error)) {
    return new ModelGatewayError('PROVIDER_REQUEST_FAILED', '模型服务未返回可用内容，请检查连接和模型能力后重试。');
  }
  return error instanceof Error ? error : new Error('The model request failed.');
}

// The provider's own error message (for example an exhausted quota and when it resets), with
// credentials and request ids left to the Gateway logs. Bounded so it stays one readable line.
function providerErrorMessage(responseBody: string | undefined): string | null {
  if (!responseBody) return null;
  let message: unknown;
  try {
    const parsed = JSON.parse(responseBody) as { error?: { message?: unknown } | string; message?: unknown };
    message = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message;
  } catch {
    return null;
  }
  if (typeof message !== 'string' || !message.trim()) return null;
  const text = message.replace(/^openai error:\s*/i, '').replace(/\s*Request id:\s*\S+\s*$/i, '').replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

export function isTransportFailure(error: unknown): boolean {
  if (error instanceof IncompleteAgentStreamError || (error instanceof DOMException && error.name === 'TimeoutError')) return true;
  let cause = error;
  for (let depth = 0; depth < 6 && cause && typeof cause === 'object'; depth += 1) {
    const record = cause as { code?: unknown; cause?: unknown };
    if (typeof record.code === 'string' && /^(UND_ERR_(BODY_TIMEOUT|HEADERS_TIMEOUT|CONNECT_TIMEOUT|SOCKET)|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)$/.test(record.code)) return true;
    if (cause instanceof TypeError && /^(terminated|fetch failed)$/i.test(cause.message)) return true;
    cause = record.cause;
  }
  return false;
}

export function isRetryableGatewayError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (error instanceof DOMException && error.name === 'TimeoutError') return true;
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  const status = record.statusCode ?? record.status ?? (record.response && typeof record.response === 'object' ? (record.response as Record<string, unknown>).status : undefined);
  return typeof status === 'number' && [408, 409, 429, 500, 502, 503, 504].includes(status);
}
