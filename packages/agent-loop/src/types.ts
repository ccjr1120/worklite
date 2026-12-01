export type ToolCall = { id: string; name: string; input: string };

export type LoopMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; content: string; toolCallId: string; toolName: string };

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type LoopTool = ToolDefinition & {
  /** Validate/normalize decoded JSON. Throw to reject the entire batch before execution. */
  parseInput(input: unknown): unknown;
  execute(input: unknown, context: { signal: AbortSignal }): Promise<unknown>;
};

export type ModelStep = { text: string; toolCalls: ToolCall[] };
export type ModelRequest = {
  instructions: string;
  messages: readonly LoopMessage[];
  /** Definitions only: adapters cannot execute tools through this request. */
  tools: readonly ToolDefinition[];
  signal: AbortSignal;
};
export type ModelAdapter = { generate(request: ModelRequest): Promise<ModelStep> };
export type LoopDefinition = { instructions: string; tools: readonly LoopTool[] };
export type LoopLimits = { maxSteps: number; maxToolCallsPerStep: number };
export type LoopResult = { reply: string; messages: LoopMessage[] };
