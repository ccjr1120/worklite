import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { GROUP_AGENTS, type AgentRun, type AgentRunStatus, type AgentRunStep, type GroupAgentId } from '@worklite/contracts';
import { StreamingMarkdown } from '@/components/ai/streaming-markdown';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { formatDuration } from '@/lib/format';
import { cn } from '@/lib/utils';

export type RunFocus = { runId: string; nonce: number };

const statusText: Record<AgentRunStatus, string> = { running: '运行中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' };
const statusVariant = { running: 'info', completed: 'success', failed: 'danger', cancelled: 'neutral', interrupted: 'warning' } as const;

function RunDuration({ run }: { run: AgentRun }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (run.status !== 'running') return;
    let timer: number | undefined;
    const tick = () => setNow(Date.now());
    function syncVisibility() {
      window.clearInterval(timer);
      if (document.hidden) return;
      tick();
      timer = window.setInterval(tick, 1000);
    }
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      window.clearInterval(timer);
    };
  }, [run.status]);
  const end = run.finishedAt ? Date.parse(run.finishedAt) : now;
  return formatDuration(Math.max(0, end - Date.parse(run.startedAt)));
}

export function RunPanel({ titles, runs, steps, generation, focus, loadSteps, onStop }: {
  titles: ReadonlyMap<string, string>;
  runs: AgentRun[];
  steps: Record<string, AgentRunStep[]>;
  generation: number;
  focus: RunFocus | null;
  loadSteps: (runId: string) => void;
  onStop: (agent: GroupAgentId, runId: string) => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const runningIds = useRef(new Set<string>());
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    const running = runs.filter((run) => run.status === 'running');
    const started = running.find((run) => !runningIds.current.has(run.id));
    runningIds.current = new Set(running.map((run) => run.id));
    if (started) setExpandedId((current) => current ?? started.id);
  }, [runs]);

  useEffect(() => {
    if (!focus) return;
    setExpandedId(focus.runId);
    setSelected(focus.runId);
    const frame = requestAnimationFrame(() => {
      document.getElementById(`run-${focus.runId}`)?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus]);

  return <div aria-label="运行面板" role="region" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
    {runs.length ? runs.map((run) => <RunItem key={run.id} run={run} title={titles.get(run.triggerMessageId)} steps={steps[run.id] ?? []} generation={generation}
      expanded={expandedId === run.id} selected={selected === run.id}
      onToggle={(value) => setExpandedId(value ? run.id : null)}
      loadSteps={loadSteps} onStop={onStop} />)
      : <p role="status" className="text-sm text-muted-foreground">暂无运行</p>}
  </div>;
}

function RunItem({ title, run, steps, generation, expanded, selected, onToggle, loadSteps, onStop }: {
  title?: string; run: AgentRun; steps: AgentRunStep[]; generation: number; expanded: boolean; selected: boolean;
  onToggle: (expanded: boolean) => void; loadSteps: (runId: string) => void; onStop: (agent: GroupAgentId, runId: string) => void;
}) {
  useEffect(() => { if (expanded) loadSteps(run.id); }, [expanded, generation, run.id, loadSteps]);
  const name = GROUP_AGENTS[run.agent];
  return <article id={`run-${run.id}`} aria-label={`${name} 运行`} data-selected={selected || undefined}
    className={cn('flex flex-col rounded-md border border-border', expanded ? 'min-h-24' : 'shrink-0', selected && 'border-brand')}>
    <div className="flex shrink-0 items-center gap-2 px-2 py-1.5">
      <button type="button" aria-expanded={expanded} onClick={() => onToggle(!expanded)}
        className="flex min-w-0 flex-1 items-center gap-2 rounded text-left text-sm focus-visible:outline-2 focus-visible:outline-ring">
        <ChevronRight aria-hidden className={cn('size-4 shrink-0 transition-transform', expanded && 'rotate-90')} />
        <span className="truncate font-medium">{name}{title && ` · ${title}`}</span>
        <Badge variant={statusVariant[run.status]}><span>{statusText[run.status]}</span></Badge>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground"><RunDuration run={run} /></span>
      </button>
      {run.status === 'running' ? <Button type="button" size="sm" variant="secondary" aria-label={`停止 ${name}`} onClick={() => onStop(run.agent, run.id)}>停止</Button> : null}
    </div>
    {expanded ? <div className="flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-contain border-t border-border px-3 py-2">
      <StepList steps={steps} parent={null} />
    </div> : null}
  </article>;
}

function StepList({ steps, parent }: { steps: AgentRunStep[]; parent: string | null }) {
  const level = steps.filter((step) => step.parentStepId === parent);
  const ordered = [...level.filter((step) => step.kind === 'sub_agent'), ...level.filter((step) => step.kind !== 'sub_agent')];
  return <>{ordered.map((step) => <Step key={step.id} step={step}>
    {step.kind === 'sub_agent' ? <div className="ml-2 flex flex-col gap-2 border-l border-border pl-3"><StepList steps={steps} parent={step.id} /></div> : null}
  </Step>)}</>;
}

function Step({ step, children }: { step: AgentRunStep; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (step.kind === 'message') return <div className="text-sm">{step.output ? <StreamingMarkdown content={step.output} /> : null}</div>;
  const delegated = step.kind === 'sub_agent';
  const detail = delegated || step.input || step.output;
  return <div className="flex flex-col gap-2">
    <div className="text-sm">
      <button type="button" aria-expanded={detail ? open : undefined} disabled={!detail} onClick={() => setOpen(!open)}
        className="flex w-full min-w-0 items-center gap-2 rounded text-left focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default">
        {delegated ? <ChevronRight aria-hidden className={cn('size-3 shrink-0', open && 'rotate-90')} /> : null}
        <span className="truncate font-mono text-xs">{step.name}</span>
        <Badge variant={statusVariant[step.status]}><span>{statusText[step.status]}</span></Badge>
        {delegated ? <span className="ml-auto shrink-0 text-xs text-muted-foreground">{step.totalTokens?.toLocaleString() ?? '—'} token</span> : null}
      </button>
      {open && (step.input || step.output) ? <dl className="mt-1 space-y-1 text-xs text-muted-foreground">
        {step.input ? <div><dt className="font-medium">输入</dt><dd className="break-words whitespace-pre-wrap">{step.input}</dd></div> : null}
        {step.output ? <div><dt className="font-medium">输出</dt><dd className="break-words whitespace-pre-wrap">{step.output}</dd></div> : null}
      </dl> : null}
    </div>
    {open ? children : null}
  </div>;
}
