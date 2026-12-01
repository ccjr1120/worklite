import type { AgentExecutionPhase, AgentExecutionStatus, AgentToolCallView } from '@worklite/contracts';
import type { AgentDispatchReceipt } from '@worklite/db';

type Invocation = NonNullable<AgentToolCallView['agentInvocation']>;
type Background = { id: string; status: AgentExecutionStatus; phase: AgentExecutionPhase; error?: string | null;
  updatedAt?: Date; progress?: string | null; currentActivity?: Invocation['currentActivity'] };

export function agentInvocationDisplays(
  calls: Array<{ id: string; input: unknown; dispatchReceipt: AgentDispatchReceipt | null }>,
  rows: Array<{ id: string; metadata: Record<string, unknown> }>,
  executions: Background[],
): Map<string, Invocation> {
  const result = new Map<string, Invocation>();
  const byId = new Map(executions.map((execution) => [execution.id, execution]));
  const runs = new Map(rows.map((row) => [row.id, row.metadata]));
  for (const call of calls) {
    if (!call.dispatchReceipt) continue;
    const { agentId, agentName, runId, executionId } = call.dispatchReceipt;
    const background = byId.get(executionId);
    const activity = runs.get(runId)?.currentActivity as Invocation['currentActivity'];
    const task = (call.input as { task?: unknown } | null)?.task;
    result.set(call.id, { agentId, agentName, runId, executionId, task: typeof task === 'string' ? task : task == null ? '' : JSON.stringify(task),
      ...(background ? { status: background.status, phase: background.phase, error: background.error } : {}),
      ...(background?.status === 'running' ? { progress: background.progress || undefined, currentActivity: background.currentActivity ?? activity } : {}),
      ...(background && ['completed', 'failed', 'cancelled'].includes(background.status) ? { finishedAt: background.updatedAt?.toISOString() } : {}),
    });
  }
  return result;
}
