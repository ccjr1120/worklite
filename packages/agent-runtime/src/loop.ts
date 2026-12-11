import type {
  AfterToolCallContext, BeforeToolCallContext, LoopDriver, LoopMessage, LoopOutcome, LoopTurn, ModelAdapter, Mount, Tool, ToolCall, ToolMessage,
} from './types.ts';

export async function runMounts<C>(mounts: readonly Mount<C>[], context: C): Promise<void> {
  for (const mount of mounts) await mount.run(context);
}

export class AgentLoopError extends Error {
  readonly code: 'model_failure' | 'empty_reply';
  constructor(code: AgentLoopError['code'], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AgentLoopError';
    this.code = code;
  }
}

export type AgentLoopOptions = {
  takeUpdates?: () => string[];
  maxSteps?: number;
  replyAfterTools?: (messages: readonly LoopMessage[]) => string | undefined;
};

/**
 * The native Agent Loop: ask the model, check every requested call with beforeToolCall, run the
 * accepted ones, and write each result or error back with afterToolCall so the model can continue.
 */
export function agentLoop(model: ModelAdapter, options: AgentLoopOptions = {}): LoopDriver {
  const maxSteps = options.maxSteps ?? 24;
  return (turn) => runAgentLoop(model, maxSteps, options, turn);
}

async function runAgentLoop(model: ModelAdapter, maxSteps: number, options: AgentLoopOptions, turn: LoopTurn): Promise<LoopOutcome> {
  const { signal } = turn;
  const tools = new Map(turn.tools.map((tool) => [tool.name, tool]));
  const definitions = turn.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  const history: LoopMessage[] = [...turn.messages];
  const produced: LoopMessage[] = [];
  const append = (message: LoopMessage) => { history.push(message); produced.push(message); };

  function receiveUpdates(): boolean {
    const updates = options.takeUpdates?.() ?? [];
    for (const content of updates) append({ role: 'user', content });
    return updates.length > 0;
  }

  for (let step = 0; step <= maxSteps; step++) {
    signal.throwIfAborted();
    receiveUpdates();
    const toolsDisabled = step === maxSteps;
    let result;
    try {
      result = await model.step({
        instructions: turn.instructions,
        messages: [...history],
        tools: definitions,
        toolsDisabled,
        signal,
        onTextDelta: turn.onEvent && ((delta) => turn.onEvent?.({ type: 'text-delta', delta })),
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new AgentLoopError('model_failure', 'The model step failed.', { cause: error });
    }
    signal.throwIfAborted();
    if (!result.toolCalls.length || toolsDisabled) {
      const content = result.message.content.filter((part) => part.type !== 'tool-call');
      const text = textOf(content);
      if (text.trim()) {
        append({ ...result.message, content });
        if (receiveUpdates()) { step--; continue; }
        return { reply: text, messages: produced };
      }
      throw new AgentLoopError('empty_reply', 'The model ended the turn without a reply.');
    }
    append(result.message);
    for (const call of result.toolCalls) {
      signal.throwIfAborted();
      turn.onEvent?.({ type: 'tool-call', call });
      const message = await runToolCall(call, tools.get(call.name), turn);
      append(message);
      turn.onEvent?.({ type: 'tool-result', message });
    }
    if (receiveUpdates()) continue;
    const reply = options.replyAfterTools?.(produced);
    if (reply) {
      append({ role: 'assistant', content: [{ type: 'text', text: reply }] });
      return { reply, messages: produced };
    }
  }
  throw new Error('unreachable');
}

/** Runs one tool call through beforeToolCall, the tool, and afterToolCall. */
export async function runToolCall(call: ToolCall, tool: Tool | undefined, turn: Pick<LoopTurn, 'hooks' | 'signal' | 'context'>): Promise<ToolMessage> {
  let rejection: string | undefined = call.rejection ?? (tool ? undefined : `Tool "${call.name}" is not available.`);
  const before: BeforeToolCallContext = {
    turn: turn.context, call, tool, signal: turn.signal,
    reject(reason) { rejection ??= reason; },
    get rejection() { return rejection; },
  };
  if (!rejection) await runMounts(turn.hooks.beforeToolCall, before);

  let result: AfterToolCallContext['result'];
  if (rejection || !tool) {
    result = { ok: false, error: rejection ?? 'Tool is not available.' };
  } else {
    try {
      result = { ok: true, output: await tool.execute(call.input as Record<string, unknown>, { signal: turn.signal, callId: call.id }) };
    } catch (error) {
      turn.signal.throwIfAborted();
      result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  const after: AfterToolCallContext = {
    turn: turn.context, call, result,
    message: {
      role: 'tool', toolCallId: call.id, toolName: call.name, isError: !result.ok,
      content: result.ok ? serialize(result.output) : result.error,
    },
  };
  await runMounts(turn.hooks.afterToolCall, after);
  return after.message;
}

function serialize(output: unknown): string {
  if (typeof output === 'string') return output;
  return JSON.stringify(output) ?? '';
}

function textOf(parts: LoopMessage['content']): string {
  if (typeof parts === 'string') return parts;
  return parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('');
}
