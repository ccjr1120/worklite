import { modelRequestParameters, type ModelParameters } from '@worklite/contracts';
import { isContextOverflow, withContextRecovery, type ContextCheckpointWriter } from './context-recovery.ts';
export type { ContextCheckpoint, ContextCheckpointWriter } from './context-recovery.ts';
export { DEFAULT_CONTEXT_WINDOW, estimateModelCost, modelCatalogEntry, modelContextWindow, type ModelCatalogEntry } from './model-catalog.ts';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { APICallError, generateText, InvalidToolInputError, isStepCount, JSONParseError, jsonSchema, NoOutputGeneratedError, Output, RetryError, streamText, ToolLoopAgent, tool, wrapLanguageModel, type LanguageModel, type LanguageModelCallEndEvent, type LanguageModelUsage, type ModelMessage, type PrepareStepFunction, type ToolExecutionEndEvent, type ToolSet } from 'ai';
import { gatewayAttributionHeaders, type GatewayCorrelation } from './attribution.ts';

// Anthropic requires max_tokens, so retain a protocol default unless explicitly
// configured. OpenAI/Codex requests omit an artificial local output ceiling.
const DEFAULT_ANTHROPIC_MAX_OUTPUT_TOKENS = 64_000;
const AGENT_MODEL_TIMEOUT_MS = 120_000;

function defaultMaxOutputTokens(provider: ModelProviderConfig): number | undefined {
  return provider.adapter === 'anthropic' ? DEFAULT_ANTHROPIC_MAX_OUTPUT_TOKENS : undefined;
}

export type ModelProviderConfig =
  | {
      id: string;
      adapter: 'anthropic';
      apiKey: string;
      baseURL?: string;
      headers?: Readonly<Record<string, string>>;
      gatewayProviderName?: string;
      operation?: 'messages';
    }
  | {
      id: string;
      adapter: 'openai' | 'codex';
      apiKey: string;
      baseURL?: string;
      headers?: Readonly<Record<string, string>>;
      gatewayProviderName?: string;
      operation?: 'chat/completions' | 'responses';
    };

export type GatewayMessage = {
  role: 'user' | 'assistant';
  content: string;
};

// Everything a user message can carry. Plain text is the ordinary case; the ordered part array
// exists for a turn that also carries images the user attached, which only the user role may hold
// because assistant text and tool results are always text on this boundary.
export type GatewayUserContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; image: string; mediaType: string };

// Provider replay metadata (Anthropic thinking signatures, OpenAI encrypted reasoning) is opaque
// and must round-trip unchanged; providers reject or lose reasoning continuity without it.
export type GatewayProviderOptions = Record<string, Record<string, unknown>>;

export type GatewayReasoningPart = { type: 'reasoning'; text: string; providerOptions?: GatewayProviderOptions };

export type GatewayAssistantPart =
  | { type: 'text'; text: string }
  | GatewayReasoningPart
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown };

export type GatewayAgentMessage =
  | { role: 'user'; content: string | GatewayUserContentPart[] }
  | { role: 'assistant'; content: GatewayAssistantPart[] }
  | { role: 'tool'; content: Array<{ type: 'tool-result'; toolCallId: string; toolName: string; output: GatewayToolResultOutput }> };

export type GatewayToolResultOutput = { type: 'text' | 'error-text'; value: string };

export { gatewayAttributionHeaders, type GatewayCorrelation } from './attribution.ts';

// A model configuration slot may declare one model or an ordered list of fallback candidates; a plain
// string is a one-element list. The Gateway tries each candidate in order and switches to the next only
// on a retryable failure (network/timeout/429/5xx), never on a request-shape error.
export type PublicModelList = string | readonly string[];

export function normalizePublicModelList(value: PublicModelList): string[] {
  const list = Array.isArray(value) ? value : [value];
  return [...new Set(list.map((entry) => entry.trim()).filter(Boolean))];
}

export type ModelCandidate = { provider: ModelProviderConfig; model: string; modelParameters?: ModelParameters };

export type GenerateAgentStepRequest = {
  candidates: readonly ModelCandidate[];
  systemPrompt: string;
  jsonOutput?: boolean;
  correlation?: GatewayCorrelation;
  messages: readonly GatewayAgentMessage[];
  // A script with a typed tool is offered as that tool instead of through the generic skill_script selector.
  skillScripts: Array<{ skillId: string; skillName: string; path: string; tool?: GatewayToolDefinition }>;
  builtinTools?: readonly GatewayToolDefinition[];
  mcpTools?: readonly GatewayToolDefinition[];
  maxToolRounds?: number;
  parallelToolCalls?: boolean;
  // Keeps the tool definitions the history refers to but forbids new calls, for a final
  // answer-only step once the caller's tool budget is spent.
  toolsDisabled?: boolean;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  abortSignal?: AbortSignal;
  onTextDelta?: (delta: string) => void | Promise<void>;
  onReasoningDelta?: (delta: string) => void | Promise<void>;
  onToolInputStart?: (event: { toolCallId: string; toolName: string }) => void | Promise<void>;
  onToolInputDelta?: (event: { toolCallId: string; delta: string }) => void | Promise<void>;
  onContextCheckpoint?: ContextCheckpointWriter;
  onMessages?: (messages: GatewayAgentMessage[]) => void | Promise<void>;
  /** Stable per-conversation key so OpenAI-compatible providers route to the same prompt cache. */
  promptCacheKey?: string;
};

export type GatewayToolDefinition = {
  executionMode?: 'parallel' | 'sequential';
  concurrency?: { namespace: string; keyFields: string[] };
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type AgentStepResult = {
  text: string;
  responseMessages: GatewayAgentMessage[];
  toolCalls: Array<{ toolCallId: string; toolName: string; input: unknown; skillId?: string; scriptPath?: string; arguments?: string[]; modelToolName?: string; normalizationFailure?: string; rejection?: string }>;
  finishReason: string | null;
  contextDropped: number;
  reasoningText: string;
  usage: ModelUsage;
};

export type WorkflowAgentToolCall = {
  toolCallId: string;
  toolName: string;
  input: unknown;
  skillId?: string;
  scriptPath?: string;
  arguments?: string[];
};

export type WorkflowAgentToolResult = {
  type: 'text' | 'error-text';
  value: string;
};

export type WorkflowAgentRound = {
  usage?: ModelUsage;
  round: number;
  model: string;
  finishReason: string | null;
  toolCalls: number;
  contextDropped: number;
};

export type RunWorkflowAgentRequest = {
  onContextCheckpoint?: ContextCheckpointWriter;
  candidates: readonly ModelCandidate[];
  systemPrompt: string;
  initialUserContent: string;
  initialMessages?: readonly GatewayAgentMessage[];
  onMessages?: (messages: GatewayAgentMessage[]) => void | Promise<void>;
  jsonOutput?: boolean;
  correlation?: GatewayCorrelation;
  skillScripts: Array<{ skillId: string; skillName: string; path: string }>;
  builtinTools?: readonly GatewayToolDefinition[];
  mcpTools: readonly GatewayToolDefinition[];
  maxToolRounds: number;
  // Tool round at which the loop tells the model how many rounds remain so it converges early.
  budgetReminderAtRound?: number;
  maxToolCalls?: number;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  abortSignal?: AbortSignal;
  onTextDelta?: (delta: string) => void | Promise<void>;
  onModelRound?: (round: WorkflowAgentRound) => void | Promise<void>;
  executeTool: (call: WorkflowAgentToolCall) => Promise<WorkflowAgentToolResult>;
};

export type WorkflowAgentLoopResult = {
  text: string;
};

export type StreamTextRequest = {
  candidates: readonly ModelCandidate[];
  systemPrompt?: string;
  messages: readonly GatewayMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  correlation?: GatewayCorrelation;
  abortSignal?: AbortSignal;
};

export type ModelUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
};

export type ModelResult = {
  text: string;
  usage: ModelUsage;
  finishReason: string | null;
};

export type ModelStream = {
  textStream: AsyncIterable<string>;
  result: Promise<ModelResult>;
};

export interface ModelGateway {
  streamText(request: StreamTextRequest): ModelStream;
  generateAgentStep(request: GenerateAgentStepRequest): Promise<AgentStepResult>;
  runWorkflowAgent(request: RunWorkflowAgentRequest): Promise<WorkflowAgentLoopResult>;
}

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

class IncompleteAgentStreamError extends ModelGatewayError {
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

export class AiSdkModelGateway implements ModelGateway {
  streamText(request: StreamTextRequest): ModelStream {
    // No fallback loop here by design, not by omission: ModelStream hands back a synchronous
    // textStream before any provider failure can occur, so switching candidates after a failed
    // attempt would mean buffering the whole stream before yielding the first chunk (the
    // withWorkflowAgentStreamTransport approach), defeating the point of streaming. streamText's
    // only caller today (Chat's /summarize) resolves exactly one model, so only the first
    // candidate is attempted; a future caller that needs fallback here should get a buffered
    // variant rather than bolting a loop onto this streaming path.
    const first = request.candidates[0]!;
    const model = resolveModel(first.provider, first.model, request.correlation, first.modelParameters);
    const messages = toModelMessages(request.messages);
    const result = streamText({
      model,
      system: request.systemPrompt,
      messages,
      temperature: request.temperature,
      maxOutputTokens: request.maxOutputTokens,
      abortSignal: request.abortSignal,
    });

    return {
      textStream: result.textStream,
      result: Promise.all([result.text, result.usage, result.finishReason]).then(([text, usage, finishReason]) => ({
        text,
        usage: normalizeUsage(usage),
        finishReason,
      })),
    };
  }

  async generateAgentStep(request: GenerateAgentStepRequest): Promise<AgentStepResult> {
    const genericScripts = request.skillScripts.filter((script) => !script.tool);
    const typedScripts = new Map(request.skillScripts.flatMap((script) => script.tool ? [[script.tool.name, script] as const] : []));
    // Trimming only depends on the conversation, not the candidate, so it runs once outside the
    // fallback loop; everything that depends on the candidate's own adapter/protocol (tool strict
    // mode, provider options, model resolution) is rebuilt per attempt inside withModelFallback.
    const context = trimAgentMessages(request.systemPrompt, request.messages, request.maxContextTokens);
    let replayUnsafe = false;

    return withModelFallback(request.candidates, async (candidate) => {
      const model = withContextRecovery(resolveModel(candidate.provider, candidate.model, request.correlation, candidate.modelParameters), {
        getMessages: () => context.messages,
        setMessages: async (messages) => { context.messages = messages; await request.onMessages?.(messages); },
        archive: request.onContextCheckpoint, signal: request.abortSignal,
      });
      const useResponses = isResponsesProvider(candidate.provider);
      const skillScript = tool({
        description: 'Run one script from an assigned Skill package immediately on the WorkLite host. Select only an exact Skill id and script path from the assigned script list. arguments must be a command-line string array: use [] for a script with no input; for a JSON-input script use one serialized JSON string, never a nested object or array.',
        strict: useResponses ? false : undefined,
        inputSchema: jsonSchema<{ skillId: string; scriptPath: string; arguments: string[] }>({
          type: 'object',
          additionalProperties: false,
          required: ['skillId', 'scriptPath', 'arguments'],
          properties: {
            skillId: { type: 'string', enum: [...new Set(genericScripts.map((script) => script.skillId))] },
            scriptPath: { type: 'string', enum: genericScripts.map((script) => script.path) },
            arguments: { type: 'array', items: { type: 'string' } },
          },
        }),
      });
      const tools: Record<string, unknown> = {
        ...(genericScripts.length > 0 ? { skill_script: skillScript } : {}),
      };
      // Arguments are validated against each declared schema after parsing. A violation does not
      // fail the step: the call comes back with a field-level rejection the model can correct.
      const definitions = [...[...typedScripts.values()].map((script) => script.tool!), ...(request.builtinTools ?? []), ...(request.mcpTools ?? [])];
      const schemas = new Map<string, Record<string, unknown>>();
      for (const definition of definitions) {
        if (!definition.name || tools[definition.name]) continue;
        schemas.set(definition.name, definition.inputSchema);
        tools[definition.name] = tool({
          description: definition.description,
          strict: useResponses ? false : undefined,
          inputSchema: jsonSchema<Record<string, unknown>>(definition.inputSchema as never),
        });
      }
      const cacheBreakpoint = candidate.provider.adapter === 'anthropic' ? { anthropic: { cacheControl: { type: 'ephemeral' as const } } } : undefined;
      const openaiProviderOptions = {
        ...(candidate.provider.adapter === 'openai' ? { parallelToolCalls: request.parallelToolCalls ?? false } : {}),
        ...(useResponses ? { strictJsonSchema: false as const } : {}),
        // store:false keeps every Responses-protocol turn self-contained: we never send
        // conversation/previousResponseId, so a stored reasoning item would otherwise be
        // replayed as a server-side item_reference the next model step cannot resolve
        // (WorkLite never set one and most Responses-compatible gateways don't support it).
        ...(useResponses ? { store: false as const, include: ['reasoning.encrypted_content'] } : {}),
        ...(request.promptCacheKey && candidate.provider.adapter !== 'anthropic' ? { promptCacheKey: request.promptCacheKey } : {}),
      };
      const modelRequest = {
        model,
        // Anthropic caches by explicit breakpoints: one after the stable system prompt and tool
        // definitions, and one on the newest message so every step reuses the previous prefix.
        system: cacheBreakpoint ? { role: 'system' as const, content: request.systemPrompt, providerOptions: cacheBreakpoint } : request.systemPrompt,
        output: request.jsonOutput ? Output.json({ name: 'response' }) : undefined,
        messages: toSdkMessages(context.messages, cacheBreakpoint),
        tools: Object.keys(tools).length > 0 ? tools as never : undefined,
        // The Anthropic adapter implements 'none' by dropping every tool definition, which the
        // Messages API rejects when the history holds tool_use blocks; there the caller's
        // instruction alone asks for a text answer.
        ...(request.toolsDisabled && Object.keys(tools).length > 0 && candidate.provider.adapter !== 'anthropic' ? { toolChoice: 'none' as const } : {}),
        providerOptions: Object.keys(openaiProviderOptions).length > 0 ? { openai: openaiProviderOptions } : undefined,
        maxOutputTokens: request.maxOutputTokens ?? defaultMaxOutputTokens(candidate.provider),
        abortSignal: request.abortSignal,
      };

      let result: Awaited<ReturnType<typeof generateText>>;
      try {
        const protocol = useResponses ? 'responses' : candidate.provider.adapter === 'anthropic' ? 'messages' : 'chat';
        result = await generateAgentWithRetry(modelRequest as never, request, protocol, () => { replayUnsafe = true; });
      } catch (error) {
        if (!NoOutputGeneratedError.isInstance(error) || replayUnsafe || request.abortSignal?.aborted) throw modelFailure(error, error);
        try {
          result = await generateText({ ...modelRequest, timeout: AGENT_MODEL_TIMEOUT_MS } as never);
        } catch (fallbackError) {
          throw modelFailure(fallbackError, error.cause ?? error);
        }
      }

      return toAgentStepResult(result, tools, typedScripts, context.dropped, request.jsonOutput === true, schemas);
    }, () => !replayUnsafe && !request.abortSignal?.aborted);
  }

  // Wraps the whole tool loop per candidate, exactly like generateAgentStep: a fallback-eligible
  // failure restarts the entire attempt against the next candidate from the initial user content.
  // A failure that happens after a tool already executed (toolCallsUsed > 0) still restarts; a
  // restarted attempt can re-request and re-run the same tool, so a caller whose tools are not
  // idempotent can observe a duplicated side effect on fallback. This mirrors the accepted
  // same-candidate retry behavior in withWorkflowAgentStreamTransport and is a known, not solved,
  // limitation of request-level model fallback for a multi-round tool loop.
  async runWorkflowAgent(request: RunWorkflowAgentRequest): Promise<WorkflowAgentLoopResult> {
    return withModelFallback(request.candidates, (candidate) => this.runWorkflowAgentAttempt(request, candidate));
  }

  private async runWorkflowAgentAttempt(request: RunWorkflowAgentRequest, candidate: ModelCandidate): Promise<WorkflowAgentLoopResult> {
    const model = withWorkflowAgentStreamTransport(
      withContextRecovery(resolveModel(candidate.provider, candidate.model, request.correlation, candidate.modelParameters), {
        getMessages: () => preparedMessages,
        setMessages: async (messages) => { checkpointBoundary = sdkHistoryBoundary; checkpointPrefix = messages; preparedMessages = messages; await request.onMessages?.(messages); },
        archive: request.onContextCheckpoint, signal: request.abortSignal,
      }),
      request.abortSignal,
    );
    const useResponses = isResponsesProvider(candidate.provider);
    const maxToolCalls = request.maxToolCalls ?? Infinity;
    const maxToolRounds = Math.max(0, Math.floor(request.maxToolRounds));
    let currentRound = 0;
    let contextDropped = 0;
    let toolCallsUsed = 0;
    let budgetMessageAdded = false;
    // The SDK applies prepared messages to one step only. The reminder is re-inserted at the
    // history position where it was first sent so later requests keep a stable cached prefix.
    const reminderRound = request.budgetReminderAtRound;
    let reminderIndex: number | undefined;
    let toolExecutionError: unknown;

    const initialMessages = request.initialMessages?.length ? [...request.initialMessages] : [{ role: 'user' as const, content: request.initialUserContent }];
    let preparedMessages = initialMessages;
    let checkpointPrefix: GatewayAgentMessage[] | undefined;
    let checkpointBoundary = 0;
    let sdkHistoryBoundary = 0;
    let modelResponse: GatewayAgentMessage | undefined;
    let modelToolCalls: WorkflowAgentToolCall[] = [];
    const checkpointResults = new Map<string, WorkflowAgentToolResult>();
    const checkpointTools = async () => {
      if (!request.onMessages || !modelResponse) return;
      const results = modelToolCalls.map((call) => ({ type: 'tool-result' as const, toolCallId: call.toolCallId, toolName: call.toolName, output: checkpointResults.get(call.toolCallId) ?? { type: 'error-text' as const, value: 'Interrupted before a tool result was recorded. Outcome unknown; inspect prior effects before retrying.' } }));
      await request.onMessages([...preparedMessages, modelResponse, ...(results.length ? [{ role: 'tool' as const, content: results }] : [])]);
    };
    let lastToolTask = Promise.resolve();
    const runToolExclusively = <T>(operation: () => Promise<T>): Promise<T> => {
      const task = lastToolTask.then(operation, operation);
      lastToolTask = task.then(() => undefined, () => undefined);
      return task;
    };
    const recordToolExecutionError = (error: unknown): unknown => {
      toolExecutionError ??= error;
      return error;
    };
    const executeManagedTool = async (
      toolCallId: string,
      call: Omit<WorkflowAgentToolCall, 'toolCallId'>,
    ): Promise<WorkflowAgentToolResult> => runToolExclusively(async () => {
      if (toolExecutionError) {
        return { type: 'error-text', value: 'A previous tool call failed; no new host actions were started.' };
      }
      if (toolCallsUsed >= maxToolCalls) {
        return { type: 'error-text', value: 'The tool-call budget is exhausted; finish with existing evidence.' };
      }
      toolCallsUsed += 1;
      if (request.onMessages && !modelToolCalls.some((item) => item.toolCallId === toolCallId)) {
        modelToolCalls.push({ ...call, toolCallId });
        modelResponse = { role: 'assistant', content: modelToolCalls.map((item) => ({ type: 'tool-call', toolCallId: item.toolCallId, toolName: item.toolName, input: item.input })) };
        await checkpointTools();
      }
      try {
        const result = await request.executeTool({ ...call, toolCallId });
        checkpointResults.set(toolCallId, result);
        await checkpointTools();
        return result;
      } catch (error) {
        throw recordToolExecutionError(error);
      }
    });

    const skillScript = tool({
      description: 'Run one script from an assigned Skill package immediately on the WorkLite host. Select only an exact Skill id and script path from the assigned script list. arguments must be a command-line string array: use [] for a script with no input; for a JSON-input script use one serialized JSON string, never a nested object or array.',
      strict: useResponses ? false : undefined,
      inputSchema: jsonSchema<{ skillId: string; scriptPath: string; arguments: string[] }>({
        type: 'object',
        additionalProperties: false,
        required: ['skillId', 'scriptPath', 'arguments'],
        properties: {
          skillId: { type: 'string', enum: [...new Set(request.skillScripts.map((script) => script.skillId))] },
          scriptPath: { type: 'string', enum: request.skillScripts.map((script) => script.path) },
          arguments: { type: 'array', items: { type: 'string' } },
        },
      }),
      execute: (input, { toolCallId }) => {
        let normalized: WorkflowAgentToolCall;
        try {
          normalized = normalizeWorkflowSkillCall(toolCallId, input);
        } catch (error) {
          throw recordToolExecutionError(error);
        }
        return executeManagedTool(toolCallId, normalized);
      },
    });
    const tools: Record<string, unknown> = {
      ...(request.skillScripts.length > 0 ? { skill_script: skillScript } : {}),
    };
    for (const definition of request.builtinTools ?? []) {
      if (!definition.name || tools[definition.name]) continue;
      tools[definition.name] = tool({
        description: definition.description,
        strict: useResponses ? false : undefined,
        inputSchema: jsonSchema<Record<string, unknown>>(definition.inputSchema as never),
        execute: (input, { toolCallId }) => executeManagedTool(toolCallId, { toolName: definition.name, input }),
      });
    }
    for (const definition of request.mcpTools) {
      if (!definition.name || tools[definition.name]) continue;
      tools[definition.name] = tool({
        description: definition.description,
        strict: useResponses ? false : undefined,
        inputSchema: jsonSchema<Record<string, unknown>>(definition.inputSchema as never),
        execute: (input, { toolCallId }) => executeManagedTool(toolCallId, { toolName: definition.name, input }),
      });
    }

    const openaiProviderOptions = {
      ...(candidate.provider.adapter === 'openai' ? { parallelToolCalls: false as const } : {}),
      ...(useResponses ? { strictJsonSchema: false as const } : {}),
      // See the matching comment in generateAgentStep: this path never sends
      // conversation/previousResponseId either, so a stored reasoning item must never be
      // replayed as an item_reference.
      ...(useResponses ? { store: false as const, include: ['reasoning.encrypted_content'] } : {}),
    };
    const outputBudget = request.maxOutputTokens ?? defaultMaxOutputTokens(candidate.provider);
    const agentSettings = {
      model,
      instructions: request.systemPrompt,
      messages: initialMessages as ModelMessage[],
      output: request.jsonOutput ? Output.json({ name: 'response' }) : undefined,
      tools: Object.keys(tools).length > 0 ? tools : undefined,
      providerOptions: Object.keys(openaiProviderOptions).length > 0 ? { openai: openaiProviderOptions } : undefined,
      maxOutputTokens: outputBudget,
      abortSignal: request.abortSignal,
      maxRetries: 0,
      stopWhen: isStepCount(maxToolRounds + 1),
      prepareStep: async ({ stepNumber, messages }: Parameters<PrepareStepFunction<ToolSet>>[0]) => {
        sdkHistoryBoundary = messages.length;
        modelResponse = undefined;
        modelToolCalls = [];
        checkpointResults.clear();
        currentRound = stepNumber;
        const activeMessages = checkpointPrefix ? [...checkpointPrefix, ...messages.slice(checkpointBoundary) as GatewayAgentMessage[]] : messages as GatewayAgentMessage[];
        const reminded = withBudgetReminder(activeMessages, stepNumber, maxToolRounds, reminderRound, reminderIndex);
        reminderIndex = reminded.reminderIndex;
        const context = trimAgentMessages(request.systemPrompt, reminded.messages, request.maxContextTokens);
        contextDropped = context.dropped;
        const toolsClosed = stepNumber >= maxToolRounds || toolCallsUsed >= maxToolCalls;
        let nextMessages = context.messages;
        if (toolsClosed && !budgetMessageAdded) {
          budgetMessageAdded = true;
          nextMessages = [...nextMessages, {
            role: 'user',
            content: 'Tool budget is exhausted. Return the final response now using the evidence already gathered; state any evidence gaps. Do not call tools.',
          }];
        }
        preparedMessages = [...nextMessages];
        await request.onMessages?.(preparedMessages);
        return {
          messages: nextMessages,
          ...(toolsClosed ? { activeTools: [], toolChoice: 'none' as const } : {}),
        };
      },
      onStepEnd: async (event: { response: { messages: ModelMessage[] } }) => {
        await request.onMessages?.([...preparedMessages, ...event.response.messages as GatewayAgentMessage[]]);
      },
      onToolExecutionEnd: async (event: ToolExecutionEndEvent<ToolSet>) => {
        if (event.toolOutput.type === 'tool-error') recordToolExecutionError(event.toolOutput.error);
      },
      onLanguageModelCallEnd: async (event: LanguageModelCallEndEvent<ToolSet>) => {
        if (request.onMessages) {
          modelToolCalls = event.content.filter((part) => part.type === 'tool-call').map((part) => ({ toolCallId: part.toolCallId, toolName: part.toolName, input: part.input }));
          modelResponse = { role: 'assistant', content: event.content as Extract<GatewayAgentMessage, { role: 'assistant' }>['content'] };
          await checkpointTools();
        }
        await request.onModelRound?.({
          round: currentRound,
          model: candidate.model,
          finishReason: event.finishReason ?? null,
          usage: normalizeUsage(event.usage),
          toolCalls: event.content.filter((part) => part.type === 'tool-call').length,
          contextDropped,
        });
      },
    };
    const agent = new ToolLoopAgent(agentSettings as never) as ToolLoopAgent<never, ToolSet>;
    const result = await agent.stream({
      abortSignal: request.abortSignal,
      messages: initialMessages as ModelMessage[],
    });
    let streamError: unknown;
    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') {
        await request.onTextDelta?.(part.text);
      } else if (part.type === 'error') {
        streamError ??= part.error;
      }
    }
    if (streamError) throw streamError;
    if (toolExecutionError) throw toolExecutionError;
    const [text, finalStep] = await Promise.all([result.text, result.finalStep]);
    // A JSON deliverable cut off by the output budget is never valid JSON, and the tolerant
    // extractor could otherwise return a nested array from the partial object. Name the
    // budget so the failure is not mistaken for a model that ignored the output contract.
    if (request.jsonOutput && finalStep?.finishReason === 'length') throw new AgentOutputTruncatedError(candidate.model, outputBudget);
    const toolCalls = finalStep?.toolCalls ?? [];
    const invalidToolRequest = classifyInvalidToolRequest(toolCalls);
    if (invalidToolRequest) throw invalidToolRequest;
    if (!text.trim() && toolCalls.length > 0) {
      throw new Error('The Workflow Agent node requested a tool after its tool budget was exhausted.');
    }
    return { text: request.jsonOutput ? extractJsonText(text.trim()) : text };
  }
}

function normalizeWorkflowSkillCall(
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

function withWorkflowAgentStreamTransport(model: LanguageModel, signal?: AbortSignal): LanguageModel {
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

export function extractJsonText(text: string): string {
  const parse = (value: string) => {
    try {
      return JSON.stringify(JSON.parse(value));
    } catch {
      return null;
    }
  };

  const exact = parse(text.trim());
  if (exact !== null) return exact;

  const source = text.trim();
  let index = 0;
  while (index < source.length) {
    const opening = source[index];
    if (opening !== '{' && opening !== '[') {
      index += 1;
      continue;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;
    let closingIndex = -1;
    for (let end = index; end < source.length; end += 1) {
      const current = source[end];
      if (inString) {
        if (escaped) escaped = false;
        else if (current === '\\') escaped = true;
        else if (current === '"') inString = false;
        continue;
      }
      if (current === '"') inString = true;
      else if (current === '{' || current === '[') depth += 1;
      else if (current === '}' || current === ']') {
        depth -= 1;
        if (depth === 0) {
          closingIndex = end;
          break;
        }
      }
    }

    if (closingIndex < 0) {
      index += 1;
      continue;
    }

    const candidate = parse(source.slice(index, closingIndex + 1));
    if (candidate !== null) return candidate;

    // Skip the complete candidate rather than retrying nested objects. A nested
    // object is not the requested top-level JSON response even when it parses.
    index = closingIndex + 1;
  }

  throw new AgentJsonOutputError(text);
}

function modelFailure(error: unknown, streamCause: unknown): Error {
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
    const failure = new ModelGatewayError('PROVIDER_REQUEST_FAILED', `模型服务请求失败（HTTP ${status}）${detail ? `：${detail}` : '，请稍后重试。'}`);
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
async function withModelFallback<T>(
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

function isResponsesProvider(provider: ModelProviderConfig): boolean {
  return provider.adapter === 'codex' || provider.operation === 'responses';
}

function toAgentStepResult(
  result: Awaited<ReturnType<typeof generateText>>,
  tools: Record<string, unknown>,
  typedScripts: ReadonlyMap<string, { skillId: string; path: string }>,
  contextDropped: number,
  jsonOutput: boolean,
  schemas: ReadonlyMap<string, Record<string, unknown>> = new Map(),
): AgentStepResult {
  const truncated = result.finishReason === 'length';
  const toolCalls = result.toolCalls.flatMap((call): AgentStepResult['toolCalls'] => {
    if (!call) return [];
    if (truncated) return [{ toolCallId: call.toolCallId, toolName: call.toolName, input: call.input,
      rejection: 'This tool was not executed: the model output reached its length limit and the arguments may be incomplete. Reissue the call with complete arguments.' }];
    const normalized = normalizeAgentToolCall(call as { toolCallId: string; toolName: string; input: unknown }, tools, typedScripts);
    const schema = schemas.get(call.toolName);
    if (!schema) return normalized;
    const issues = toolInputIssues(call.input, schema);
    if (!issues.length) return normalized;
    return normalized.map((entry) => entry.normalizationFailure || entry.rejection ? entry : { ...entry,
      rejection: `This tool was not executed: its arguments do not match the declared input schema. Fix these fields and call it again: ${issues.slice(0, 12).map((issue) => `${issue.path} (${issue.rule})`).join('; ')}.` });
  });
  const responseMessages = normalizeResponseMessages(result.responseMessages, new Set(toolCalls.map((call) => call.toolCallId)));
  const usage = (result as { usage?: LanguageModelUsage }).usage;
  return {
    text: jsonOutput && toolCalls.length === 0 ? extractJsonText(result.text) : result.text,
    responseMessages,
    toolCalls,
    finishReason: result.finishReason,
    contextDropped,
    reasoningText: (result as { reasoningText?: string }).reasoningText ?? responseMessages.flatMap((message) => message.role === 'assistant' ? message.content.flatMap((part) => part.type === 'reasoning' ? [part.text] : []) : []).join('\n'),
    usage: usage ? normalizeUsage(usage) : { inputTokens: null, outputTokens: null, totalTokens: null, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null },
  };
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

/**
 * Converts stored history into SDK messages. With an Anthropic breakpoint the newest message is
 * marked so the next step reads the whole prior conversation from cache.
 */
function toSdkMessages(messages: readonly GatewayAgentMessage[], cacheBreakpoint?: GatewayProviderOptions): ModelMessage[] {
  const converted = messages.map((message) => ({ ...message }) as ModelMessage);
  if (!cacheBreakpoint || !converted.length) return converted;
  const last = converted.length - 1;
  converted[last] = { ...converted[last], providerOptions: { ...(converted[last] as { providerOptions?: GatewayProviderOptions }).providerOptions, ...cacheBreakpoint } } as ModelMessage;
  return converted;
}

async function generateAgentWithRetry(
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

export function createModelGateway(): ModelGateway {
  return new AiSdkModelGateway();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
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

function resolveModel(provider: ModelProviderConfig, modelId: string, correlation?: GatewayCorrelation, parameters?: ModelParameters): LanguageModel {
  if (!modelId.trim()) {
    throw new ModelGatewayError('INVALID_REQUEST', 'A model id is required.');
  }

  if (!provider.apiKey.trim() && provider.adapter !== 'codex') {
    throw new ModelGatewayError('INVALID_PROVIDER', `Provider ${provider.id} has no usable API key.`);
  }

  const forwardHeaders = Object.keys(provider.headers ?? {}).filter((name) => !name.toLowerCase().startsWith('x-worklite-'));
  const portkeyConfig = JSON.stringify({
    provider: provider.adapter,
    api_key: provider.apiKey,
    ...(provider.baseURL ? { custom_host: provider.baseURL } : {}),
    ...(forwardHeaders.length > 0 ? { forward_headers: forwardHeaders } : {}),
  });
  const headers = {
    ...(provider.headers ?? {}),
    ...(provider.gatewayProviderName ? { 'x-worklite-stat-provider': provider.gatewayProviderName } : {}),
    ...gatewayAttributionHeaders(correlation),
    'x-portkey-config': portkeyConfig,
  };
  const protocol = provider.adapter === 'codex' ? 'codex/responses' : provider.adapter === 'anthropic' ? 'anthropic/messages' : isResponsesProvider(provider) ? 'openai/responses' : 'openai/chat';
  const requestParameters = modelRequestParameters(protocol, parameters);
  const parameterFetch: typeof fetch = (input, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    if (!body) return globalThis.fetch(input, init);
    // Merge nested reasoning/output_config without removing SDK-generated structured output settings.
    const merged = { ...body, ...requestParameters };
    for (const key of ['reasoning', 'output_config', 'text']) {
      if (body[key] && requestParameters[key] && typeof body[key] === 'object' && typeof requestParameters[key] === 'object') merged[key] = { ...body[key] as object, ...requestParameters[key] as object };
    }
    return globalThis.fetch(input, { ...init, body: JSON.stringify(merged) });
  };
  const baseURL = gatewayBaseURL();
  const gatewayModel = provider.gatewayProviderName ? `${provider.gatewayProviderName}/${modelId}` : modelId;

  if (provider.adapter === 'anthropic') {
    return createAnthropic({
      apiKey: 'worklite-gateway',
      fetch: parameterFetch,
      baseURL,
      headers,
    })(gatewayModel) as unknown as LanguageModel;
  }

  const openai = createOpenAI({
    apiKey: 'worklite-gateway',
      fetch: parameterFetch,
    baseURL,
    headers,
  });
  return isResponsesProvider(provider) ? openai.responses(gatewayModel) as unknown as LanguageModel : openai.chat(gatewayModel);
}

export function gatewayBaseURL(): string {
  const apiURL = process.env.WORKLITE_API_URL?.trim();
  return apiURL ? `${apiURL.replace(/\/$/, '')}/portkey-gateway/v1` : 'http://127.0.0.1:23392/v1';
}

function toModelMessages(messages: readonly GatewayMessage[]): ModelMessage[] {
  return messages.map(({ role, content }) => ({ role, content }));
}

function normalizeAgentToolCall(call: { toolCallId: string; toolName: string; input: unknown }, tools: Record<string, unknown>, typedScripts: ReadonlyMap<string, { skillId: string; path: string }>): AgentStepResult['toolCalls'] {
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

// Trimming for size is opt-in. A fixed budget cannot know the model's real context window, and the
// loop below stops at three messages whether or not it has freed enough, so a budget set too low does
// not degrade gracefully: it silently discards every earlier tool result and the agent then reports
// work it no longer remembers doing. Callers that need a bound pass one; otherwise only the leading
// orphan tool messages are removed, which is a structural requirement rather than a size decision.
// From reminderRound on, inserts one budget reminder at the history position where it was first
// sent. The caller keeps the returned reminderIndex and passes it back on the next step.
export function withBudgetReminder(
  messages: readonly GatewayAgentMessage[],
  stepNumber: number,
  maxToolRounds: number,
  reminderRound: number | undefined,
  reminderIndex: number | undefined,
): { messages: readonly GatewayAgentMessage[]; reminderIndex: number | undefined } {
  if (reminderRound === undefined || reminderRound <= 0 || reminderRound >= maxToolRounds || stepNumber < reminderRound) {
    return { messages, reminderIndex };
  }
  const index = Math.min(reminderIndex ?? messages.length, messages.length);
  return {
    messages: [
      ...messages.slice(0, index),
      {
        role: 'user',
        content: `Tool budget reminder: at most ${maxToolRounds - reminderRound} tool rounds remain. Stop broad exploration, gather only evidence a material decision still needs, issue independent calls together in one round, and then return the final response.`,
      },
      ...messages.slice(index),
    ],
    reminderIndex: index,
  };
}

function trimAgentMessages(systemPrompt: string, messages: readonly GatewayAgentMessage[], maxTokens?: number): { messages: GatewayAgentMessage[]; dropped: number } {
  const result = [...messages];
  const estimate = (value: unknown) => Math.ceil(JSON.stringify(value).length / 4);
  const total = () => Math.ceil(systemPrompt.length / 4) + result.reduce((sum, message) => sum + estimate(message) + 4, 0);
  let dropped = 0;
  while (maxTokens !== undefined && result.length > 3 && total() > maxTokens) {
    const candidate = result[1];
    if (!candidate || candidate.role === 'tool') {
      result.splice(1, 1);
    } else {
      result.splice(1, 1);
      if (result[1]?.role === 'tool') result.splice(1, 1);
    }
    dropped += 1;
  }
  while (result[0]?.role === 'tool') {
    result.shift();
    dropped += 1;
  }
  return { messages: result, dropped };
}

function isTransportFailure(error: unknown): boolean {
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

function isRetryableGatewayError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (error instanceof DOMException && error.name === 'TimeoutError') return true;
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  const status = record.statusCode ?? record.status ?? (record.response && typeof record.response === 'object' ? (record.response as Record<string, unknown>).status : undefined);
  return typeof status === 'number' && [408, 409, 429, 500, 502, 503, 504].includes(status);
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

function classifyInvalidToolRequest(calls: readonly unknown[]): ModelGatewayError | null {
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

function normalizeResponseMessages(messages: readonly ModelMessage[], acceptedToolCallIds: ReadonlySet<string>): GatewayAgentMessage[] {
  const normalized: GatewayAgentMessage[] = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      const parts: GatewayAssistantPart[] = [];
      if (typeof message.content === 'string') {
        parts.push({ type: 'text', text: message.content });
      } else {
        for (const part of message.content) {
          if (part.type === 'text') parts.push({ type: 'text', text: part.text });
          // Reasoning is kept with its provider replay metadata (thinking signature, encrypted
          // content). A part with neither text nor metadata carries nothing to replay.
          if (part.type === 'reasoning' && (part.text || part.providerOptions)) {
            parts.push({ type: 'reasoning', text: part.text, ...(part.providerOptions ? { providerOptions: part.providerOptions as GatewayProviderOptions } : {}) });
          }
          if (part.type === 'tool-call' && acceptedToolCallIds.has(part.toolCallId)) parts.push({ type: 'tool-call', toolCallId: part.toolCallId, toolName: part.toolName, input: part.input });
        }
      }
      if (parts.length > 0) normalized.push({ role: 'assistant', content: parts });
      continue;
    }
    if (message.role === 'tool') {
      const parts: Array<{ type: 'tool-result'; toolCallId: string; toolName: string; output: GatewayToolResultOutput }> = [];
      for (const part of message.content) {
        if (part.type !== 'tool-result') continue;
        if (!acceptedToolCallIds.has(part.toolCallId)) {
          throw new ModelGatewayError('INVALID_TOOL_REQUEST', 'The model returned an invalid Skill request. Its arguments could not be parsed or did not match the required structure.');
        }
        parts.push({ type: 'tool-result', toolCallId: part.toolCallId, toolName: part.toolName, output: normalizeToolResultOutput(part.output) });
      }
      if (parts.length > 0) normalized.push({ role: 'tool', content: parts });
    }
  }
  return normalized;
}

/**
 * Prepares stored history for a request that may run on a different protocol than the one that
 * produced it. Provider replay metadata is only valid for its own provider family, so reasoning
 * from another family is replayed as plain text inside the assistant turn, or dropped when empty.
 */
export function adaptReasoningForProvider(messages: readonly GatewayAgentMessage[], adapter: ModelProviderConfig['adapter']): GatewayAgentMessage[] {
  const family = adapter === 'anthropic' ? 'anthropic' : 'openai';
  return messages.map((message) => {
    if (message.role !== 'assistant' || !message.content.some((part) => part.type === 'reasoning')) return message;
    const content = message.content.flatMap((part): GatewayAssistantPart[] => {
      if (part.type !== 'reasoning') return [part];
      const options = part.providerOptions ?? {};
      if (options[family]) return [{ type: 'reasoning', text: part.text, providerOptions: { [family]: options[family] } }];
      return part.text.trim() ? [{ type: 'text', text: `<thinking>\n${part.text}\n</thinking>` }] : [];
    });
    return { role: 'assistant', content };
  });
}

function normalizeToolResultOutput(output: unknown): GatewayToolResultOutput {
  if (!output || typeof output !== 'object' || !('type' in output)) return { type: 'text', value: JSON.stringify(output) };
  if (output.type === 'error-text' && 'value' in output && typeof output.value === 'string') return { type: 'error-text', value: output.value };
  if (output.type === 'text' && 'value' in output && typeof output.value === 'string') return { type: 'text', value: output.value };
  return { type: 'text', value: JSON.stringify(output) };
}

function normalizeUsage(usage: LanguageModelUsage): ModelUsage {
  return {
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    totalTokens: usage.totalTokens ?? null,
    reasoningTokens: usage.outputTokenDetails?.reasoningTokens ?? null,
    cacheReadTokens: usage.inputTokenDetails?.cacheReadTokens ?? null,
    cacheWriteTokens: usage.inputTokenDetails?.cacheWriteTokens ?? null,
  };
}
