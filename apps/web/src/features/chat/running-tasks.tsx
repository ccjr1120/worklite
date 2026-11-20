import { useCallback, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { api } from '@/api/client';
import { isLiveStatus, StatusBadge, toStatusKey } from '@/components/status-badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { focusRingInset, surfaceInteraction } from '@/components/ui/interaction';
import { TruncatedText } from '@/components/ui/truncated-text';
import { cn } from '@/lib/utils';
import { agentTaskStatus, useExecutionRowState, type ExecutionCandidate } from './execution-state';
import { TaskCard } from './task-messages';
import { CoderRunDetail } from '@/features/coders/coder-run-detail';
import { ProjectTaskTranscript } from './project-task-transcript';
import { AgentRunError, AgentRunTranscript } from './agent-run-transcript';

export function RunningTasks({ candidates }: { candidates: ExecutionCandidate[] }) {
  const { t } = useTranslation('assistant');
  const [visible, setVisible] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = candidates.find((candidate) => candidate.id === selectedId);
  const hasVisibleTasks = candidates.some((candidate) => visible.has(candidate.id));
  const report = useCallback((id: string, active: boolean) => {
    setVisible((current) => {
      if (active === current.has(id)) return current;
      const next = new Set(current);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  return <>
    <section aria-label={t('runningTasks.title')} hidden={!hasVisibleTasks} className={cn('flex min-h-0 max-h-1/2 shrink-0 flex-col border-t border-border', !hasVisibleTasks && 'hidden')}>
      <h2 className="shrink-0 px-3 py-3 text-sm font-semibold md:px-5">{t('runningTasks.title')}</h2>
      <ul className="min-h-0 overflow-y-auto pb-2">
        {candidates.map((candidate) => <RunningTaskRow key={candidate.id} candidate={candidate} selected={candidate.id === selectedId} onVisibility={report} onSelect={setSelectedId} />)}
      </ul>
    </section>
    <Dialog open={Boolean(selected)} onOpenChange={(open) => { if (!open) setSelectedId(null); }}>
      <DialogContent className="max-w-3xl" aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{t('runningTasks.details')}</DialogTitle></DialogHeader>
        {selected ? <TaskDetail key={selected.id} candidate={selected} /> : null}
      </DialogContent>
    </Dialog>
  </>;
}

function RunningTaskRow({ candidate, selected, onVisibility, onSelect }: {
  candidate: ExecutionCandidate;
  selected: boolean;
  onVisibility: (id: string, visible: boolean) => void;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation('assistant');
  const state = useExecutionRowState(candidate);
  const visible = state.live || (candidate.kind === 'agent' && (state.status === 'failed' || state.status === 'cancelled'));
  useEffect(() => { onVisibility(candidate.id, visible); }, [candidate.id, visible, onVisibility]);
  useEffect(() => () => onVisibility(candidate.id, false), [candidate.id, onVisibility]);
  if (!visible) return null;
  const status = state.status ?? 'running';
  const label = t(`status.${status}`, { defaultValue: status });
  return <li>
    <button type="button" onClick={() => onSelect(candidate.id)} aria-label={t('runningTasks.open', { title: state.title, status: label })} aria-haspopup="dialog" aria-current={selected ? 'true' : undefined}
      className={cn('flex w-full min-w-0 flex-col gap-1 px-3 py-2 text-left text-[13px] md:px-5', selected ? 'bg-brand-subtle' : surfaceInteraction, focusRingInset)}>
      <span className="flex w-full min-w-0 items-center gap-2">
        <StatusBadge status={toStatusKey(status)} label={label} className="shrink-0" />
        <TruncatedText text={state.title} className="min-w-0 flex-1 font-medium" />
      </span>
      <TruncatedText text={state.summary} className="w-full min-w-0 text-xs text-muted-foreground" />
    </button>
  </li>;
}

function TaskDetail({ candidate }: { candidate: ExecutionCandidate }) {
  if (candidate.kind === 'agent') return <AgentTaskDetail candidate={candidate} />;
  if (candidate.kind === 'project') return <ProjectTaskTranscript task={candidate.task} />;
  if (candidate.kind === 'submission') {
    const reference = candidate.submission.reference;
    return reference?.kind === 'coder' ? <CoderRunDetail runId={reference.runId} /> : <TaskCard submission={candidate.submission} />;
  }
  return null;
}

function AgentTaskDetail({ candidate }: { candidate: Extract<ExecutionCandidate, { kind: 'agent' }> }) {
  const { t } = useTranslation('assistant');
  const invocation = candidate.invocation;
  const query = useQuery({
    queryKey: ['agent-run', invocation.agentId, invocation.runId],
    queryFn: () => api.agentRun(invocation.agentId, invocation.runId),
    refetchInterval: (query) => !query.state.data || isLiveStatus(query.state.data.run.status) ? 5000 : false,
  });
  const run = query.data?.run;
  const status = agentTaskStatus(invocation, run?.status) ?? 'queued';
  return <div className="min-w-0 space-y-3">
    <div className="flex flex-wrap items-center gap-3">
      <Link to="/agents/$agentId" params={{ agentId: invocation.agentId }} search={{ runId: invocation.runId }} className="text-sm font-medium text-brand-text hover:underline">@{invocation.agentName}</Link>
      <StatusBadge status={toStatusKey(status)} label={t(`status.${status}`, { defaultValue: status })} />
    </div>
    <p className="whitespace-pre-wrap break-words text-sm font-medium">{invocation.task}</p>
    {query.isPending ? <p role="status" className="text-[13px] text-muted-foreground">{t('records.taskLoading')}</p> : null}
    {query.isError ? <p role="alert" className="text-[13px] text-danger">{t('records.taskLoadFailed')}</p> : null}
    {run ? <AgentRunTranscript run={run} error={invocation.error} /> : <AgentRunError error={invocation.error} />}
  </div>;
}
