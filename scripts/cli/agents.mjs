export const completedAgentLimit = 8;
const terminalStatuses = new Set(['completed', 'succeeded', 'failed', 'cancelled']);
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
  for (const call of view.toolCalls || []) {
    const run = call.agentInvocation;
    const task = call.projectTask;
    if (run) {
      const status = run.status || call.status;
      if (!activeStatuses.has(status) && !terminalStatuses.has(status)) continue;
      const update = progress.get(run.runId);
      agents.set(run.runId, { id: run.runId, name: run.agentName, status,
        stage: update?.stage || run.phase, progress: update?.progress, task: run.task,
        model: run.model, totalTokens: run.usage?.totalTokens, currentActivity: run.currentActivity, finishedAt: run.finishedAt });
    } else if (task && (activeStatuses.has(task.status) || terminalStatuses.has(task.status))) {
      agents.set(task.id, { id: task.id, name: ({ codex: 'Codex', claude: 'Claude Code' })[task.executor] || 'Coder',
        model: task.launch?.model || task.model, status: task.status, stage: task.stage, progress: task.progressText, task: task.goal, finishedAt: task.updatedAt });
    }
  }
  const all = [...agents.values()];
  // Snapshots contain the conversation's history. Keep active runs, then the newest
  // eight settled runs; no timer removes the only evidence of a finished task.
  const completed = all.filter((agent) => terminalStatuses.has(agent.status)).reverse()
    .sort((a, b) => (Date.parse(b.finishedAt) || 0) - (Date.parse(a.finishedAt) || 0)).slice(0, completedAgentLimit);
  return [...all.filter((agent) => activeStatuses.has(agent.status)), ...completed];
}

const statuses = { running: '处理中', waiting_for_input: '等待输入', waiting_for_recovery: '等待恢复', paused: '已暂停', completed: '已完成', succeeded: '已完成', failed: '失败', cancelled: '已取消' };
const stages = { tool: '调用工具', model: '处理任务', skill: '调用工具', recovery: '恢复中', starting: '启动中', working: '处理任务', responding: '回复中', waiting: '等待中' };

export function agentStateText(agent) {
  const status = statuses[agent.status] || '状态未知';
  if (agent.status !== 'running') return status;
  const tool = agent.currentActivity?.phase === 'tool' && agent.currentActivity.toolName?.trim();
  const detail = tool ? `调用 ${tool}` : agent.progress?.trim() || stages[agent.stage] || agent.stage || agent.task?.trim();
  return detail ? `${status} · ${detail}` : status;
}

/** Selected coder details share the list's authoritative snapshot. Unknown metrics stay absent. */
export function agentDetails(agent) {
  if (!agent) return ['当前无 coder 记录'];
  const stage = agent.stage || agent.currentActivity?.phase;
  return [agent.name, statuses[agent.status] || '状态未知',
    stage && `阶段 ${stages[stage] || stage}`,
    ...agentMetrics(agent),
    agent.currentActivity?.phase === 'tool' && agent.currentActivity.toolName && `工具 ${agent.currentActivity.toolName}`,
    agent.progress, agent.task, agent.conversationTitle || agent.conversationId,
  ].filter(Boolean);
}

export function agentMetrics(agent) {
  const model = typeof agent?.model === 'string' ? agent.model.trim() : '';
  return [model && `模型 ${model}`,
    Number.isSafeInteger(agent?.totalTokens) && agent.totalTokens >= 0 ? `Token ${agent.totalTokens.toLocaleString('en-US')}` : '',
  ].filter(Boolean);
}
