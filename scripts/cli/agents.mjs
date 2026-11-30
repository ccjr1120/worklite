const terminalStatuses = new Set(['completed', 'succeeded', 'failed', 'cancelled']);
const activeStatuses = new Set(['running', 'waiting_for_input', 'waiting_for_recovery', 'paused']);

/** Group accepted dispatches by the background execution they refer to. */
export function executionAgents(view) {
  if (!view) return [];
  const agents = new Map();
  for (const call of view.toolCalls || []) {
    const run = call.agentInvocation;
    if (run?.executionId) {
      const status = run.status;
      if (!activeStatuses.has(status) && !terminalStatuses.has(status)) continue;
      agents.set(run.executionId, { id: run.executionId, executionId: run.executionId, name: run.agentName, status,
        stage: run.phase, progress: run.progress, task: run.task, error: run.error,
        model: run.model, totalTokens: run.usage?.totalTokens, currentActivity: run.currentActivity,
        createdAt: run.createdAt ?? call.createdAt, finishedAt: run.finishedAt });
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
