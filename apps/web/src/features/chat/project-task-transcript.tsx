import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { AgentRunActivityView, ChatProjectTaskView } from '@worklite/contracts';
import { api } from '@/api/client';
import { isLiveStatus } from '@/components/status-badge';
import { AgentRunTranscript } from './agent-run-transcript';

const CODEX_TOOL_TYPES = new Set([
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'webSearch', 'imageView', 'imageGeneration', 'collabAgentToolCall',
]);

function text(activity: Record<string, unknown>, key: string): string {
  return typeof activity[key] === 'string' ? activity[key] as string : '';
}

function serializedInput(value: unknown): string | undefined {
  if (value == null) return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function normalizeStatus(raw: string, completed: boolean): Extract<AgentRunActivityView, { kind: 'tool' }>['status'] {
  if (raw === 'running' || raw === 'completed' || raw === 'failed' || raw === 'interrupted') return raw;
  if (raw === 'cancelled') return 'interrupted';
  return completed ? 'completed' : 'running';
}

function projectTaskActivities(recorded: Array<Record<string, unknown>>): AgentRunActivityView[] {
  const entries: AgentRunActivityView[] = [];
  const tools = new Map<string, Extract<AgentRunActivityView, { kind: 'tool' }>>();
  for (const [index, activity] of recorded.entries()) {
    const id = text(activity, 'itemId') || String(index);
    const phase = text(activity, 'phase');
    const itemType = text(activity, 'itemType');
    const body = text(activity, 'text');
    if (itemType === 'reasoning' || phase === 'claude.reasoning' || phase === 'antigravity.reasoning') {
      if (body.trim()) entries.push({ id: `reasoning:${id}`, kind: 'reasoning', text: body });
      continue;
    }
    if (itemType === 'agentMessage' || phase === 'claude.agent_message' || phase === 'antigravity.agent_message') {
      if (body.trim()) entries.push({ id: `message:${id}`, kind: 'message', text: body });
      continue;
    }
    const toolName = text(activity, 'toolName') || itemType;
    if (['claude.tool_started', 'claude.tool_completed', 'antigravity.tool_started', 'antigravity.tool_completed', 'codex.item_started', 'codex.item_completed'].includes(phase) && toolName) {
      if (phase.startsWith('codex.') && itemType && !CODEX_TOOL_TYPES.has(itemType)) continue;
      const previous = tools.get(id);
      const input = serializedInput(activity.input) ?? previous?.input;
      const summary = text(activity, 'summary') || previous?.summary;
      const status = normalizeStatus(text(activity, 'status'), phase.endsWith('completed'));
      const next: Extract<AgentRunActivityView, { kind: 'tool' }> = {
        id: `tool:${id}`,
        kind: 'tool',
        toolName,
        status,
        ...(summary ? { summary } : {}),
        ...(input !== undefined ? { input } : {}),
      };
      if (previous) Object.assign(previous, next);
      else { entries.push(next); tools.set(id, next); }
      continue;
    }
    if (body.trim()) entries.push({ id: `message:${index}`, kind: 'message', text: body });
  }
  return entries;
}

export function ProjectTaskTranscript({ task }: { task: ChatProjectTaskView }) {
  const { t } = useTranslation('assistant');
  const query = useQuery({
    queryKey: ['running-project-task', task.id],
    queryFn: () => api.chatProjectTask(task.id, 'full'),
    refetchInterval: (query) => isLiveStatus(query.state.data?.status ?? task.status) ? 3000 : false,
  });
  const current = query.data ?? task;
  const activities = projectTaskActivities(current.activities ?? []);
  return <div className="min-w-0 space-y-4">
    <p className="whitespace-pre-wrap break-words text-sm font-medium">{current.goal}</p>
    {query.isPending ? <p role="status" className="text-[13px] text-muted-foreground">{t('records.taskLoading')}</p> : null}
    {query.isError ? <p role="alert" className="text-[13px] text-danger">{t('records.taskLoadFailed')}</p> : null}
    <AgentRunTranscript
      activities={activities}
      output={current.result ?? ''}
      error={current.error ?? null}
      footer={current.activitiesTruncated ? <p className="text-xs text-muted-foreground">{t('codex.activitiesTruncated', { count: current.activities.length })}</p> : null}
    />
  </div>;
}
