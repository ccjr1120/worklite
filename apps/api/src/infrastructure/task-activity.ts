import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ToolCall, ToolMessage } from '@worklite/agent-runtime';

const LIMIT = 2000;
const clip = (text: string) => text.length > LIMIT ? `${text.slice(0, LIMIT)}…` : text;

/** Records tool calls from coder and its sub-agents, with their input and result, in the same task log. */
export async function recordTaskActivity(directory: string, call: Pick<ToolCall, 'id' | 'name' | 'input'>, message: ToolMessage): Promise<void> {
  const { content, isError } = message;
  const input = clip(typeof call.input === 'string' ? call.input : JSON.stringify(call.input ?? null));
  const entry = { at: new Date().toISOString(), id: call.id, tool: call.name, input, isError, output: clip(content) };
  await appendFile(join(directory, 'activity.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
}
