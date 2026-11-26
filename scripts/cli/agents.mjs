const terminalStatuses = new Set(['completed', 'succeeded', 'failed', 'cancelled']);
const activeStatuses = new Set(['running', 'waiting_for_input', 'waiting_for_recovery', 'paused']);

/** Execution state owns membership/status; delivered progress only enriches an existing run. */
export function executionAgents(view) {
  if (!view) return [];
  const progress = new Map();
  const taskProgress = new Map();
  for (const message of view.messages || []) {
    const report = message.agentMessage?.format === 'progress' ? message.agentMessage.payload : message.progressReport;
    const delivery = message.agentMessage;
    const taskId = delivery?.format === 'progress' ? delivery.backgroundTaskId : undefined;
    if (taskId) {
      const updates = taskProgress.get(taskId) ?? [];
      updates.push(delivery);
      taskProgress.set(taskId, updates);
    } else {
      for (const item of report?.items || []) progress.set(item.runId || item.id, item);
    }
  }
  const agents = new Map();
  for (const call of view.toolCalls || []) {
    const run = call.agentInvocation;
    const task = call.projectTask;
    if (run) {
      const status = run.status || call.status;
      if (!activeStatuses.has(status) && !terminalStatuses.has(status)) continue;
      const updates = (taskProgress.get(run.executionId) || []).toSorted((a, b) => b.seq - a.seq);
      const identifiers = new Set([run.runId, run.executionId].filter(Boolean));
      const update = updates.map(({ payload: { items } }) => items.find((item) =>
        identifiers.has(item.runId) || identifiers.has(item.id)) ?? items.findLast((item) => item.progress || item.stage))
        .find(Boolean) ?? progress.get(run.runId);
      agents.set(run.runId, { id: run.runId, name: run.agentName, status,
        stage: update?.stage || run.phase, progress: update?.progress, task: run.task, error: run.error,
        model: run.model, totalTokens: run.usage?.totalTokens, currentActivity: run.currentActivity,
        createdAt: run.createdAt ?? call.createdAt, finishedAt: run.finishedAt });
    } else if (task && (activeStatuses.has(task.status) || terminalStatuses.has(task.status))) {
      agents.set(task.id, { id: task.id, name: ({ codex: 'Codex', claude: 'Claude Code' })[task.executor] || 'Coder',
        model: task.launch?.model || task.model, status: task.status, stage: task.stage, progress: task.progressText, task: task.goal, error: task.error,
        createdAt: task.createdAt, finishedAt: task.updatedAt });
    }
  }
  return [...agents.values()];
}

export function completedAgents(agents) {
  const completionTime = (agent) => Date.parse(agent.finishedAt ?? agent.updatedAt) || 0;
  return agents.filter((agent) => terminalStatuses.has(agent.status)).reverse()
    .sort((a, b) => completionTime(b) - completionTime(a));
}

const statuses = { running: 'Running', waiting_for_input: 'Waiting for input', waiting_for_recovery: 'Waiting for recovery', paused: 'Paused', completed: 'Completed', succeeded: 'Completed', failed: 'Failed', cancelled: 'Cancelled' };
const stages = { tool: 'Running tool', model: 'Thinking', skill: 'Running tool', recovery: 'Recovering', starting: 'Starting', working: 'Working', responding: 'Replying', waiting: 'Waiting' };

export function agentStatusText(status) { return statuses[status] || 'Unknown'; }

export function agentStateText(agent) {
  const status = agentStatusText(agent.status);
  if (agent.status !== 'running') return status;
  const tool = agent.currentActivity?.phase === 'tool' && agent.currentActivity.toolName?.trim();
  const detail = tool ? `Running ${tool}` : agent.progress?.trim() || stages[agent.stage] || agent.stage || agent.task?.trim();
  return detail ? `${status} · ${detail}` : status;
}

/** Selected coder details share the list's authoritative snapshot. Unknown metrics stay absent. */
export function agentDetails(agent) {
  if (!agent) return ['No coder selected'];
  const stage = agent.stage || agent.currentActivity?.phase;
  return [agent.name, agentStatusText(agent.status),
    stage && `Stage ${stages[stage] || stage}`,
    ...agentMetrics(agent),
    agent.currentActivity?.phase === 'tool' && agent.currentActivity.toolName && `Tool ${agent.currentActivity.toolName}`,
    agent.progress, agent.task, agent.conversationTitle || agent.conversationId,
  ].filter(Boolean);
}

export function agentMetrics(agent) {
  const model = typeof agent?.model === 'string' ? agent.model.trim() : '';
  return [model && `Model ${model}`,
    Number.isSafeInteger(agent?.totalTokens) && agent.totalTokens >= 0 ? `Token ${agent.totalTokens.toLocaleString('en-US')}` : '',
  ].filter(Boolean);
}
