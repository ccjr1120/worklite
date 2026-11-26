import { type generateText, type LanguageModel, NoOutputGeneratedError, streamText, wrapLanguageModel } from 'ai';
import {
  IncompleteAgentStreamError,
  isRetryableGatewayError,
  isTransportFailure,
  modelFailure,
  ModelGatewayError,
} from './errors.ts';
import { asRecord } from './json-utils.ts';
import type { GenerateAgentStepRequest, ModelCandidate } from './types.ts';

export const AGENT_MODEL_TIMEOUT_MS = 120_000;

export function withWorkflowAgentStreamTransport(model: LanguageModel, signal?: AbortSignal): LanguageModel {
  return wrapLanguageModel({
    model: model as never,
    middleware: {
      specificationVersion: 'v4',
      wrapStream: async ({ doStream, doGenerate }) => {
        let firstAttempt: Awaited<ReturnType<typeof doStream>> | undefined;
        let attempt = 0;
        const maxAttempts = 3;
        for (; attempt < maxAttempts; attempt += 1) {
          signal?.throwIfAborted();
          try {
            firstAttempt = await doStream();
            break;
          } catch (error) {
            if (attempt + 1 >= maxAttempts || signal?.aborted || !isRetryableGatewayError(error)) throw modelFailure(error, error);
            await abortableDelay(Math.min(250 * 2 ** attempt, 2_000), signal);
          }
        }
        const initial = firstAttempt;
        if (!initial) throw new Error('The provider returned no usable model output.');
        const stream = new ReadableStream<unknown>({
          start(controller) {
            void (async () => {
              let emitted = false;
              let preamble: unknown[] = [];
              let failure: unknown;
              for (let retryAttempt = attempt; retryAttempt < maxAttempts; retryAttempt += 1) {
                failure = undefined;
                const reader = (retryAttempt === attempt ? initial : await doStream()).stream.getReader();
                preamble = emitted ? [] : [];
                try {
                  for (;;) {
                    const chunk = await reader.read();
                    if (chunk.done) break;
                    const part = chunk.value as Record<string, unknown> | undefined;
                    const type = part?.type;
                    if (!part) {
                      if (emitted) controller.enqueue(part);
                      else preamble.push(part);
                      continue;
                    }
                    if (type === 'error') {
                      failure = part.error;
                      break;
                    }
                    if (type === 'text-delta' || type === 'tool-input-start' || type === 'tool-input-delta' || type === 'tool-call') {
                      emitted = true;
                      for (const queuedPart of preamble) controller.enqueue(queuedPart);
                      preamble = [];
                      controller.enqueue(part);
                      continue;
                    }
                    if (!emitted) preamble.push(part);
                    else controller.enqueue(part);
                  }
                  if (emitted) {
                    if (failure) throw failure;
                    return;
                  }
                  failure ??= new NoOutputGeneratedError({ message: 'The provider returned no usable model output.' });
                  if (retryAttempt + 1 < maxAttempts && signal?.aborted !== true && isRetryableGatewayError(failure)) {
                    await abortableDelay(Math.min(250 * 2 ** retryAttempt, 2_000), signal);
                    continue;
                  }
                  if (signal?.aborted || !NoOutputGeneratedError.isInstance(failure)) throw failure;
                  const generated = await doGenerate();
                  for (const part of generatedResultToStreamParts(generated)) controller.enqueue(part);
                  return;
                } catch (error) {
                  failure = error;
                  if (emitted) throw modelFailure(error, error);
                  if (retryAttempt + 1 < maxAttempts && !signal?.aborted && isRetryableGatewayError(error)) {
                    await abortableDelay(Math.min(250 * 2 ** retryAttempt, 2_000), signal);
                    continue;
                  }
                  if (!signal?.aborted && NoOutputGeneratedError.isInstance(error)) {
                    try {
                      const generated = await doGenerate();
                      for (const part of generatedResultToStreamParts(generated)) controller.enqueue(part);
                      return;
                    } catch (fallbackError) {
                      throw modelFailure(fallbackError, failure);
                    }
                  }
                  throw modelFailure(error, failure);
                }
              }
              throw modelFailure(failure, failure);
            })().then(() => {
              controller.close();
            }).catch((error) => controller.error(error));
          },
        });
        return {
          stream: stream as never,
          ...(initial.request ? { request: initial.request } : {}),
          ...(initial.response ? { response: initial.response } : {}),
        };
      },
    },
  }) as LanguageModel;
}

function generatedResultToStreamParts(generated: {
  content: Iterable<unknown>;
  finishReason: { unified: string; raw: string | undefined };
  usage: unknown;
  providerMetadata?: unknown;
  response?: object;
}): Array<unknown> {
  const parts: Array<unknown> = [{ type: 'stream-start', warnings: [] }];
  if (generated.response) {
    parts.push({ type: 'response-metadata', ...generated.response });
  }
  for (const value of generated.content) {
    const content = asRecord(value);
    if (!content) continue;
    if (content.type === 'text') {
      const id = 'fallback-text';
      parts.push({ type: 'text-start', id });
      parts.push({ type: 'text-delta', id, delta: content.text });
      parts.push({ type: 'text-end', id });
      continue;
    }
    if (content.type === 'reasoning') {
      const id = typeof content.id === 'string' ? content.id : 'fallback-reasoning';
      parts.push({ type: 'reasoning-start', id });
      if (typeof content.text === 'string') parts.push({ type: 'reasoning-delta', id, delta: content.text });
      parts.push({ type: 'reasoning-end', id });
      continue;
    }
    parts.push(content);
  }
  parts.push({
    type: 'finish',
    usage: generated.usage,
    finishReason: generated.finishReason,
    ...(generated.providerMetadata ? { providerMetadata: generated.providerMetadata } : {}),
  });
  return parts;
}

const FALLBACK_ELIGIBLE_STATUS_CODES = new Set([408, 409, 429, 500, 502, 503, 504]);

// Decides whether a candidate switch is worth trying after a candidate's own internal
// same-model retry (generateAgentWithRetry, withWorkflowAgentStreamTransport) is exhausted.
// A status-bearing failure is judged on that status, exactly like isRetryableGatewayError;
// a provider that never returned output (NoOutputGeneratedError, wrapped with no status) is
// treated the same way, since it is already a transient failure class in this design. A
// request-shape error (context length, invalid/incomplete tool request) is never eligible:
// another model would fail the same way.
function isFallbackEligible(error: unknown): boolean {
  if (error instanceof ModelGatewayError) {
    if (error.code === 'INVALID_REQUEST' || error.code === 'INVALID_TOOL_REQUEST' || error.code === 'INCOMPLETE_TOOL_REQUEST') return false;
    if (typeof error.statusCode === 'number') return FALLBACK_ELIGIBLE_STATUS_CODES.has(error.statusCode);
    return error.code === 'PROVIDER_REQUEST_FAILED';
  }
  return isRetryableGatewayError(error);
}

// Tries each candidate in order, switching only on a fallback-eligible failure. The combined
// message names every attempted model and its own failure reason so a caller's error already
// states what was tried, without a separate inspection step.
export async function withModelFallback<T>(
  candidates: readonly ModelCandidate[],
  attempt: (candidate: ModelCandidate) => Promise<T>,
  mayFallback: () => boolean = () => true,
): Promise<T> {
  const failures: Array<{ model: string; reason: string }> = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    try {
      return await attempt(candidate);
    } catch (error) {
      const label = `${candidate.provider.gatewayProviderName ?? candidate.provider.id}/${candidate.model}`;
      failures.push({ model: label, reason: error instanceof Error ? error.message : String(error) });
      if (!mayFallback() || !isFallbackEligible(error) || index === candidates.length - 1) {
        if (failures.length === 1) throw error;
        throw new ModelGatewayError('PROVIDER_REQUEST_FAILED', `所有候选模型均失败：${failures.map((failure) => `${failure.model}（${failure.reason}）`).join('；')}`);
      }
    }
  }
  throw new ModelGatewayError('PROVIDER_REQUEST_FAILED', 'No model candidate was attempted.');
}

export async function generateAgentWithRetry(
  request: Parameters<typeof streamText>[0],
  listeners: GenerateAgentStepRequest,
  protocol: 'responses' | 'messages' | 'chat',
  onReplayUnsafe: () => void,
): Promise<Awaited<ReturnType<typeof generateText>>> {
  const signal = listeners.abortSignal;
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    let replayUnsafe = false;
    const markReplayUnsafe = () => {
      replayUnsafe = true;
      onReplayUnsafe();
    };
    let streamError: unknown;
    let terminalEvent: 'response.completed' | 'response.incomplete' | 'response.failed' | undefined;
    try {
      // The Responses adapter synthesizes a finish at EOF. Read its protocol events
      // before the SDK normalizes the finish reason.
      const model = protocol !== 'responses' ? request.model : wrapLanguageModel({
        model: request.model as never,
        middleware: {
          specificationVersion: 'v4',
          wrapStream: async ({ model, params }) => {
            const output = await model.doStream({ ...params, includeRawChunks: true });
            return { ...output, stream: output.stream.pipeThrough(new TransformStream({
              transform(part, controller) {
                if (part.type !== 'raw') { controller.enqueue(part); return; }
                const event = asRecord(part.rawValue);
                const type = event?.type;
                if (type === 'response.output_item.done' && asRecord(event?.item)?.type === 'function_call') markReplayUnsafe();
                if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') terminalEvent = type;
              },
            })) };
          },
        },
      });
      const result = streamText({
        ...request,
        model,
        timeout: { firstChunkMs: AGENT_MODEL_TIMEOUT_MS, chunkMs: AGENT_MODEL_TIMEOUT_MS },
        onError: ({ error }) => {
          streamError ??= error;
        },
      });
      // Reasoning and partial tool inputs are observations; no tool executes until this
      // method returns. Retry a transport failure there, but never replay answer text
      // or a completed tool call already exposed to a listener.
      for await (const part of result.fullStream) {
        if (part.type === 'text-delta' || part.type === 'tool-call') {
          markReplayUnsafe();
          if (part.type === 'text-delta') await listeners.onTextDelta?.(part.text);
        } else if (part.type === 'reasoning-delta') await listeners.onReasoningDelta?.(part.text);
        else if (part.type === 'tool-input-start') await listeners.onToolInputStart?.({ toolCallId: part.id, toolName: part.toolName });
        else if (part.type === 'tool-input-delta') await listeners.onToolInputDelta?.({ toolCallId: part.id, delta: part.delta });
        else if (part.type === 'abort' && !signal?.aborted) streamError ??= new DOMException(part.reason, 'TimeoutError');
      }
      signal?.throwIfAborted();
      if (streamError !== undefined) throw streamError;
      const [text, toolCalls, responseMessages, finishReason, rawFinishReason, usage, reasoningText] = await Promise.all([result.text, result.toolCalls, result.responseMessages, result.finishReason, result.rawFinishReason, result.totalUsage, result.reasoningText]);
      // Compatible Chat Completions providers may omit [DONE] after a valid finish_reason.
      // The Anthropic adapter only emits a finish after message_stop.
      const hasTerminal = protocol === 'responses' ? Boolean(terminalEvent) : Boolean(rawFinishReason);
      if (!hasTerminal) throw new IncompleteAgentStreamError();
      if (finishReason === 'error' || terminalEvent === 'response.failed') {
        throw new ModelGatewayError('PROVIDER_REQUEST_FAILED', 'The model provider reported a failed response.');
      }
      if (terminalEvent === 'response.incomplete' && finishReason !== 'length' && finishReason !== 'content-filter') {
        throw new ModelGatewayError('PROVIDER_REQUEST_FAILED', 'The model provider reported an incomplete response.');
      }
      return { text, toolCalls, responseMessages, finishReason, usage, reasoningText } as Awaited<ReturnType<typeof generateText>>;
    } catch (error) {
      const failure = streamError !== undefined && NoOutputGeneratedError.isInstance(error) ? streamError
        : protocol === 'messages' && replayUnsafe && NoOutputGeneratedError.isInstance(error) ? new IncompleteAgentStreamError()
          : error;
      signal?.throwIfAborted();
      if (attempt >= 2 || replayUnsafe || (!isTransportFailure(failure) && !isRetryableGatewayError(failure))) {
        if (failure === streamError && streamError !== undefined) {
          const mapped = modelFailure(failure, failure);
          if (mapped instanceof ModelGatewayError) throw mapped;
          throw new ModelGatewayError('PROVIDER_REQUEST_FAILED', 'The model provider sent an invalid response stream.');
        }
        throw failure;
      }
      await abortableDelay(Math.min(250 * 2 ** attempt, 2_000), signal);
    }
  }
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}
