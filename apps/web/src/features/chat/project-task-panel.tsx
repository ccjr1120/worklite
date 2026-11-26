import { ChevronDown, ChevronRight, CircleX, FileCode2, LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChatProjectTaskView } from '@worklite/contracts';
import { MessageResponse } from '@/components/ai-elements/message';
import { isLiveStatus, StatusBadge, toStatusKey } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { focusRingInset, surfaceInteraction } from '@/components/ui/interaction';
import { Textarea } from '@/components/ui/textarea';
import { TruncatedText } from '@/components/ui/truncated-text';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useLocale } from '@/components/locale-provider';
import { formatDateTime } from '@/i18n/format';
import type { AppLocale } from '@/i18n/locale';
import { cn } from '@/lib/utils';
import { toSingleLine } from '@/lib/single-line';
import { api, ApiError } from '@/api/client';
import { useChatProjectOperationQuery } from '@/api/queries';

type CodexActivity = ChatProjectTaskView['activities'][number];

type CodexOperation = ChatProjectTaskView['operations'][number];

function codexActivityText(activity: CodexActivity, key: string): string | null {
  const value = activity[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

type CodexActivityGroup = 'messages' | 'tools' | 'lifecycle';

// Groups persisted executor activities for the expanded detail view: reply text,
// tool/command work, and lifecycle markers. Mirrors the server-side stage derivation.
function codexActivityGroup(activity: CodexActivity): CodexActivityGroup {
  const phase = codexActivityText(activity, 'phase') ?? '';
  if (phase.endsWith('agent_message') || (phase.endsWith('item_completed') && codexActivityText(activity, 'text'))) return 'messages';
  if (/tool_started|tool_completed|mcp\.call|project\.tool|item_started|item_completed/.test(phase)) return 'tools';
  return 'lifecycle';
}

function CodexOperationDisclosure({ taskId, operation }: { taskId: string; operation: CodexOperation }) {
  const { t } = useTranslation('assistant');
  const [open, setOpen] = useState(false);
  const query = useChatProjectOperationQuery(taskId, operation.key, open);
  const activate = () => {
    if (!open) { setOpen(true); return; }
    if (query.isError) { void query.refetch(); return; }
    setOpen(false);
  };
  return (
    <div className="mt-2">
      <Button type="button" variant="secondary" size="compact" aria-expanded={open} onClick={activate}>
        {open ? query.isError ? t('codex.operation.retryDetails') : t('codex.operation.hideDetails') : t('codex.operation.details')}
      </Button>
      {open ? (
        <div className="mt-2" aria-live="polite">
          {query.isPending ? <p className="text-xs text-muted-foreground">{t('codex.operation.loading')}</p> : null}
          {query.isError ? <p className="text-xs text-danger" role="alert">{t('codex.operation.detailError')}</p> : null}
          {query.data ? <pre className="max-h-72 overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-xs"><code className="whitespace-pre-wrap break-all">{JSON.stringify(query.data.result, null, 2) ?? 'null'}</code></pre> : null}
        </div>
      ) : null}
    </div>
  );
}

function CodexActivityGroupSection({ groupKey, items, describeActivity, locale }: { groupKey: CodexActivityGroup; items: CodexActivity[]; describeActivity: (activity: CodexActivity) => string; locale: AppLocale }) {
  const { t } = useTranslation('assistant');
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <Button type="button" variant="secondary" size="compact" className="w-full max-w-full justify-start text-left">
          <span className="min-w-0 truncate">{t(`codex.activityGroup.${groupKey}`, { count: items.length })}</span>
          <ChevronRight className={cn('ml-auto size-3 shrink-0 transition-transform duration-[120ms]', open && 'rotate-90')} aria-hidden="true" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ol className="mt-1 max-h-64 space-y-1 overflow-y-auto rounded-md border border-border bg-surface-subtle/50 p-2">
          {items.map((activity, index) => {
            const createdAt = codexActivityText(activity, 'createdAt');
            return (
              <li key={`${createdAt ?? codexActivityText(activity, 'phase') ?? 'activity'}-${index}`} className="flex gap-2 py-1">
                <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/50" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  {codexActivityText(activity, 'text') ? <MessageResponse content={codexActivityText(activity, 'text')!} enabled /> : <p className="break-words text-xs font-medium">{describeActivity(activity)}</p>}
                  {createdAt ? <p className="mt-0.5 text-[11px] text-muted-foreground">{formatDateTime(createdAt, locale)}</p> : null}
                </div>
              </li>
            );
          })}
        </ol>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function CodexToolCallPanel({ task: inputTask, initiallyExpanded = false }: { task: ChatProjectTaskView; initiallyExpanded?: boolean }) {
  const { t } = useTranslation('assistant');
  const { locale } = useLocale();
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [rawOpen, setRawOpen] = useState(false);
  const [cancellingTask, setCancellingTask] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [actionError, setActionError] = useState('');
  const [steerDraft, setSteerDraft] = useState('');
  const [steering, setSteering] = useState(false);
  const [steerNotice, setSteerNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [taskSnapshot, setTaskSnapshot] = useState<ChatProjectTaskView | null>(null);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const task = taskSnapshot?.id === inputTask.id && Date.parse(taskSnapshot.updatedAt) >= Date.parse(inputTask.updatedAt)
    ? taskSnapshot
    : inputTask;
  const statusKey = toStatusKey(task.status);
  const live = isLiveStatus(task.status);
  const pendingQuestion = task.status === 'waiting_for_input' ? task.pendingQuestion : null;
  useEffect(() => {
    if (!live) return;
    setClockNow(Date.now());
    const timer = window.setInterval(() => setClockNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [live, task.id]);
  useEffect(() => {
    if (!live && !cancellingTask) setCancelDialogOpen(false);
  }, [live, cancellingTask]);
  // Expanding the detail view lazy-loads the full persisted activity log (the embedded
  // task payload only carries the recent window used by the collapsed row).
  const [fullActivities, setFullActivities] = useState<CodexActivity[] | null>(null);
  const [activitiesTruncated, setActivitiesTruncated] = useState(false);
  useEffect(() => {
    if (!expanded || fullActivities) return;
    let cancelled = false;
    api.chatProjectTask(task.id, 'full').then((view) => {
      if (cancelled) return;
      setFullActivities(view.activities);
      setActivitiesTruncated(Boolean(view.activitiesTruncated));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [expanded, fullActivities, task.id]);
  const cancelTask = async () => {
    if (cancellingTask) return;
    setCancellingTask(true);
    setActionError('');
    try {
      const updated = await api.cancelChatProjectTask(task.id);
      setTaskSnapshot(updated);
      if (isLiveStatus(updated.status)) {
        setActionError(t('codex.cancelStillRunning'));
        return;
      }
      setCancelDialogOpen(false);
    } catch (error) {
      setActionError(error instanceof ApiError ? error.message : t('codex.cancelFailed'));
    } finally {
      setCancellingTask(false);
    }
  };
  // Only a running task has a live round to steer; a task waiting for a question is answered in
  // Chat instead, and a settled task is final.
  const steerable = task.status === 'running';
  const submitSteer = async () => {
    const text = steerDraft.trim();
    if (!text || steering) return;
    setSteering(true);
    setSteerNotice(null);
    try {
      const updated = await api.steerChatProjectTask(task.id, { text });
      setTaskSnapshot(updated);
      setSteerDraft('');
      const submitted = updated.steerQueue.at(-1);
      setSteerNotice({ tone: 'info', text: submitted?.status === 'delivered' ? t('codex.steerDelivered') : t('codex.steerQueued') });
    } catch (error) {
      setSteerNotice({ tone: 'error', text: error instanceof ApiError ? error.message : t('codex.steerFailed') });
    } finally {
      setSteering(false);
    }
  };
  const describeSteerStatus = (instruction: ChatProjectTaskView['steerQueue'][number]) => {
    if (instruction.status === 'queued') return t(live ? 'codex.steerStatus.queued' : 'codex.steerStatus.queuedSettled');
    const turn = instruction.consumedTurn;
    return turn ? t(`codex.steerStatus.${instruction.status}Turn`, { turn }) : t(`codex.steerStatus.${instruction.status}`);
  };
  const goalSummary = toSingleLine(task.goal);
  const executorName = task.executor ? t(`codex.executorName.${task.executor}`) : t('codex.launchNotCaptured');
  const latestActivity = task.activities.at(-1) ?? null;
  const createdAtMs = Date.parse(task.createdAt);
  const finishedAtMs = live ? clockNow : Date.parse(task.updatedAt);
  const elapsedMinutes = Number.isFinite(createdAtMs) && Number.isFinite(finishedAtMs)
    ? Math.max(0, Math.floor((finishedAtMs - createdAtMs) / 60_000))
    : 0;
  const elapsedDuration = elapsedMinutes < 1
    ? t('codex.elapsedLessThanMinute')
    : elapsedMinutes < 60
      ? t('codex.elapsedMinutes', { count: elapsedMinutes })
      : elapsedMinutes < 24 * 60
        ? t('codex.elapsedHours', { count: Math.floor(elapsedMinutes / 60), remainder: elapsedMinutes % 60 })
        : t('codex.elapsedDays', { count: Math.floor(elapsedMinutes / (24 * 60)), remainder: Math.floor((elapsedMinutes % (24 * 60)) / 60) });
  const visibleActivities = fullActivities ?? task.activities;
  const activityGroups: Record<CodexActivityGroup, CodexActivity[]> = { messages: [], tools: [], lifecycle: [] };
  for (const activity of visibleActivities) activityGroups[codexActivityGroup(activity)].push(activity);
  const visibleOperations = task.operations;
  const rawJson = rawOpen ? JSON.stringify(task, null, 2) : '';

  const describeItem = (itemType: string | null) => {
    if (!itemType) return t('codex.activity.unknownItem');
    if (itemType === 'reasoning') return t('codex.itemType.reasoning');
    if (itemType === 'command_execution') return t('codex.itemType.command_execution');
    if (itemType === 'file_change') return t('codex.itemType.file_change');
    if (itemType === 'agent_message') return t('codex.itemType.agent_message');
    if (itemType === 'mcp_tool_call') return t('codex.itemType.mcp_tool_call');
    if (itemType === 'todo_list') return t('codex.itemType.todo_list');
    return itemType;
  };

  const describeActivity = (activity: CodexActivity) => {
    const phase = codexActivityText(activity, 'phase') ?? '';
    const itemType = codexActivityText(activity, 'itemType');
    if (phase === 'claude.agent_message' || (phase === 'codex.item_completed' && codexActivityText(activity, 'text'))) return t('codex.activity.message');
    if (phase === 'codex.started') return t('codex.activity.started', { executor: t('codex.executorName.codex') });
    if (phase === 'codex.thread_started') return t('codex.activity.threadStarted', { executor: t('codex.executorName.codex') });
    if (phase === 'codex.turn_started') return t('codex.activity.turnStarted');
    if (phase === 'codex.completed') return t('codex.activity.completed', { executor: t('codex.executorName.codex') });
    if (phase === 'codex.item_started') return t('codex.activity.itemStarted', { type: codexActivityText(activity, 'summary') ?? describeItem(itemType) });
    if (phase === 'codex.item_completed') return t('codex.activity.itemCompleted', { type: describeItem(itemType) });
    if (phase === 'claude.started') return t('codex.activity.started', { executor: t('codex.executorName.claude') });
    if (phase === 'claude.session_started') return t('codex.activity.threadStarted', { executor: t('codex.executorName.claude') });
    if (phase === 'claude.completed') return t('codex.activity.completed', { executor: t('codex.executorName.claude') });
    if (phase === 'claude.tool_started') return t('codex.activity.itemStarted', { type: codexActivityText(activity, 'summary') ?? describeItem(itemType) });
    if (phase === 'claude.tool_completed') return t('codex.activity.itemCompleted', { type: describeItem(itemType) });
    if (phase === 'project.tool') return t('codex.activity.projectTool', { tool: codexActivityText(activity, 'toolName') ?? t('codex.activity.unknownTool') });
    if (phase === 'mcp.call') return t('codex.activity.mcpCall', { tool: codexActivityText(activity, 'toolName') ?? t('codex.activity.unknownTool') });
    if (phase === 'task.round_started') return t('codex.activity.roundStarted', { round: activity.round ?? '' });
    if (phase === 'steer.submitted') return t('codex.activity.steerSubmitted', { seq: activity.seq ?? '' });
    if (phase === 'steer.applied') return t('codex.activity.steerApplied', { seq: activity.seq ?? '', round: activity.round ?? '' });
    return t('codex.activity.unknown', { phase });
  };
  const progressLine = task.progressText.trim()
    ? toSingleLine(task.progressText)
    : latestActivity ? describeActivity(latestActivity) : t('codex.starting');
  const progressSummary = progressLine.length > 120 ? `${progressLine.slice(0, 119)}…` : progressLine;
  const activityPhaseSummary = Object.entries(task.activityPhases).map(([phase, count]) => `${describeActivity({ phase })} · ${count}`);
  const operationStatusSummary = Object.entries(task.operationStatuses).map(([status, count]) => `${t(`codex.operationStatus.${status}`, { defaultValue: status })} · ${count}`);

  return (
    <article
      tabIndex={-1}
      className={cn('wl-enter my-2 overflow-hidden rounded-lg border bg-surface shadow-xs transition-[border-color,box-shadow] duration-[200ms] outline-none', live ? 'border-brand/40 wl-live-glow' : task.status === 'failed' ? 'border-danger/30' : 'border-border')}
      aria-label={t('codex.panel')}
    >
      <button
        type="button"
        className={cn('flex min-h-11 w-full items-start gap-2.5 px-3 py-2 text-left hover:bg-surface-subtle/70', surfaceInteraction, focusRingInset)}
        aria-expanded={expanded}
        aria-controls={`project-task-details-${task.id}`}
        aria-label={expanded ? t('codex.collapse') : t('codex.expand')}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-sm bg-surface-subtle"><FileCode2 className="size-3.5 text-muted-foreground" aria-hidden="true" /></span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <TruncatedText text={goalSummary} title={task.goal} className="flex-1 text-[13px] font-semibold" />
          </span>
          <span className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="flex min-w-0 items-center gap-1.5">
              {live
                ? <Badge variant={task.stage === 'waiting' ? 'warning' : 'brand'}>{t(`codex.stage.${task.stage}`)}</Badge>
                : <StatusBadge status={statusKey} label={t(`status.${task.status}`)} />}
              {live ? <TruncatedText text={progressSummary} title={progressLine} /> : null}
            </span>
          </span>
        </span>
        <ChevronDown className={cn('mt-1 size-4 shrink-0 text-muted-foreground transition-transform duration-[200ms] ease-[var(--ease-out)]', !expanded && '-rotate-90')} aria-hidden="true" />
      </button>
      <div className="flex min-h-9 items-center justify-between gap-2 border-t border-border px-3 py-1.5">
        <p className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-muted-foreground">
          <TruncatedText text={executorName} />
          <span aria-hidden="true">·</span>
          <TruncatedText text={t('codex.elapsed', { duration: elapsedDuration })} className="shrink-0" />
        </p>
        <div className="flex shrink-0 items-center gap-2">
          {steerable && !expanded ? (
            <Button type="button" variant="secondary" size="compact" onClick={() => setExpanded(true)}>
              {t('codex.steerOpen')}
            </Button>
          ) : null}
          {live ? (
            <Button type="button" variant="secondary" size="compact" disabled={cancellingTask} onClick={() => { setActionError(''); setCancelDialogOpen(true); }}>
              {t('codex.cancelTask')}
            </Button>
          ) : null}
        </div>
      </div>
      <Dialog open={cancelDialogOpen} onOpenChange={(open) => { if (!cancellingTask) { setCancelDialogOpen(open); if (open) setActionError(''); } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('codex.cancelConfirmTitle')}</DialogTitle>
            <DialogDescription>{t('codex.cancelConfirmDescription')}</DialogDescription>
          </DialogHeader>
          {actionError ? <p className="text-sm text-danger" role="alert">{actionError}</p> : null}
          <DialogFooter>
            <Button type="button" variant="secondary" disabled={cancellingTask} onClick={() => setCancelDialogOpen(false)}>{t('codex.cancelKeepRunning')}</Button>
            <Button type="button" variant="secondary" disabled={cancellingTask} aria-busy={cancellingTask} onClick={() => void cancelTask()}>
              {cancellingTask ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" /> : null}
              {cancellingTask ? t('codex.cancellingTask') : t('codex.cancelConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {expanded ? (
        <div id={`project-task-details-${task.id}`} className="wl-fade space-y-4 border-t border-border px-3 pb-3 pt-2.5">
          {pendingQuestion ? (
            <section className="rounded-md border border-warning/30 bg-warning-subtle px-3 py-2.5">
              <h3 className="text-xs font-medium">{t('codex.pendingQuestion')}</h3>
              <MessageResponse content={pendingQuestion.question} enabled className="mt-1 text-[13px]" />
            </section>
          ) : null}
          {steerable ? (
            <section className="space-y-2">
              <h3 className="text-xs font-medium">{t('codex.steerTitle')}</h3>
              <p className="text-[11px] text-muted-foreground">{t('codex.steerHint')}</p>
              <Textarea
                value={steerDraft}
                onChange={(event) => { setSteerDraft(event.target.value); setSteerNotice(null); }}
                placeholder={t('codex.steerPlaceholder')}
                aria-label={t('codex.steerPlaceholder')}
                rows={2}
                maxLength={4000}
                disabled={steering}
              />
              <div className="flex items-center justify-between gap-2">
                {steerNotice ? <p className={cn('text-xs', steerNotice.tone === 'error' ? 'text-danger' : 'text-muted-foreground')} role={steerNotice.tone === 'error' ? 'alert' : 'status'}>{steerNotice.text}</p> : <span />}
                <Button type="button" variant="secondary" size="compact" disabled={steering || !steerDraft.trim()} aria-busy={steering} onClick={() => void submitSteer()}>
                  {steering ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" /> : null}
                  {t('codex.steerSubmit')}
                </Button>
              </div>
            </section>
          ) : null}
          {task.progressText && !task.result ? <section><h3 className="text-xs font-medium">{t('codex.progress')}</h3><div className="mt-1 max-h-64 overflow-y-auto text-[13px]"><MessageResponse content={task.progressText} enabled /></div></section> : null}
          <dl className="grid gap-3 text-xs sm:grid-cols-2">
            <div className="sm:col-span-2">
              <dt className="font-medium text-muted-foreground">{t('codex.goal')}</dt>
              <dd className="mt-1"><MessageResponse content={task.goal} enabled className="text-xs leading-5" /></dd>
            </div>
            <div className="min-w-0">
              <dt className="font-medium text-muted-foreground">{t('codex.projectDirectory')}</dt>
              <dd className="mt-1 break-all font-mono">{task.projectDirectory}</dd>
            </div>
            {task.worktreePath ? (
              <div className="min-w-0 sm:col-span-2">
                <dt className="font-medium text-muted-foreground">{t('codex.worktree')}</dt>
                <dd className="mt-1 break-all font-mono">
                  {task.worktreePath}
                  {task.worktreeBranch ? `（${task.worktreeBranch}）` : ''}
                  {task.mergeStatus && task.mergeStatus !== 'not_attempted' ? ` · ${t(`codex.mergeStatus.${task.mergeStatus}`)}` : ''}
                  {task.mergeError ? ` · ${task.mergeError}` : ''}
                </dd>
              </div>
            ) : null}
            <div className="min-w-0">
              <dt className="font-medium text-muted-foreground">{t('codex.model')}</dt>
              <dd className="mt-1 break-all font-mono">{task.model}</dd>
            </div>
            <div>
              <dt className="font-medium text-muted-foreground">{t('codex.status')}</dt>
              <dd className="mt-1"><StatusBadge status={statusKey} label={t(`status.${task.status}`)} /></dd>
            </div>
            <div>
              <dt className="font-medium text-muted-foreground">{t('codex.createdAt')}</dt>
              <dd className="mt-1">{formatDateTime(task.createdAt, locale)}</dd>
            </div>
            <div>
              <dt className="font-medium text-muted-foreground">{t('codex.updatedAt')}</dt>
              <dd className="mt-1">{formatDateTime(task.updatedAt, locale)}</dd>
            </div>
            <div className="min-w-0">
              <dt className="font-medium text-muted-foreground">{t('codex.taskId')}</dt>
              <dd className="mt-1 break-all font-mono">{task.id}</dd>
            </div>
            <div>
              <dt className="font-medium text-muted-foreground">{t('codex.configurationRevision')}</dt>
              <dd className="mt-1 font-mono">{task.configurationRevision}</dd>
            </div>
          </dl>

          <section>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-medium">{t('codex.activities', { count: task.activityCount })}</h3>
              {activitiesTruncated ? <p className="text-[11px] text-muted-foreground">{t('codex.activitiesTruncated', { count: visibleActivities.length })}</p> : !fullActivities && task.activityCount > task.activities.length ? <p className="text-[11px] text-muted-foreground">{t('codex.recentActivities', { count: task.activities.length })}</p> : null}
            </div>
            {activityPhaseSummary.length ? <p className="mt-1 text-[11px] text-muted-foreground">{activityPhaseSummary.join('　/　')}</p> : null}
            {visibleActivities.length > 0 ? (
              <div className="mt-2 space-y-2">
                {(['messages', 'tools', 'lifecycle'] as const).map((groupKey) => {
                  const items = activityGroups[groupKey];
                  return items.length > 0 ? (
                    <CodexActivityGroupSection key={groupKey} groupKey={groupKey} items={items} describeActivity={describeActivity} locale={locale} />
                  ) : null;
                })}
              </div>
            ) : <p className="mt-2 text-xs text-muted-foreground">{t('codex.noActivities')}</p>}
          </section>

          {task.steerQueue.length > 0 ? (
            <section>
              <h3 className="text-xs font-medium text-muted-foreground">{t('codex.steerHistory', { count: task.steerQueue.length })}</h3>
              <ol className="mt-2 space-y-2 rounded-md border border-border bg-surface-subtle/50 p-2">
                {task.steerQueue.map((instruction, index) => (
                  <li key={instruction.id} className="rounded-sm p-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="font-mono text-[11px] text-muted-foreground">#{instruction.seq ?? index + 1}</span>
                        <StatusBadge status={instruction.status === 'queued' ? (live ? 'queued' : 'paused') : 'completed'} label={describeSteerStatus(instruction)} />
                      </span>
                      <span className="text-[11px] text-muted-foreground">{formatDateTime(instruction.createdAt, locale)}</span>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words text-xs">{instruction.text}</p>
                    {instruction.consumedAt ? <p className="mt-1 text-[11px] text-muted-foreground">{t('codex.steerAppliedAt', { time: formatDateTime(instruction.consumedAt, locale) })}</p> : null}
                  </li>
                ))}
              </ol>
            </section>
          ) : null}

          <section>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-medium">{t('codex.operations', { count: task.operationCount })}</h3>
              {task.operationCount > task.operations.length ? <p className="text-[11px] text-muted-foreground">{t('codex.recentOperations', { count: task.operations.length })}</p> : null}
            </div>
            {operationStatusSummary.length ? <p className="mt-1 text-[11px] text-muted-foreground">{operationStatusSummary.join('　/　')}</p> : null}
            {visibleOperations.length > 0 ? (
              <ol className="mt-2 max-h-64 space-y-2 overflow-y-auto rounded-md border border-border bg-surface-subtle/50 p-2">
                {visibleOperations.map((operation) => {
                  const input = operation.inputSummary;
                  const operationStatusKey = operation.status === 'completed' ? 'completed' : operation.status === 'failed' ? 'failed' : operation.status === 'uncertain' ? 'paused' : 'queued';
                  return (
                    <li key={operation.key} className="rounded-sm p-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="min-w-0 flex-1 break-words text-xs font-medium">{t('codex.operation.tool', { tool: operation.toolName })}</span>
                        <StatusBadge status={operationStatusKey} label={t(`codex.operationStatus.${operation.status}`)} />
                      </div>
                      {input ? <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{input}</p> : null}
                      {operation.commandExecutionId ? <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{t('codex.operation.command', { id: operation.commandExecutionId })}</p> : null}
                      {operation.failureReason ? <p className="mt-1 max-h-20 overflow-y-auto whitespace-pre-wrap break-words text-xs text-danger">{operation.failureReason}</p> : null}
                      <CodexOperationDisclosure taskId={task.id} operation={operation} />
                    </li>
                  );
                })}
              </ol>
            ) : <p className="mt-2 text-xs text-muted-foreground">{t('codex.noOperations')}</p>}
          </section>

          {task.error ? (
            <div className="flex items-start gap-2 rounded-md border border-danger/30 bg-danger-subtle px-3 py-2.5 text-xs text-danger" role="alert">
              <CircleX className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="font-medium">{t('codex.error')}</p>
                <MessageResponse content={task.error} enabled className="mt-1 text-xs leading-5" />
              </div>
            </div>
          ) : null}

          <section>
            <h3 className="text-xs font-medium text-muted-foreground">{t('codex.result')}</h3>
            {task.result ? <MessageResponse content={task.result} enabled /> : <p className="mt-1 text-xs text-muted-foreground">{t('codex.noResult')}</p>}
          </section>

          <Collapsible open={rawOpen} onOpenChange={setRawOpen}>
            <CollapsibleTrigger asChild>
              <Button type="button" variant="secondary" size="compact">
                {rawOpen ? t('codex.hideRawJson') : t('codex.viewRawJson')}
                <ChevronRight className={cn('size-3 transition-transform duration-[120ms]', rawOpen && 'rotate-90')} aria-hidden="true" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <pre className="mt-2 max-h-72 overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-xs"><code className="whitespace-pre-wrap break-all">{rawJson}</code></pre>
            </CollapsibleContent>
          </Collapsible>
        </div>
      ) : null}
    </article>
  );
}
