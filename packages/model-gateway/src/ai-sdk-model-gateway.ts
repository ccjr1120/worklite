import {
  generateText,
  isStepCount,
  jsonSchema,
  type LanguageModelCallEndEvent,
  type LanguageModelUsage,
  type ModelMessage,
  NoOutputGeneratedError,
  Output,
  type PrepareStepFunction,
  tool,
  type ToolExecutionEndEvent,
  ToolLoopAgent,
  type ToolSet,
} from 'ai';
import { PENDING_TOOL_RESULT } from './agent-messages.ts';
import { withContextRecovery } from './context-recovery.ts';
import type {
  AgentStepResult,
  GatewayAgentMessage,
  GatewayToolDefinition,
  GenerateAgentStepRequest,
  ModelCandidate,
  ModelGateway,
  ModelUsage,
  RunWorkflowAgentRequest,
  WorkflowAgentLoopResult,
  WorkflowAgentToolCall,
  WorkflowAgentToolResult,
} from './types.ts';
import { defaultMaxOutputTokens, isResponsesProvider, resolveModel } from './provider.ts';
import {
  normalizeResponseMessages,
  toSdkMessages,
  trimAgentMessages,
  withBudgetReminder,
} from './agent-messages.ts';
import {
  AGENT_MODEL_TIMEOUT_MS,
  generateAgentWithRetry,
  withModelFallback,
  withWorkflowAgentStreamTransport,
} from './retry.ts';
import { AgentOutputTruncatedError, modelFailure } from './errors.ts';
import {
  CALL_TOOL_DEFINITION,
  CALL_TOOL_NAME,
  classifyInvalidToolRequest,
  dispatchedToolCall,
  normalizeAgentToolCall,
  normalizeWorkflowSkillCall,
  toolInputIssues,
} from './tool-calls.ts';
import { extractJsonText } from './json-utils.ts';

export class AiSdkModelGateway implements ModelGateway {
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
      const directNames = request.directToolNames ? new Set(request.directToolNames) : undefined;
      const toModelTool = (definition: GatewayToolDefinition) => tool({
        description: definition.description,
        strict: useResponses ? false : undefined,
        inputSchema: jsonSchema<Record<string, unknown>>(definition.inputSchema as never),
      });
      for (const definition of definitions) {
        if (!definition.name || tools[definition.name]) continue;
        schemas.set(definition.name, definition.inputSchema);
        tools[definition.name] = toModelTool(definition);
      }
      // With a direct list, the model sees a fixed set: the direct tools plus call_tool. The full
      // registry still resolves and validates dispatched calls.
      const modelTools = directNames
        ? { ...Object.fromEntries(Object.entries(tools).filter(([name]) => directNames.has(name))), [CALL_TOOL_NAME]: toModelTool(CALL_TOOL_DEFINITION) }
        : tools;
      const cacheBreakpoint = candidate.provider.adapter === 'anthropic'
        ? { anthropic: { cacheControl: { type: 'ephemeral' as const, ...(request.promptCacheTtl === '1h' ? { ttl: '1h' as const } : {}) } } }
        : undefined;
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
        tools: Object.keys(modelTools).length > 0 ? modelTools as never : undefined,
        // The Anthropic adapter implements 'none' by dropping every tool definition, which the
        // Messages API rejects when the history holds tool_use blocks; there the caller's
        // instruction alone asks for a text answer.
        ...(request.toolsDisabled && Object.keys(modelTools).length > 0 && candidate.provider.adapter !== 'anthropic' ? { toolChoice: 'none' as const } : {}),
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

      return toAgentStepResult(result, tools, typedScripts, context.dropped, request.jsonOutput === true, schemas, directNames);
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
      const results = modelToolCalls.map((call) => ({ type: 'tool-result' as const, toolCallId: call.toolCallId, toolName: call.toolName, output: checkpointResults.get(call.toolCallId) ?? { type: 'error-text' as const, value: PENDING_TOOL_RESULT } }));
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

function toAgentStepResult(
  result: Awaited<ReturnType<typeof generateText>>,
  tools: Record<string, unknown>,
  typedScripts: ReadonlyMap<string, { skillId: string; path: string }>,
  contextDropped: number,
  jsonOutput: boolean,
  schemas: ReadonlyMap<string, Record<string, unknown>> = new Map(),
  directNames?: ReadonlySet<string>,
): AgentStepResult {
  const truncated = result.finishReason === 'length';
  const toolCalls = result.toolCalls.flatMap((modelCall): AgentStepResult['toolCalls'] => {
    if (!modelCall) return [];
    if (truncated) return [{ toolCallId: modelCall.toolCallId, toolName: modelCall.toolName, input: modelCall.input,
      rejection: 'This tool was not executed: the model output reached its length limit and the arguments may be incomplete. Reissue the call with complete arguments.' }];
    const dispatched = directNames && modelCall.toolName === CALL_TOOL_NAME && (modelCall as { invalid?: boolean }).invalid !== true ? dispatchedToolCall(modelCall.toolName, modelCall.input) : undefined;
    const call = dispatched ? { ...modelCall, ...dispatched } : modelCall;
    if (dispatched && (dispatched.toolName === CALL_TOOL_NAME || directNames!.has(dispatched.toolName) || !tools[dispatched.toolName])) {
      return [{ toolCallId: call.toolCallId, toolName: call.toolName, input: call.input,
        rejection: dispatched.toolName === CALL_TOOL_NAME ? 'This tool was not executed: call_tool needs the exact name of a loaded tool.'
          : directNames!.has(dispatched.toolName) ? `This tool was not executed: call ${dispatched.toolName} directly, not through call_tool.`
            : `This tool was not executed: ${dispatched.toolName} is not loaded. Load it with load_tool first.` }];
    }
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

export function createModelGateway(): ModelGateway {
  return new AiSdkModelGateway();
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
