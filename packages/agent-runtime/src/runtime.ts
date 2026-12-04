import { runMounts } from './loop.ts';
import type {
  AfterToolCallContext, BeforeToolCallContext, LoopDriver, LoopEvent, LoopMessage, LoopOutcome, Mount, Tool,
} from './types.ts';

/** What onAgentRegister mounts build: the instance's fixed instructions, tools and any extra state. */
export type Assembly<S> = {
  readonly agent: string;
  /** Fixed instruction sections, joined in order as the base of every turn's prompt. */
  instructions: string[];
  tools: Map<string, Tool>;
  state: S;
};

export type RegisterContext<S> = { assembly: Assembly<S> };

export type TurnStartContext<S, I> = {
  readonly assembly: Assembly<S>;
  readonly input: I;
  readonly signal: AbortSignal;
  /** This turn's system prompt; starts as the fixed instructions. */
  instructions: string;
  /** Initial context of this turn's Agent Loop. */
  messages: LoopMessage[];
  /** Tools offered for this turn; starts as the registered tools. */
  tools: Tool[];
};

export type TurnEndContext<S, I> = {
  readonly assembly: Assembly<S>;
  readonly input: I;
  readonly outcome: LoopOutcome;
};

export type BeforeToolCall<S, I> = Omit<BeforeToolCallContext, 'turn'> & { readonly turn: TurnStartContext<S, I> };
export type AfterToolCall<S, I> = Omit<AfterToolCallContext, 'turn'> & { readonly turn: TurnStartContext<S, I> };

export type AgentDefinition<S, I> = {
  name: string;
  state: () => S;
  hooks: {
    onAgentRegister: readonly Mount<RegisterContext<S>>[];
    onTurnStart: readonly Mount<TurnStartContext<S, I>>[];
    beforeToolCall: readonly Mount<BeforeToolCall<S, I>>[];
    afterToolCall: readonly Mount<AfterToolCall<S, I>>[];
    onTurnEnd: readonly Mount<TurnEndContext<S, I>>[];
  };
  /** Starts the Agent Loop after onTurnStart. */
  loop: LoopDriver<TurnStartContext<S, I>>;
};

export type TurnOptions = { signal?: AbortSignal; onEvent?: (event: LoopEvent) => void };

/** An instance assembled by the shared Runtime; every turn runs onTurnStart → Agent Loop → onTurnEnd. */
export class AgentInstance<S, I> {
  constructor(private readonly definition: AgentDefinition<S, I>, readonly assembly: Assembly<S>) {}

  get name(): string { return this.definition.name; }

  async turn(input: I, options: TurnOptions = {}): Promise<LoopOutcome> {
    const signal = options.signal ?? new AbortController().signal;
    const { hooks } = this.definition;
    const start: TurnStartContext<S, I> = {
      assembly: this.assembly, input, signal,
      instructions: this.assembly.instructions.join('\n\n'),
      messages: [],
      tools: [...this.assembly.tools.values()],
    };
    await runMounts(hooks.onTurnStart, start);
    signal.throwIfAborted();
    const outcome = await this.definition.loop({
      instructions: start.instructions,
      messages: start.messages,
      tools: start.tools,
      // The loop passes `context` through as each tool hook's `turn`.
      hooks: { beforeToolCall: hooks.beforeToolCall as readonly Mount<BeforeToolCallContext>[], afterToolCall: hooks.afterToolCall as readonly Mount<AfterToolCallContext>[] },
      signal,
      context: start,
      onEvent: options.onEvent,
    }, start);
    await runMounts(hooks.onTurnEnd, { assembly: this.assembly, input, outcome });
    return outcome;
  }
}

/** The shared Agent Runtime: registers instances by running their onAgentRegister mounts. */
export async function registerAgent<S, I>(definition: AgentDefinition<S, I>): Promise<AgentInstance<S, I>> {
  const assembly: Assembly<S> = { agent: definition.name, instructions: [], tools: new Map(), state: definition.state() };
  await runMounts(definition.hooks.onAgentRegister, { assembly });
  return new AgentInstance(definition, assembly);
}

export function addTool<S>(assembly: Assembly<S>, tool: Tool): void {
  if (!tool.name.trim()) throw new Error('Tool names must be nonempty.');
  if (assembly.tools.has(tool.name)) throw new Error(`Tool "${tool.name}" is already registered on ${assembly.agent}.`);
  assembly.tools.set(tool.name, tool);
}
