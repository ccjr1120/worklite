import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ToolMessage } from '@worklite/agent-runtime';

/** Records tool results from coder and its sub-agents in the same task log. */
export async function recordTaskActivity(directory: string, call: { id: string; name: string }, message: ToolMessage): Promise<void> {
  const { content, isError } = message;
  const output = content.length > 2000 ? `${content.slice(0, 2000)}…` : content;
  const entry = { at: new Date().toISOString(), id: call.id, tool: call.name, isError, output };
  await appendFile(join(directory, 'activity.jsonl'), JSON.stringify(entry) + '\n');
}
