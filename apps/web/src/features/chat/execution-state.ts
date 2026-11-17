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

// Agent launch receipts do not carry execution status; read the same saved instance as its detail page.
type RowState = { live: boolean; status: string | null; title: string };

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
    const status = agent.data?.run.status ?? candidate.invocation.status ?? null;
    return { live: status !== null && isLiveStatus(status), status, title: `@${candidate.invocation.agentName} ${firstLine(candidate.invocation.task)}`.trim() };
  }
  if (candidate.kind === 'project') {
    return { live: isLiveStatus(candidate.task.status), status: candidate.task.status, title: firstLine(candidate.task.goal) };
  }
  const submission = candidate.submission;
  const title = firstLine(submission.message);
  if (submission.error) return { live: false, status: 'failed', title };
  if (reference?.kind === 'workflow') {
    const run = workflow.data;
    return { live: run ? isLiveStatus(run.status) : !submission.settled, status: run?.status ?? 'queued', title: run?.workflowName ?? title };
  }
  if (reference?.kind === 'coder') {
    const run = teamRun.data;
    if (run) return { live: isLiveStatus(run.status), status: run.status, title };
    return { live: !submission.settled, status: 'queued', title };
  }
  if (reference?.kind === 'upgrade') {
    const job = upgrade.data;
    const active = job ? !['proposed', 'succeeded', 'rolled_back', 'failed'].includes(job.phase) : !submission.settled;
    return { live: active, status: 'running', title: t('upgrade.title') };
  }
  return { live: false, status: null, title };
}
