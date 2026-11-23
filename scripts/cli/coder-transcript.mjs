const CODEX_TOOL_TYPES = new Set([
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'webSearch', 'imageView', 'imageGeneration', 'collabAgentToolCall',
]);
const SUMMARY_KEYS = [
  'cmd', 'command', 'CommandLine', 'file_path', 'path', 'Path', 'notebook_path',
  'pattern', 'Pattern', 'query', 'Query', 'url', 'Url', 'SearchPath', 'Directory',
  'description', 'toolSummary',
];

function compactLine(value, limit = 200) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1).trimEnd()}…` : clean;
}

function reasoningStepSummary(value) {
  const first = String(value || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  const stripped = first.replace(/^(?:#+\s+|[-*•]\s+)/, '').replace(/\*\*(.*?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
  return compactLine(stripped, 160);
}

/** Convert the two existing detail APIs into the same ordered step transcript. */
export function coderTranscript(detail, kind = 'execution') {
  const run = kind === 'project_task' ? detail : detail.run;
  if (!run) return [];
  const activities = kind === 'project_task' ? projectActivities(run.activities || []) : run.activities || [];
  const entries = activities.flatMap((entry) => {
    if (entry.kind === 'tool') {
      const next = { ...entry };
      delete next.output;
      return [next];
    }
    if (entry.kind === 'reasoning') {
      const summary = reasoningStepSummary(entry.text);
      return summary ? [{ ...entry, text: summary }] : [];
    }
    return entry.text?.trim() ? [entry] : [];
  });
  const transcript = kind === 'project_task' ? entries : groupToolCalls(entries);
  const output = (kind === 'project_task' ? run.result : run.output)?.trim();
  const messages = transcript.filter((entry) => entry.kind === 'message').map((entry) => entry.text.trim());
  if (output && !messages.includes(output) && messages.join('\n\n') !== output) transcript.push({ id: 'result', kind: 'message', text: output });
  if (run.error) transcript.push({ id: 'error', kind: 'error', text: run.error });
  return transcript;
}

export function groupToolCalls(activities) {
  const entries = [];
  for (const activity of activities) {
    const previous = entries.at(-1);
    if (activity.kind !== 'tool' || previous?.kind !== 'tool') {
      entries.push(activity.kind === 'tool' ? { ...activity, count: 1 } : activity);
      continue;
    }
    const current = activity.status === 'running' || previous.status !== 'running' ? activity : previous;
    entries[entries.length - 1] = { ...current, id: previous.id, count: previous.count + 1 };
  }
  return entries;
}

function projectActivities(recorded) {
  const entries = [], tools = new Map();
  for (const [index, event] of recorded.entries()) {
    const id = event.itemId || String(index);
    if (event.itemType === 'reasoning' || event.phase === 'claude.reasoning' || event.phase === 'antigravity.reasoning') {
      if (event.text) entries.push({ id: `reasoning:${id}`, kind: 'reasoning', text: event.text });
    } else if (event.itemType === 'agentMessage' || event.phase === 'claude.agent_message' || event.phase === 'antigravity.agent_message') {
      if (event.text) entries.push({ id: `message:${id}`, kind: 'message', text: event.text });
    } else if (['claude.tool_started', 'claude.tool_completed', 'antigravity.tool_started', 'antigravity.tool_completed', 'codex.item_started', 'codex.item_completed'].includes(event.phase) && (event.toolName || event.itemType)) {
      if (event.phase.startsWith('codex.') && event.itemType && !CODEX_TOOL_TYPES.has(event.itemType)) continue;
      const previous = tools.get(id);
      const entry = {
        ...previous,
        id: `tool:${id}`,
        kind: 'tool',
        toolName: event.toolName || event.itemType,
        status: event.status || (event.phase.endsWith('completed') ? 'completed' : 'running'),
        ...(event.input !== undefined ? { input: event.input } : {}),
        ...(event.summary ? { summary: event.summary } : {}),
      };
      if (previous) Object.assign(previous, entry);
      else { entries.push(entry); tools.set(id, entry); }
    } else if (event.text) entries.push({ id: `message:${index}`, kind: 'message', text: event.text });
  }
  return entries;
}

function toolStepSummary(entry) {
  const toolName = typeof entry?.toolName === 'string' ? entry.toolName.trim() : '';
  if (typeof entry?.summary === 'string' && entry.summary.trim()) {
    const raw = entry.summary.trim();
    const stripped = toolName && raw.startsWith(`${toolName} `) ? raw.slice(toolName.length + 1) : raw;
    return compactLine(stripped);
  }
  if (entry?.input == null) return '';
  const rawInput = typeof entry.input === 'string' ? entry.input : JSON.stringify(entry.input);
  if (!rawInput.trim()) return '';
  try {
    const parsed = typeof entry.input === 'object' ? entry.input : JSON.parse(rawInput);
    if (typeof parsed === 'string') return compactLine(parsed);
    if (Array.isArray(parsed)) {
      return compactLine(parsed.map((item) => item?.path).filter((path) => typeof path === 'string' && path.trim()).join(', '));
    }
    if (parsed && typeof parsed === 'object') {
      const nested = parsed.input && typeof parsed.input === 'object' && !Array.isArray(parsed.input) ? { ...parsed.input, ...parsed } : parsed;
      for (const key of SUMMARY_KEYS) {
        const candidate = nested[key];
        if (typeof candidate === 'string' && candidate.trim() && candidate.trim() !== toolName) {
          return compactLine(candidate);
        }
      }
      if (Array.isArray(nested.changes)) {
        return compactLine(nested.changes.map((item) => item?.path).filter((path) => typeof path === 'string' && path.trim()).join(', '));
      }
      if (Array.isArray(nested.files)) {
        return compactLine(nested.files.map((item) => typeof item === 'string' ? item : item?.path).filter((path) => typeof path === 'string' && path.trim()).join(', '));
      }
      return '';
    }
    return '';
  } catch {
    return compactLine(rawInput);
  }
}

export function toolTranscript(entry) {
  const statuses = { running: 'Running', completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted', cancelled: 'Cancelled' };
  const status = statuses[entry.status] || entry.status || 'Running';
  return {
    title: `● ${entry.toolName} · ${status}`,
    status,
    summary: toolStepSummary(entry),
  };
}

export function chatToolActivity(call) {
  return {
    id: call.id,
    kind: 'tool',
    toolName: call.mcpToolName || call.skillName || (call.shell ? 'shell' : 'unknown'),
    status: call.status,
    summary: call.shell?.command || call.scriptPath,
  };
}
