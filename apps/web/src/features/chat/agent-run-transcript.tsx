import type { ReactNode } from 'react';
import type { AgentRunActivityView, AgentRunView } from '@worklite/contracts';
import { useTranslation } from 'react-i18next';
import { MessageResponse } from '@/components/ai-elements/message';
import { StatusBadge, toStatusKey } from '@/components/status-badge';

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
  const resolvedError = run ? run.error : error;
  const messages = resolvedActivities.flatMap((activity) => activity.kind === 'message' && activity.text.trim() ? [activity.text.trim()] : []);
  const outputRecorded = output && (messages.includes(output) || messages.join('\n\n') === output);
  return <div className="min-w-0 space-y-2.5" role="log" aria-label={t('runningTasks.activity')}>
    {resolvedActivities.map((activity) => {
      if (activity.kind === 'tool') {
        const summary = toolStepSummary(activity);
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
    {resolvedError ? <p role="alert" className="whitespace-pre-wrap break-words text-[13px] text-danger">{resolvedError}</p> : null}
  </div>;
}
