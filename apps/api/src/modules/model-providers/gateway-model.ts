import type { LoopMessage, ModelAdapter } from '@worklite/agent-runtime';
import { createModelGateway, type GatewayAgentMessage, type GatewayCorrelation, type ModelCandidate } from '@worklite/model-gateway';

/** The WorkLite Agent Loop's model: one Gateway step per call; tools are only declared, never executed here. */
export function gatewayModel(
  candidates: () => Promise<readonly ModelCandidate[]>, correlation: GatewayCorrelation, requiredTool?: string,
): ModelAdapter {
  const gateway = createModelGateway();
  return {
    async step(request) {
      const result = await gateway.generateAgentStep({
        candidates: await candidates(),
        systemPrompt: request.instructions,
        messages: request.messages.map(toGateway),
        skillScripts: [],
        builtinTools: request.tools,
        toolsDisabled: request.toolsDisabled,
        requiredTool,
        parallelToolCalls: false,
        correlation,
        promptCacheKey: correlation.conversationId,
        abortSignal: request.signal,
        onTextDelta: request.onTextDelta,
      });
      const assistant = result.responseMessages.filter((message) => message.role === 'assistant')
        .flatMap((message) => message.role === 'assistant' ? message.content : []);
      if (result.text && !assistant.some((part) => part.type === 'text' && part.text.trim())) {
        assistant.push({ type: 'text', text: result.text });
      }
      return {
        totalTokens: result.usage.totalTokens,
        message: { role: 'assistant', content: assistant },
        toolCalls: result.toolCalls.map((call) => ({
          id: call.toolCallId,
          name: call.modelToolName ?? call.toolName,
          input: call.input,
          ...(call.rejection || call.normalizationFailure ? { rejection: call.rejection ?? call.normalizationFailure } : {}),
        })),
      };
    },
  };
}

function toGateway(message: LoopMessage): GatewayAgentMessage {
  if (message.role === 'tool') {
    return { role: 'tool', content: [{ type: 'tool-result', toolCallId: message.toolCallId, toolName: message.toolName, output: { type: message.isError ? 'error-text' : 'text', value: message.content } }] };
  }
  return message;
}
