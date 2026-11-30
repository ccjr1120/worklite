import { jsonObject, type JsonObject, SubscriptionCliError } from './rpc.ts';

export type SubscriptionTool = { name: string; description: string; inputSchema: JsonObject };
export type SubscriptionUsage = { input: number; output: number; cached?: number; reasoning?: number };
export type SubscriptionInput = ReturnType<typeof subscriptionInput>;

function itemText(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value) ?? '';
}

export function subscriptionInput(model: string, body: JsonObject) {
  const input = body.input;
  if (typeof input !== 'string' && !Array.isArray(input)) {
    throw new SubscriptionCliError('Subscription CLI expects a Responses input string or items.', 400);
  }
  const items = typeof input === 'string'
    ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] }]
    : input.map((item) => {
      const { id: _id, status: _status, ...rest } = jsonObject(item);
      const normalized = rest.type || !rest.role ? rest : { ...rest, type: 'message' };
      if (normalized.type === 'message' && typeof normalized.content === 'string') {
        const type = normalized.role === 'assistant' ? 'output_text' : 'input_text';
        return { ...normalized, content: [{ type, text: normalized.content }] };
      }
      return normalized;
    });
  const developer = items.filter((item) => item.type === 'message' && (item.role === 'system' || item.role === 'developer'));
  const instructions = [
    typeof body.instructions === 'string' ? body.instructions : '',
    ...developer.map((item) => messageParts(item.content).map((part) => part.text).filter(Boolean).join('\n')),
  ].filter(Boolean).join('\n\n');
  const history = items.filter((item) => item.type !== 'reasoning' && !developer.includes(item));
  if (history.some((item) => !['message', 'function_call', 'function_call_output'].includes(String(item.type)))) {
    throw new SubscriptionCliError('An input item is unsupported by the subscription CLI.', 400);
  }

  const tools: SubscriptionTool[] = [];
  if (body.tool_choice !== 'none' && Array.isArray(body.tools)) {
    for (const value of body.tools) {
      const tool = jsonObject(value);
      if (tool.type !== 'function' || typeof tool.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) {
        throw new SubscriptionCliError('Subscription CLI tools must be named function definitions.', 400);
      }
      tools.push({ name: tool.name, description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: { type: 'object', ...jsonObject(tool.parameters) } });
    }
  }
  const format = jsonObject(jsonObject(body.text).format);
  const outputSchema = format.type === 'json_schema' ? jsonObject(format.schema) : undefined;
  const jsonInstructions = outputSchema
    ? `Return only JSON conforming to this JSON Schema: ${JSON.stringify(outputSchema)}.`
    : format.type === 'json_object' ? 'Return a JSON object as the entire answer.' : '';
  const effort = jsonObject(body.reasoning).effort;
  const tier = body.service_tier;
  return {
    model,
    instructions: [instructions, jsonInstructions].filter(Boolean).join('\n\n'),
    outputSchema,
    history,
    tools,
    effort: typeof effort === 'string' ? effort : undefined,
    serviceTier: tier === 'fast' || tier === 'priority' ? 'priority' : tier === 'flex' ? 'flex' : undefined,
  };
}

export function toolOutputs(input: SubscriptionInput) {
  return input.history.flatMap((item) => item.type === 'function_call_output' && typeof item.call_id === 'string'
    ? [{ id: item.call_id, output: itemText(item.output) }]
    : []);
}

export function messageParts(content: unknown) {
  return typeof content === 'string' ? [{ type: 'input_text', text: content }] as JsonObject[]
    : Array.isArray(content) ? content.map(jsonObject) : [];
}

export function extractTurn(input: SubscriptionInput) {
  const last = input.history.at(-1);
  if (last?.type === 'message' && last.role === 'user') {
    return { context: input.history.slice(0, -1), parts: messageParts(last.content) };
  }
  return { context: input.history, parts: [{ type: 'input_text', text: 'Continue from the conversation history.' }] as JsonObject[] };
}

export function cliTextHistory(history: readonly JsonObject[]): string {
  if (!history.length) return '';
  const transcript = history.map((item) => {
    if (item.type === 'message') {
      return { role: item.role, content: messageParts(item.content).map((part) => part.type === 'input_image' ? '[Image]' : part.text).filter(Boolean).join('\n') };
    }
    if (item.type === 'function_call') return { type: item.type, name: item.name, arguments: item.arguments, call_id: item.call_id };
    return { type: item.type, call_id: item.call_id, output: item.output };
  });
  return `Conversation history, in order:\n${JSON.stringify(transcript)}\n\nCurrent user message:\n`;
}
