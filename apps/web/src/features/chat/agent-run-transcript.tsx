import type { AgentRunView } from '@worklite/contracts';
import { useTranslation } from 'react-i18next';
import { Message, MessageContent, MessageResponse } from '@/components/ai-elements/message';
import { StatusBadge, toStatusKey } from '@/components/status-badge';

export function AgentRunTranscript({ run }: { run: AgentRunView }) {
  const { t } = useTranslation('assistant');
  const activities = run.activities ?? [];
  const output = run.output.trim();
  const messages = activities.flatMap((activity) => activity.kind === 'message' && activity.text.trim() ? [activity.text.trim()] : []);
  const outputRecorded = output && (messages.includes(output) || messages.join('\n\n') === output);
  return <div className="min-w-0 space-y-4" role="log" aria-label={t('runningTasks.activity')}>
    {activities.map((activity) => <Message from="assistant" key={activity.id}>
      <MessageContent className="min-w-0 w-full">
        {activity.kind === 'tool' ? <article className="min-w-0 rounded-lg border border-border px-3 py-2.5">
          <div className="flex min-w-0 items-start gap-3">
            <p className="min-w-0 flex-1 break-words text-[13px] font-medium">{activity.toolName}</p>
            <StatusBadge status={toStatusKey(activity.status === 'interrupted' ? 'cancelled' : activity.status)} />
          </div>
          {activity.summary ? <p className="mt-2 whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">{activity.summary}</p> : null}
          {activity.input ? <details className="mt-2 text-xs"><summary>{t('tool.arguments')}</summary><pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words font-mono">{activity.input}</pre></details> : null}
          {activity.output ? <details open className="mt-2 text-xs"><summary>{t('runningTasks.toolOutput')}</summary><pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words font-mono">{activity.output}</pre></details> : null}
        </article> : activity.kind === 'reasoning' ? <details open className="rounded-md border border-border bg-surface-subtle px-3 py-2 text-[13px] text-muted-foreground">
          <summary>{t('runningTasks.reasoning')}</summary><MessageResponse content={activity.text} enabled className="mt-2" />
        </details> : <MessageResponse content={activity.text} enabled />}
      </MessageContent>
    </Message>)}
    {output && !outputRecorded ? <Message from="assistant"><MessageContent className="min-w-0 w-full"><MessageResponse content={run.output} enabled /></MessageContent></Message> : null}
    {!activities.length && !output ? <p className="text-[13px] text-muted-foreground">{t('runningTasks.noActivity')}</p> : null}
    {run.error ? <p role="alert" className="whitespace-pre-wrap break-words text-[13px] text-danger">{run.error}</p> : null}
  </div>;
}
