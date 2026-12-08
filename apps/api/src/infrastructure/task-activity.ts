import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelAdapter, ToolCall, ToolMessage } from '@worklite/agent-runtime';
import type { BgTaskActivity, BgTaskStep } from '@worklite/contracts';

const LIMIT = 2000;
const clip = (text: string) => text.length > LIMIT ? `${text.slice(0, LIMIT)}…` : text;

/** Records tool calls from coder and its sub-agents, with their input and result, in the same task log. */
export async function recordTaskActivity(directory: string, call: Pick<ToolCall, 'id' | 'name' | 'input'>, message: ToolMessage): Promise<void> {
  const { content, isError } = message;
  const input = clip(typeof call.input === 'string' ? call.input : JSON.stringify(call.input ?? null));
  await appendActivity(directory, { id: call.id, tool: call.name, input, isError, output: clip(content) });
}

function appendActivity(directory: string, entry: Record<string, unknown>): Promise<void> {
  return appendFile(join(directory, 'activity.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
}

export function recordTaskRun(directory: string): Promise<void> {
  return appendActivity(directory, { kind: 'run' });
}

export function recordTaskStep(directory: string, call: Pick<ToolCall, 'id' | 'name'>): Promise<void> {
  return appendActivity(directory, { id: call.id, tool: call.name, status: 'running' });
}

export async function recordTaskMessage(directory: string, text: string): Promise<void> {
  if (text.trim()) await appendActivity(directory, { kind: 'message', text });
}

/** Record the assistant text accompanying tool calls. The caller publishes the final reply. */
export function recordTaskModelMessages(model: ModelAdapter, directory: string): ModelAdapter {
  return {
    async step(input) {
      const step = await model.step(input);
      if (step.toolCalls.length) {
        const text = step.message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
        await recordTaskMessage(directory, text);
      }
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
      activity.push({ kind: 'message', text: entry.text, at: entry.at });
    } else if (typeof entry.tool === 'string' && entry.status === 'running' && typeof entry.id === 'string') {
      const step: BgTaskStep = { kind: 'tool', tool: entry.tool, status: 'running', at: entry.at };
      inFlight.set(entry.id, step);
      activity.push(step);
    } else if (typeof entry.tool === 'string' && typeof entry.isError === 'boolean') {
      const status = entry.isError ? 'failed' : 'completed';
      const step = inFlight.get(entry.id);
      if (step) {
        step.status = status;
        inFlight.delete(entry.id);
      } else {
        activity.push({ kind: 'tool', tool: entry.tool, status, at: entry.at });
      }
    }
  }
  if (!running) interruptSteps();
  return activity;
}
