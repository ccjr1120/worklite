import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/api/client';
import type { AgentToolCallView, ChatProjectTaskView, ChatSubmissionView } from '@worklite/contracts';
import { useAgentTeamRunQuery, useRunQuery, useWorkliteUpgradeQuery } from '@/api/queries';
import { isLiveStatus } from '@/components/status-badge';

export type ExecutionCandidate =
  | { id: string; kind: 'agent'; invocation: NonNullable<AgentToolCallView['agentInvocation']> }
  | { id: string; kind: 'project'; task: ChatProjectTaskView }
  | { id: string; kind: 'submission'; submission: ChatSubmissionView };

function firstLine(value: string): string {
  return value.trim().split(/\r?\n/, 1)[0] ?? '';
}

export function agentTaskStatus(invocation: Extract<ExecutionCandidate, { kind: 'agent' }>['invocation'], runStatus?: string) {
  const status = invocation.status;
  // A fresh task snapshot may settle while the run detail query still holds a live result.
  return status === 'failed' || status === 'cancelled' ? status : runStatus ?? status ?? null;
}

// Read the saved instance for live activity and historical launch receipts.
type RowState = { live: boolean; status: string | null; title: string; summary: string };

export function useExecutionRowState(candidate: ExecutionCandidate): RowState {
  const { t } = useTranslation('assistant');
  const agent = useQuery({
    queryKey: ['agent-run', candidate.kind === 'agent' ? candidate.invocation.agentId : '', candidate.kind === 'agent' ? candidate.invocation.runId : ''],
    queryFn: () => {
      if (candidate.kind !== 'agent') throw new Error('An Agent instance is required.');
      return api.agentRun(candidate.invocation.agentId, candidate.invocation.runId);
    },
    enabled: candidate.kind === 'agent',
    refetchInterval: (query) => candidate.kind === 'agent' && (!query.state.data || isLiveStatus(query.state.data.run.status)) ? 5000 : false,
  });
  const reference = candidate.kind === 'submission' ? candidate.submission.reference : null;
  const workflow = useRunQuery('personal', reference?.kind === 'workflow' ? reference.runId : '', reference?.kind === 'workflow');
  const teamRun = useAgentTeamRunQuery('personal', reference?.kind === 'coder' ? reference.runId : '');
  const upgrade = useWorkliteUpgradeQuery(reference?.kind === 'upgrade' ? reference.jobId : '');

  if (candidate.kind === 'agent') {
    const run = agent.data?.run;
    const status = agentTaskStatus(candidate.invocation, run?.status);
    const activity = run?.currentActivity ?? candidate.invocation.currentActivity;
    const latest = [...(run?.activities ?? [])].reverse().find((entry) => entry.kind === 'message');
    const error = status === 'failed' || status === 'cancelled' ? firstLine(run?.error ?? candidate.invocation.error ?? '') : '';
    const summary = error || (status && status !== 'running' ? t(`status.${status}`, { defaultValue: status }) : activity?.phase === 'tool' ? t('runningTasks.currentTool', { tool: activity.toolName ?? t('tool.label') }) : latest?.kind === 'message' ? firstLine(latest.text) : t('agentTask.phase.model'));
    return { summary, live: status !== null && isLiveStatus(status), status, title: `@${candidate.invocation.agentName} ${firstLine(candidate.invocation.task)}`.trim() };
  }
  if (candidate.kind === 'project') {
    return { summary: firstLine(candidate.task.progressText ?? '') || (candidate.task.stage ? t(`codex.stage.${candidate.task.stage}`) : t('agentTask.phase.model')), live: isLiveStatus(candidate.task.status), status: candidate.task.status, title: firstLine(candidate.task.goal) };
  }
  const submission = candidate.submission;
  const title = firstLine(submission.message);
  const summary = t('status.queued');
  if (submission.error) return { summary, live: false, status: 'failed', title };
  if (reference?.kind === 'workflow') {
    const run = workflow.data;
    return { live: run ? isLiveStatus(run.status) : !submission.settled, status: run?.status ?? 'queued', summary: run ? t(`status.${run.status}`, { defaultValue: run.status }) : summary, title: run?.workflowName ?? title };
  }
  if (reference?.kind === 'coder') {
    const run = teamRun.data;
    if (run) return { summary: firstLine(run.current?.progressText ?? '') || t(`status.${run.status}`, { defaultValue: run.status }), live: isLiveStatus(run.status), status: run.status, title };
    return { summary, live: !submission.settled, status: 'queued', title };
  }
  if (reference?.kind === 'upgrade') {
    const job = upgrade.data;
    const active = job ? !['proposed', 'succeeded', 'rolled_back', 'failed'].includes(job.phase) : !submission.settled;
    return { summary: job ? t(`upgrade.phase.${job.phase}`, { defaultValue: job.phase }) : summary, live: active, status: 'running', title: t('upgrade.title') };
  }
  return { summary, live: false, status: null, title };
}
