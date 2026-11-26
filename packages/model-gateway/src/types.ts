import type { ModelParameters } from '@worklite/contracts';
import type { GatewayCorrelation } from './attribution.ts';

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

// A model configuration slot may declare one model or an ordered list of fallback candidates; a plain
// string is a one-element list. The Gateway tries each candidate in order and switches to the next only
// on a retryable failure (network/timeout/429/5xx), never on a request-shape error.
export type PublicModelList = string | readonly string[];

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

export type ContextCheckpoint = { messages: readonly GatewayAgentMessage[]; summary: string };
export type ContextCheckpointWriter = (checkpoint: ContextCheckpoint) => Promise<string>;
