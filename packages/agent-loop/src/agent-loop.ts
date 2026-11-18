import type { LoopDefinition, LoopLimits, LoopMessage, LoopResult, ModelAdapter, ModelStep, ToolCall } from './types.ts';

export type LoopErrorCode = 'invalid_definition' | 'invalid_limits' | 'invalid_model_response'
  | 'model_failure' | 'tool_not_allowed' | 'invalid_tool_input' | 'tool_failure' | 'loop_limit';

export class AgentLoopError extends Error {
  readonly code: LoopErrorCode;
  constructor(code: LoopErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AgentLoopError';
    this.code = code;
  }
}

/** Executes one turn. History, persistence and session scheduling belong to the caller. */
export class AgentLoop {
  readonly #definition: LoopDefinition;
  readonly #model: ModelAdapter;
  readonly #limits: LoopLimits;

  constructor(definition: LoopDefinition, model: ModelAdapter, limits: Partial<LoopLimits> = {}) {
    this.#limits = { maxSteps: 8, maxToolCallsPerStep: 8, ...limits };
    if (Object.values(this.#limits).some((value) => !Number.isSafeInteger(value) || value < 1)) {
      throw new AgentLoopError('invalid_limits', 'Loop limits must be positive safe integers.');
    }
    const names = new Set<string>();
    for (const tool of definition.tools) {
      if (!tool.name.trim() || names.has(tool.name)) throw new AgentLoopError('invalid_definition', 'Tool names must be nonempty and unique.');
      names.add(tool.name);
    }
    this.#definition = { instructions: definition.instructions, tools: definition.tools.map((tool) => ({ ...tool, inputSchema: structuredClone(tool.inputSchema) })) };
    this.#model = model;
  }

  async run(input: readonly LoopMessage[], options: { signal?: AbortSignal } = {}): Promise<LoopResult> {
    const signal = options.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    const history = structuredClone([...input]);
    const messages: LoopMessage[] = [];
    const usedIds = new Set(history.flatMap((message) => message.role === 'assistant' ? (message.toolCalls ?? []).map((call) => call.id) : []));
    const tools = new Map(this.#definition.tools.map((tool) => [tool.name, tool]));
    const append = (message: LoopMessage) => { history.push(message); messages.push(message); };

    for (let step = 0; step < this.#limits.maxSteps; step++) {
      signal.throwIfAborted();
      let response: ModelStep;
      try {
        const raw = await this.#model.generate({
          instructions: this.#definition.instructions,
          messages: structuredClone(history),
          tools: this.#definition.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema: structuredClone(inputSchema) })),
          signal,
        });
        signal.throwIfAborted();
        response = parseStep(raw);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof AgentLoopError) throw error;
        throw new AgentLoopError('model_failure', 'The model step failed.', { cause: error });
      }
      if (response.toolCalls.length > this.#limits.maxToolCallsPerStep) throw new AgentLoopError('loop_limit', 'Too many tools in one model step.');
      if (!response.toolCalls.length) {
        if (!response.text.trim()) throw new AgentLoopError('invalid_model_response', 'A final reply must not be empty.');
        append({ role: 'assistant', content: response.text });
        return { reply: response.text, messages };
      }

      // Resolve and validate every call before any tool in the batch has side effects.
      const calls = response.toolCalls.map((call) => {
        if (usedIds.has(call.id)) throw new AgentLoopError('invalid_model_response', 'Duplicate tool call identifier.');
        usedIds.add(call.id);
        const tool = tools.get(call.name);
        if (!tool) throw new AgentLoopError('tool_not_allowed', 'The requested tool is not available.');
        try { return { call, tool, input: tool.parseInput(JSON.parse(call.input)) }; }
        catch (error) { throw new AgentLoopError('invalid_tool_input', 'Tool arguments are invalid.', { cause: error }); }
      });
      append({ role: 'assistant', content: response.text, toolCalls: response.toolCalls });
      for (const { call, tool, input: parsedInput } of calls) {
        signal.throwIfAborted();
        let content: string;
        try {
          const output = await tool.execute(parsedInput, { signal });
          signal.throwIfAborted();
          const serialized = JSON.stringify(output);
          if (typeof serialized !== 'string') throw new Error('Tool output must be JSON serializable.');
          content = serialized;
        } catch (error) {
          signal.throwIfAborted();
          throw new AgentLoopError('tool_failure', 'The tool failed.', { cause: error });
        }
        append({ role: 'tool', content, toolCallId: call.id, toolName: call.name });
      }
    }
    throw new AgentLoopError('loop_limit', 'The maximum number of model steps was reached.');
  }
}

function parseStep(raw: unknown): ModelStep {
  const step = raw as Partial<ModelStep> | null;
  if (!step || typeof step.text !== 'string' || !Array.isArray(step.toolCalls)
    || step.toolCalls.some((call: Partial<ToolCall> | null) => !call || typeof call.id !== 'string' || !call.id.trim() || typeof call.name !== 'string' || !call.name.trim() || typeof call.input !== 'string')) {
    throw new AgentLoopError('invalid_model_response', 'The model returned an invalid step.');
  }
  return structuredClone(step as ModelStep);
}
