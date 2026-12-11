/** Opaque provider replay metadata (reasoning signatures etc.) that must round-trip unchanged. */
export type ProviderOptions = Record<string, Record<string, unknown>>;

export type UserPart = { type: 'text'; text: string } | { type: 'image'; image: string; mediaType: string };
export type AssistantPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string; providerOptions?: ProviderOptions }
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown };

export type UserMessage = { role: 'user'; content: string | UserPart[] };
export type AssistantMessage = { role: 'assistant'; content: AssistantPart[] };
export type ToolMessage = { role: 'tool'; toolCallId: string; toolName: string; content: string; isError: boolean };
export type LoopMessage = UserMessage | AssistantMessage | ToolMessage;

/** `rejection` is set when the model adapter already found the call unusable (e.g. arguments off-schema). */
export type ToolCall = { id: string; name: string; input: unknown; rejection?: string };
export type ToolDefinition = { name: string; description: string; inputSchema: Record<string, unknown> };
/** `callId` is the id of the call being executed, so a tool can attach what it starts to that call. */
export type ToolContext = { signal: AbortSignal; callId: string };
export type Tool = ToolDefinition & {
  execute(input: Record<string, unknown>, context: ToolContext): Promise<unknown>;
};

export type ModelStepRequest = {
  instructions: string;
  messages: readonly LoopMessage[];
  tools: readonly ToolDefinition[];
  /** Tool definitions stay visible for history, but no new call may be made. */
  toolsDisabled: boolean;
  signal: AbortSignal;
  onTextDelta?: (delta: string) => void;
};
export type ModelStep = { totalTokens?: number | null; message: AssistantMessage; toolCalls: ToolCall[] };
export type ModelAdapter = { step(request: ModelStepRequest): Promise<ModelStep> };

/** A named piece bound to a hook; it reads and writes that hook's context. */
export type Mount<C> = { name: string; run(context: C): void | Promise<void> };

export type BeforeToolCallContext = {
  /** The owning turn's onTurnStart context (typed by the Runtime for each instance). */
  readonly turn: unknown;
  readonly call: ToolCall;
  readonly tool: Tool | undefined;
  readonly signal: AbortSignal;
  /** The first rejection wins; the call is not executed and the reason goes back to the model. */
  reject(reason: string): void;
  readonly rejection: string | undefined;
};

export type AfterToolCallContext = {
  readonly turn: unknown;
  readonly call: ToolCall;
  readonly result: { ok: true; output: unknown } | { ok: false; error: string };
  /** The tool message written back to the model context; mounts may rewrite its content. */
  message: ToolMessage;
};

export type LoopHooks = {
  beforeToolCall: readonly Mount<BeforeToolCallContext>[];
  afterToolCall: readonly Mount<AfterToolCallContext>[];
};

export type LoopEvent =
  | { type: 'text-delta'; delta: string }
  | { type: 'tool-call'; call: ToolCall }
  | { type: 'tool-result'; message: ToolMessage };

export type LoopTurn = {
  instructions: string;
  messages: readonly LoopMessage[];
  tools: readonly Tool[];
  hooks: LoopHooks;
  signal: AbortSignal;
  /** Passed to tool hooks as `turn`. */
  context?: unknown;
  onEvent?: (event: LoopEvent) => void;
};

export type LoopOutcome = {
  reply: string;
  /** Only the messages produced during this turn. */
  messages: LoopMessage[];
};

/**
 * Starts the Agent Loop for one turn. Native model loops and external coding engines both fit this;
 * `context` is the instance's onTurnStart context, for drivers that need per-turn settings.
 */
export type LoopDriver<C = unknown> = (turn: LoopTurn, context: C) => Promise<LoopOutcome>;
