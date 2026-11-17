/** Convert the two existing detail APIs into the same ordered display transcript. */
export function coderTranscript(detail, kind = 'execution') {
  const run = kind === 'project_task' ? detail : detail.run;
  if (!run) return [];
  const activities = kind === 'project_task' ? projectActivities(run.activities || []) : run.activities || [];
  const entries = activities.filter((entry) => entry.kind === 'tool' || entry.text?.trim());
  const output = (kind === 'project_task' ? run.result : run.output)?.trim();
  const messages = entries.filter((entry) => entry.kind === 'message').map((entry) => entry.text.trim());
  if (output && !messages.includes(output) && messages.join('\n\n') !== output) entries.push({ id: 'result', kind: 'message', text: output });
  if (run.error) entries.push({ id: 'error', kind: 'error', text: run.error });
  return entries;
}

function projectActivities(recorded) {
  const entries = [], tools = new Map();
  for (const [index, event] of recorded.entries()) {
    const id = event.itemId || String(index);
    if (event.itemType === 'reasoning' || event.phase === 'claude.reasoning') {
      if (event.text) entries.push({ id: `reasoning:${id}`, kind: 'reasoning', text: event.text });
    } else if (event.itemType === 'agentMessage' || event.phase === 'claude.agent_message') {
      if (event.text) entries.push({ id: `message:${id}`, kind: 'message', text: event.text });
    } else if (['claude.tool_started', 'claude.tool_completed', 'codex.item_started', 'codex.item_completed'].includes(event.phase) && event.itemType) {
      const previous = tools.get(id);
      const entry = { ...previous, id: `tool:${id}`, kind: 'tool', toolName: event.toolName || event.itemType,
        status: event.status || (event.phase.endsWith('completed') ? 'completed' : 'running'),
        ...(event.input !== undefined ? { input: event.input } : {}),
        ...(event.output !== undefined ? { output: event.output } : {}),
        ...(event.summary ? { summary: event.summary } : {}),
      };
      if (previous) Object.assign(previous, entry);
      else { entries.push(entry); tools.set(id, entry); }
    } else if (event.text) entries.push({ id: `message:${index}`, kind: 'message', text: event.text });
  }
  return entries;
}

const text = (value) => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value, null, 2);

export function toolTranscript(entry, expanded = false) {
  const input = text(entry.input), output = text(entry.output);
  let argument = input;
  try {
    const parsed = JSON.parse(input);
    argument = parsed.cmd || parsed.command || parsed.file_path || parsed.path || input;
  } catch { /* Engine summaries may already be plain commands. */ }
  const summary = entry.summary || argument;
  const lines = output.split('\n');
  const hidden = !expanded && lines.length > 4 ? lines.length - 4 : 0;
  const statuses = { running: '执行中', completed: '完成', failed: '失败', interrupted: '已中断', cancelled: '已中断' };
  return {
    title: `● ${entry.toolName} · ${statuses[entry.status] || entry.status || '执行中'}`,
    input: expanded ? input || summary : summary,
    output: `${output ? `⎿ ${lines.slice(0, hidden ? 4 : undefined).join('\n  ')}` : ''}${hidden ? `\n  … 另 ${hidden} 行（点击展开）` : ''}`,
  };
}
