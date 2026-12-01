import type { ModelMessage } from 'ai';
import type {
  GatewayAgentMessage,
  GatewayAssistantPart,
  GatewayMessage,
  GatewayProviderOptions,
  GatewayToolResultOutput,
  ModelProviderConfig,
} from './types.ts';
import { ModelGatewayError } from './errors.ts';

/**
 * Converts stored history into SDK messages. With an Anthropic breakpoint the newest message is
 * marked so the next step reads the whole prior conversation from cache.
 */
export function toSdkMessages(messages: readonly GatewayAgentMessage[], cacheBreakpoint?: GatewayProviderOptions): ModelMessage[] {
  const converted = messages.map((message) => ({ ...message }) as ModelMessage);
  if (!cacheBreakpoint || !converted.length) return converted;
  const last = converted.length - 1;
  converted[last] = { ...converted[last], providerOptions: { ...(converted[last] as { providerOptions?: GatewayProviderOptions }).providerOptions, ...cacheBreakpoint } } as ModelMessage;
  return converted;
}

export function toModelMessages(messages: readonly GatewayMessage[]): ModelMessage[] {
  return messages.map(({ role, content }) => ({ role, content }));
}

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

// Trimming for size is opt-in. A fixed budget cannot know the model's real context window, and the
// loop below stops at three messages whether or not it has freed enough, so a budget set too low does
// not degrade gracefully: it silently discards every earlier tool result and the agent then reports
// work it no longer remembers doing. Callers that need a bound pass one; otherwise only the leading
// orphan tool messages are removed, which is a structural requirement rather than a size decision.
export function trimAgentMessages(systemPrompt: string, messages: readonly GatewayAgentMessage[], maxTokens?: number): { messages: GatewayAgentMessage[]; dropped: number } {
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

export function normalizeResponseMessages(messages: readonly ModelMessage[], acceptedToolCallIds: ReadonlySet<string>): GatewayAgentMessage[] {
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

export const PENDING_TOOL_RESULT = 'Interrupted before a tool result was recorded. Outcome unknown; inspect prior effects before retrying.';
