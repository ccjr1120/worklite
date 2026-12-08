import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ModelAdapter, ToolCall, ToolMessage } from '@worklite/agent-runtime';
import type { BgTaskActivity, BgTaskStep } from '@worklite/contracts';

const LIMIT = 240;
function summary(value: unknown): string | undefined {
  if (value == null) return undefined;
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  const text = stripVTControlCharacters(raw).replace(/\s+/g, ' ').trim();
  return text.length > LIMIT ? `${text.slice(0, LIMIT - 1).replace(/[\uD800-\uDBFF]$/u, '')}…` : text || undefined;
}

/** Records tool calls from coder and its sub-agents in the same task log. */
export async function recordTaskActivity(directory: string, call: ToolCall, message: ToolMessage): Promise<void> {
  await appendActivity(directory, {
    id: call.id, tool: call.name, input: summary(call.input), isError: message.isError, output: summary(message.content),
  });
}

function appendActivity(directory: string, entry: Record<string, unknown>): Promise<void> {
  return appendFile(join(directory, 'activity.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
}

export function recordTaskRun(directory: string): Promise<void> {
  return appendActivity(directory, { kind: 'run' });
}

export function recordTaskStep(directory: string, call: ToolCall): Promise<void> {
  return appendActivity(directory, { id: call.id, tool: call.name, status: 'running', input: summary(call.input) });
}

export async function recordTaskMessage(directory: string, text: string): Promise<void> {
  const message = summary(text);
  if (message) await appendActivity(directory, { kind: 'message', text: message });
}

/** Record assistant text once per model step, before its tools execute. */
export function recordTaskModelMessages(model: ModelAdapter, directory: string): ModelAdapter {
  return {
    async step(input) {
      const step = await model.step(input);
      const text = step.message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
      await recordTaskMessage(directory, text);
      return step;
    },
  };
}

export async function readTaskActivity(directory: string, running: boolean): Promise<BgTaskActivity[]> {
  const log = await readFile(join(directory, 'activity.jsonl'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const activity: BgTaskActivity[] = [];
  const inFlight = new Map<string, BgTaskStep>();
  function interruptSteps() {
    for (const step of inFlight.values()) step.status = 'interrupted';
    inFlight.clear();
  }
  for (const line of log.split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // A malformed or partially written line does not hide the other records.
      continue;
    }
    if (typeof entry?.at !== 'string') continue;
    if (entry.kind === 'run') {
      interruptSteps();
    } else if (entry.kind === 'message' && typeof entry.text === 'string') {
      const text = summary(entry.text);
      if (text) activity.push({ kind: 'message', text, at: entry.at });
    } else if (typeof entry.tool === 'string' && entry.status === 'running' && typeof entry.id === 'string') {
      const step: BgTaskStep = { kind: 'tool', tool: entry.tool, status: 'running', at: entry.at, input: summary(entry.input) };
      inFlight.set(entry.id, step);
      activity.push(step);
    } else if (typeof entry.tool === 'string' && typeof entry.isError === 'boolean') {
      const status = entry.isError ? 'failed' : 'completed';
      const step = inFlight.get(entry.id);
      // Append the result at completion, after any messages or nested calls emitted in the meantime.
      activity.push({
        kind: 'tool', tool: entry.tool, status, at: entry.at,
        input: step?.input ? undefined : summary(entry.input), output: summary(entry.output),
      });
      inFlight.delete(entry.id);
    }
  }
  if (!running) interruptSteps();
  return activity;
}
