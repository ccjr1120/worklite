import type { AgentRunActivityView } from '@worklite/contracts';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// A native delegated invocation owns its saved model checkpoint. Read only its displayable
// text and tool exchanges; system prompts, user input and protocol metadata are omitted.
export function nativeRunActivities(value: unknown, prefix: string, active: boolean): AgentRunActivityView[] {
  if (!Array.isArray(value)) return [];
  const activities: AgentRunActivityView[] = [];
  const tools = new Map<string, Extract<AgentRunActivityView, { kind: 'tool' }>>();
  for (const [index, raw] of value.entries()) {
    const message = object(raw);
    if (message.role !== 'assistant' && message.role !== 'tool') continue;
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    if (!Array.isArray(content)) continue;
    for (const [partIndex, rawPart] of content.entries()) {
      const part = object(rawPart);
      const id = `${prefix}:${index}:${partIndex}`;
      if (message.role === 'assistant' && (part.type === 'text' || part.type === 'reasoning') && typeof part.text === 'string' && part.text.trim()) {
        activities.push({ id, kind: part.type === 'reasoning' ? 'reasoning' : 'message', text: part.text });
      }
      if (message.role === 'assistant' && part.type === 'tool-call' && typeof part.toolCallId === 'string' && typeof part.toolName === 'string') {
        const tool: Extract<AgentRunActivityView, { kind: 'tool' }> = { id, kind: 'tool', toolName: part.toolName, input: JSON.stringify(part.input, null, 2), status: active ? 'running' : 'interrupted' };
        activities.push(tool);
        tools.set(part.toolCallId, tool);
      }
      if (message.role === 'tool' && part.type === 'tool-result' && typeof part.toolCallId === 'string') {
        const tool = tools.get(part.toolCallId);
        if (!tool) continue;
        const output = object(part.output);
        tool.output = typeof output.value === 'string' ? output.value : JSON.stringify(output.value ?? part.output, null, 2);
        tool.status = typeof output.type === 'string' && output.type.startsWith('error') ? 'failed' : 'completed';
      }
    }
  }
  return activities;
}
