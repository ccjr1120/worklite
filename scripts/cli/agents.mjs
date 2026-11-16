const activeStatuses = new Set(['running', 'waiting_for_input', 'waiting_for_recovery', 'paused']);

/** Execution state owns membership/status; delivered progress only enriches an existing run. */
export function executionAgents(view) {
  if (!view) return [];
  const progress = new Map();
  for (const message of view.messages || []) {
    const report = message.agentMessage?.format === 'progress' ? message.agentMessage.payload : message.progressReport;
    for (const item of report?.items || []) progress.set(item.runId || item.id, item);
  }
  const agents = new Map();
  if (activeStatuses.has(view.status)) {
    agents.set(view.id, { id: view.id, name: 'Chat', status: view.status, stage: view.phase });
  }
  for (const call of view.toolCalls || []) {
    const run = call.agentInvocation;
    const task = call.projectTask;
    if (run) {
      const status = run.status || call.status;
      if (!activeStatuses.has(status)) continue;
      const update = progress.get(run.runId);
      agents.set(run.runId, { id: run.runId, name: run.agentName, status,
        stage: update?.stage || run.phase, progress: update?.progress });
    } else if (task && activeStatuses.has(task.status)) {
      agents.set(task.id, { id: task.id, name: ({ codex: 'Codex', claude: 'Claude Code' })[task.executor] || 'Coder',
        status: task.status, stage: task.stage, progress: task.progressText });
    }
  }
  return [...agents.values()];
}
