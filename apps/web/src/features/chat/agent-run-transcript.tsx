import type { ReactNode } from 'react';
import type { AgentRunActivityView, AgentRunView } from '@worklite/contracts';
import { useTranslation } from 'react-i18next';
import { MessageResponse } from '@/components/ai-elements/message';
import { StatusBadge, toStatusKey } from '@/components/status-badge';

type ToolActivity = Extract<AgentRunActivityView, { kind: 'tool' }>;
type TranscriptActivity = Exclude<AgentRunActivityView, ToolActivity> | (ToolActivity & { count?: number });

function groupToolCalls(activities: AgentRunActivityView[]): TranscriptActivity[] {
  const entries: TranscriptActivity[] = [];
  for (const activity of activities) {
    const previous = entries.at(-1);
    if (activity.kind !== 'tool' || previous?.kind !== 'tool') {
      entries.push(activity.kind === 'tool' ? { ...activity, count: 1 } : activity);
      continue;
    }
    const current = activity.status === 'running' || previous.status !== 'running' ? activity : previous;
    entries[entries.length - 1] = { ...current, id: previous.id, count: (previous.count ?? 1) + 1 };
  }
  return entries;
}

const SUMMARY_KEYS = [
  'cmd', 'command', 'CommandLine', 'file_path', 'path', 'Path', 'notebook_path',
  'pattern', 'Pattern', 'query', 'Query', 'url', 'Url', 'SearchPath', 'Directory',
  'description', 'toolSummary',
] as const;

function compactLine(value: string, limit = 200): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1).trimEnd()}…` : clean;
}

function reasoningStepSummary(value: string): string {
  const first = value.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  const stripped = first.replace(/^(?:#+\s+|[-*•]\s+)/, '').replace(/\*\*(.*?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
  return compactLine(stripped, 160);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toolStepSummary(activity: Extract<AgentRunActivityView, { kind: 'tool' }>): string {
  const toolName = activity.toolName.trim();
  if (activity.summary?.trim()) {
    const raw = activity.summary.trim();
    const stripped = toolName && raw.startsWith(`${toolName} `) ? raw.slice(toolName.length + 1) : raw;
    return compactLine(stripped);
  }
  const rawInput = activity.input?.trim();
  if (!rawInput) return '';
  try {
    const parsed: unknown = JSON.parse(rawInput);
    if (typeof parsed === 'string') return compactLine(parsed);
    if (Array.isArray(parsed)) {
      return compactLine(parsed.map((item) => isRecord(item) && typeof item.path === 'string' ? item.path : '').filter(Boolean).join(', '));
    }
    if (isRecord(parsed)) {
      const nested = isRecord(parsed.input) ? { ...parsed.input, ...parsed } : parsed;
      for (const key of SUMMARY_KEYS) {
        const candidate = nested[key];
        if (typeof candidate === 'string' && candidate.trim() && candidate.trim() !== toolName) {
          return compactLine(candidate);
        }
      }
      if (Array.isArray(nested.changes)) {
        return compactLine(nested.changes.map((item) => isRecord(item) && typeof item.path === 'string' ? item.path : '').filter(Boolean).join(', '));
      }
      if (Array.isArray(nested.files)) {
        return compactLine(nested.files.map((item) => typeof item === 'string' ? item : isRecord(item) && typeof item.path === 'string' ? item.path : '').filter(Boolean).join(', '));
      }
      return '';
    }
    return '';
  } catch {
    return compactLine(rawInput);
  }
}

export function AgentRunError({ error }: { error?: string | null }) {
  return error ? <p role="alert" className="whitespace-pre-wrap [overflow-wrap:anywhere] text-[13px] text-danger">{error}</p> : null;
}

export function AgentRunTranscript({
  activities = [],
  output: rawOutput = '',
  error = null,
  footer,
  run,
}: {
  run?: AgentRunView;
  activities?: AgentRunActivityView[];
  output?: string;
  error?: string | null;
  footer?: ReactNode;
}) {
  const { t } = useTranslation('assistant');
  const resolvedActivities = run ? run.activities ?? [] : activities;
  const output = (run ? run.output : rawOutput).trim();
  const resolvedError = run?.error ?? error;
  const messages = resolvedActivities.flatMap((activity) => activity.kind === 'message' && activity.text.trim() ? [activity.text.trim()] : []);
  const outputRecorded = output && (messages.includes(output) || messages.join('\n\n') === output);
  const entries: TranscriptActivity[] = run ? groupToolCalls(resolvedActivities) : resolvedActivities;
  return <div className="min-w-0 space-y-2.5" role="log" aria-label={t('runningTasks.activity')}>
    {entries.map((activity) => {
      if (activity.kind === 'tool') {
        const summary = toolStepSummary(activity);
        if (activity.count !== undefined) {
          const status = activity.status === 'interrupted' ? 'cancelled' : activity.status;
          return <article key={activity.id} className="min-w-0 rounded-lg border border-border px-3 py-2">
            <p className="flex min-w-0 text-[13px] font-medium">
              <span className="truncate"><span aria-hidden="true">●</span>{' '}{activity.toolName}</span>
              <span className="shrink-0 whitespace-pre">{' · '}{t(`status.${status}`)}</span>
            </p>
            <div className="flex h-8 min-w-0 items-end gap-2 text-xs leading-4 text-muted-foreground">
              <p className="line-clamp-2 h-full min-w-0 flex-1 break-all font-mono">{summary}</p>
              <span className="shrink-0 whitespace-nowrap">{activity.count} {activity.count === 1 ? 'tool' : 'tools'}</span>
            </div>
          </article>;
        }
        return <article key={activity.id} className="min-w-0 rounded-lg border border-border px-3 py-2">
          <div className="flex min-w-0 items-center gap-3">
            <p className="min-w-0 flex-1 break-words text-[13px] font-medium">{activity.toolName}</p>
            <StatusBadge status={toStatusKey(activity.status === 'interrupted' ? 'cancelled' : activity.status)} />
          </div>
          {summary ? <p className="mt-1.5 break-words font-mono text-xs text-muted-foreground">{summary}</p> : null}
        </article>;
      }
      if (activity.kind === 'reasoning') {
        const summary = reasoningStepSummary(activity.text);
        return summary ? <p key={activity.id} className="break-words text-xs text-muted-foreground">
          <span className="font-medium">{t('runningTasks.reasoning')}</span>{' · '}{summary}
        </p> : null;
      }
      return <div key={activity.id} className="min-w-0 text-[13px]"><MessageResponse content={activity.text} enabled /></div>;
    })}
    {output && !outputRecorded ? <div className="min-w-0 text-[13px]"><MessageResponse content={run ? run.output : rawOutput} enabled /></div> : null}
    {footer}
    {!resolvedActivities.length && !output ? <p className="text-[13px] text-muted-foreground">{t('runningTasks.noActivity')}</p> : null}
    <AgentRunError error={resolvedError} />
  </div>;
}
