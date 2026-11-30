import type { AgentExecutionUsage, AgentRunDetailView, AgentRunActivityView, AgentToolCallView, ChatCoder } from '@worklite/contracts';

// Text and rules mirror the CLI (scripts/cli/agents.mjs, coder-transcript.mjs, terminal.mjs)
// so the Web Chat reads the same as the terminal client.

const COMMANDS: Record<string, string> = {
  '/help': 'Show commands and shortcuts', '/new': 'Start a new session (keeps history)', '/sessions': 'List or search sessions',
  '/coders': 'List workspace coders', '/transfer': 'Transfer coder: /transfer <index|id> <sessionId|here>',
  '/resume': 'Resume session: /resume <id|index>', '/more': 'Next page of sessions', '/history': 'Reload current conversation',
  '/model': 'Switch Chat model: /model [provider/model|index]',
  '/answer': 'Answer recovery prompt: /answer adopt|fail',
  '/cancel': 'Stop active run', '/retry': 'Reconnect or retry pending delivery', '/status': 'Show session status',
  '/clear': 'Start a new session (alias of /new)', '/settings': 'Open Chat settings',
  '/split': 'Open the lower chat pane', '/unsplit': 'Hide the lower chat pane',
};

export const HELP_TEXT = `${Object.entries(COMMANDS).map(([key, value]) => `${key.padEnd(12)} ${value}`).join('\n')}

Enter send · Shift+Enter / backslash+Enter newline · Tab complete · ↑↓ history
Esc edit latest queued message, or stop with an empty queue and draft
F1 help · Ctrl+C clear draft / stop · F6 or click a pane to focus it
Paste images with Ctrl/Cmd+V (PNG/JPEG/GIF/WebP).`;

export function commandOptions(text: string) {
  return Object.entries(COMMANDS)
    .filter(([command, description]) => command.startsWith(text) || description.includes(text.slice(1)))
    .map(([command, description]) => ({ value: command, name: `${command.padEnd(12)} ${description}` }));
}

const terminalStatuses = new Set(['completed', 'succeeded', 'failed', 'cancelled']);
const statuses: Record<string, string> = { running: 'Running', waiting_for_input: 'Waiting for input', waiting_for_recovery: 'Waiting for recovery', paused: 'Paused', completed: 'Completed', succeeded: 'Completed', failed: 'Failed', cancelled: 'Cancelled' };
const stages: Record<string, string> = { tool: 'Running tool', model: 'Thinking', skill: 'Running tool', recovery: 'Recovering', starting: 'Starting', working: 'Working', responding: 'Replying', waiting: 'Waiting' };

export const singleLine = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();
export const agentStatusText = (status: string | undefined) => (status && statuses[status]) || 'Unknown';
export const isSettled = (status: string) => terminalStatuses.has(status);
export const taskTitle = (agent: Pick<ChatCoder, 'id' | 'name' | 'task'>) => [singleLine(agent.name), singleLine(agent.task)].filter(Boolean).join(': ') || singleLine(agent.id);

export function agentStateText(agent: Pick<ChatCoder, 'status'> & Partial<Pick<ChatCoder, 'currentActivity' | 'progress' | 'stage' | 'task'>>) {
  const status = agentStatusText(agent.status);
  if (agent.status !== 'running') return status;
  const tool = agent.currentActivity?.phase === 'tool' && agent.currentActivity.toolName?.trim();
  const detail = tool ? `Running ${tool}` : agent.progress?.trim() || (agent.stage && (stages[agent.stage] || agent.stage)) || agent.task?.trim();
  return detail ? `${status} · ${detail}` : status;
}

export function agentMetrics(agent: Pick<ChatCoder, 'model' | 'totalTokens'> | undefined) {
  const model = agent?.model?.trim() ?? '';
  return [model && `Model ${model}`,
    Number.isSafeInteger(agent?.totalTokens) && agent!.totalTokens! >= 0 ? `Token ${agent!.totalTokens!.toLocaleString('en-US')}` : '',
  ].filter(Boolean);
}

export function completedAgents(agents: ChatCoder[]) {
  const completionTime = (agent: ChatCoder) => Date.parse(agent.updatedAt) || 0;
  return agents.filter((agent) => terminalStatuses.has(agent.status)).reverse()
    .sort((a, b) => completionTime(b) - completionTime(a));
}

export function taskElapsedText(createdAt: string | undefined, now: number) {
  const started = Date.parse(createdAt ?? '');
  if (!Number.isFinite(started)) return '';
  const seconds = Math.max(0, Math.floor((now - started) / 1_000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatCoders(items: ChatCoder[]) {
  return items.length ? items.map((item, index) => `${index + 1}. ${item.id}  ${singleLine(item.name)} · ${singleLine(agentStateText(item))}\n   ${singleLine(item.conversationTitle) || item.conversationId || 'Unassigned'}${item.conversationTitle && item.conversationId ? ` (${item.conversationId})` : ''}`).join('\n') : 'No coders.';
}

const tokenCount = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const formatTokens = (count: number) => count < 1_000 ? tokenCount.format(count) : `${tokenCount.format(count / 1_000)}k`;

export function chatTokenText(usage?: AgentExecutionUsage) {
  const input = usage?.inputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  return `Chat tokens ${formatTokens(input + output)} (in ${formatTokens(input)} · out ${formatTokens(output)})`;
}

export function replyDurationText(ms: number | undefined) {
  if (ms === undefined || !Number.isFinite(ms)) return 'Took —';
  if (ms < 1_000) return `Took ${ms} ms`;
  if (ms < 60_000) return `Took ${(ms / 1_000).toFixed(1)} s`;
  const seconds = Math.floor(ms / 1_000);
  return `Took ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export const toolCountText = (count: number) => `${count} ${count === 1 ? 'tool' : 'tools'}`;

const SUMMARY_KEYS = [
  'cmd', 'command', 'CommandLine', 'file_path', 'path', 'Path', 'notebook_path',
  'pattern', 'Pattern', 'query', 'Query', 'url', 'Url', 'SearchPath', 'Directory',
  'description', 'toolSummary',
];

function compactLine(value: string, limit = 200) {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1).trimEnd()}…` : clean;
}

function reasoningStepSummary(value: string) {
  const first = value.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  const stripped = first.replace(/^(?:#+\s+|[-*•]\s+)/, '').replace(/\*\*(.*?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
  return compactLine(stripped, 160);
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const paths = (items: unknown[]) => items.map((item) => typeof item === 'string' ? item : isRecord(item) && typeof item.path === 'string' ? item.path : '').filter((path) => path.trim()).join(', ');

function toolStepSummary(entry: ToolEntry) {
  const toolName = entry.toolName.trim();
  if (entry.summary?.trim()) {
    const raw = entry.summary.trim();
    return compactLine(toolName && raw.startsWith(`${toolName} `) ? raw.slice(toolName.length + 1) : raw);
  }
  const rawInput = entry.input?.trim();
  if (!rawInput) return '';
  try {
    const parsed: unknown = JSON.parse(rawInput);
    if (typeof parsed === 'string') return compactLine(parsed);
    if (Array.isArray(parsed)) return compactLine(paths(parsed));
    if (!isRecord(parsed)) return '';
    const nested = isRecord(parsed.input) ? { ...parsed.input, ...parsed } : parsed;
    for (const key of SUMMARY_KEYS) {
      const candidate = nested[key];
      if (typeof candidate === 'string' && candidate.trim() && candidate.trim() !== toolName) return compactLine(candidate);
    }
    if (Array.isArray(nested.changes)) return compactLine(paths(nested.changes));
    if (Array.isArray(nested.files)) return compactLine(paths(nested.files));
    return '';
  } catch {
    return compactLine(rawInput);
  }
}

export type ToolEntry = { id: string; kind: 'tool'; toolName: string; status: string; summary?: string; input?: string; count?: number };
export type TranscriptEntry = ToolEntry | { id: string; kind: 'message' | 'reasoning' | 'error'; text: string };

export function toolTranscript(entry: ToolEntry) {
  const toolStatuses: Record<string, string> = { running: 'Running', completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted', cancelled: 'Cancelled' };
  const status = toolStatuses[entry.status] || entry.status || 'Running';
  return { title: `● ${entry.toolName} · ${status}`, status, summary: toolStepSummary(entry) };
}

export function groupToolCalls<T extends TranscriptEntry>(activities: T[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const activity of activities) {
    const previous = entries.at(-1);
    if (activity.kind !== 'tool' || previous?.kind !== 'tool') {
      entries.push(activity.kind === 'tool' ? { ...(activity as ToolEntry), count: 1 } : activity);
      continue;
    }
    const tool = activity as ToolEntry;
    const current = tool.status === 'running' || previous.status !== 'running' ? tool : previous;
    entries[entries.length - 1] = { ...current, id: previous.id, count: (previous.count ?? 1) + 1 };
  }
  return entries;
}

export function chatToolActivity(call: AgentToolCallView): ToolEntry {
  return { id: call.id, kind: 'tool', toolName: call.mcpToolName || call.skillName || 'unknown', status: call.agentInvocation && call.status === 'completed' ? 'Accepted' : call.status, summary: call.scriptPath ?? undefined };
}

/** A coder run detail as an ordered step transcript. */
export function coderTranscript(detail: AgentRunDetailView): TranscriptEntry[] {
  const run = detail.run;
  const entries = (run.activities ?? []).flatMap((entry: AgentRunActivityView): TranscriptEntry[] => {
    if (entry.kind === 'tool') return [{ id: entry.id, kind: 'tool', toolName: entry.toolName, status: entry.status, summary: entry.summary, input: entry.input }];
    if (entry.kind === 'reasoning') {
      const summary = reasoningStepSummary(entry.text);
      return summary ? [{ ...entry, text: summary }] : [];
    }
    return entry.text.trim() ? [entry] : [];
  });
  const transcript = groupToolCalls(entries);
  const output = run.output?.trim();
  const messages = transcript.flatMap((entry) => entry.kind === 'message' ? [entry.text.trim()] : []);
  if (output && !messages.includes(output) && messages.join('\n\n') !== output) transcript.push({ id: 'result', kind: 'message', text: output });
  if (run.error) transcript.push({ id: 'error', kind: 'error', text: run.error });
  return transcript;
}
