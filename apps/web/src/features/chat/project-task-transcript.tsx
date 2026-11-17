import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { ChatProjectTaskView } from '@worklite/contracts';
import { api } from '@/api/client';
import { Message, MessageContent, MessageResponse } from '@/components/ai-elements/message';
import { isLiveStatus, StatusBadge, toStatusKey } from '@/components/status-badge';

export function ProjectTaskTranscript({ task }: { task: ChatProjectTaskView }) {
  const { t } = useTranslation('assistant');
  const query = useQuery({
    queryKey: ['running-project-task', task.id],
    queryFn: () => api.chatProjectTask(task.id, 'full'),
    refetchInterval: (query) => isLiveStatus(query.state.data?.status ?? task.status) ? 3000 : false,
  });
  const current = query.data ?? task;
  const text = (activity: Record<string, unknown>, key: string) => typeof activity[key] === 'string' ? activity[key] as string : '';
  return <div className="min-w-0 space-y-4">
    <p className="whitespace-pre-wrap break-words text-sm font-medium">{current.goal}</p>
    {query.isPending ? <p role="status" className="text-[13px] text-muted-foreground">{t('records.taskLoading')}</p> : null}
    {query.isError ? <p role="alert" className="text-[13px] text-danger">{t('records.taskLoadFailed')}</p> : null}
    <div role="log" aria-label={t('runningTasks.activity')} className="min-w-0 space-y-4">
      {(current.activities ?? []).map((activity, index) => <Message from="assistant" key={`${text(activity, 'createdAt')}:${index}`}>
        <MessageContent className="min-w-0 w-full">
          {text(activity, 'itemType') === 'reasoning' ? <details open className="rounded-md border border-border bg-surface-subtle p-3 text-[13px] text-muted-foreground"><summary>{t('runningTasks.reasoning')}</summary><MessageResponse content={text(activity, 'text')} enabled /></details>
            : text(activity, 'text') ? <MessageResponse content={text(activity, 'text')} enabled />
              : <p className="break-words text-[13px] text-muted-foreground">{text(activity, 'summary') || text(activity, 'toolName') || text(activity, 'itemType') || text(activity, 'phase')}</p>}
          {text(activity, 'status') ? <StatusBadge status={toStatusKey(text(activity, 'status'))} className="mt-2" /> : null}
          {text(activity, 'input') ? <details className="mt-2 text-xs"><summary>{t('tool.arguments')}</summary><pre className="mt-2 whitespace-pre-wrap break-words font-mono">{text(activity, 'input')}</pre></details> : null}
          {text(activity, 'output') ? <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs">{text(activity, 'output')}</pre> : null}
        </MessageContent>
      </Message>)}
      {current.activitiesTruncated ? <p className="text-xs text-muted-foreground">{t('codex.activitiesTruncated', { count: current.activities.length })}</p> : null}
      {current.result && !current.activities?.some((activity) => text(activity, 'text').trim() === current.result.trim()) ? <Message from="assistant"><MessageContent className="min-w-0 w-full"><MessageResponse content={current.result} enabled /></MessageContent></Message> : null}
      {current.error ? <p role="alert" className="whitespace-pre-wrap break-words text-[13px] text-danger">{current.error}</p> : null}
    </div>
  </div>;
}
