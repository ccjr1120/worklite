import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import type { ChatCoder } from '@worklite/contracts';
import { api } from '@/api/client';
import { StreamingMarkdown } from '@/components/ai/streaming-markdown';
import { cn } from '@/lib/utils';
import { agentStatusText, coderTranscript, completedAgents, isSettled, singleLine, taskElapsedText, taskTitle, toolCountText, toolTranscript, type TranscriptEntry } from './terminal-format';

const completedTaskLimit = 7;

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export function TerminalSidebar({ coders, selectedId, onSelect, onOpenConversation }: {
  coders: ChatCoder[];
  selectedId?: string;
  onSelect: (id: string) => void;
  onOpenConversation: (id: string) => void;
}) {
  const running = coders.filter((coder) => !isSettled(coder.status));
  const waiting = running.filter((coder) => coder.status === 'waiting_for_input');
  const groups = [
    { title: '待我答复', items: waiting },
    { title: '进行中', items: running.filter((coder) => coder.status !== 'waiting_for_input') },
    { title: '最近结束', items: completedAgents(coders).slice(0, completedTaskLimit) },
  ];
  const now = useNow(running.length > 0);
  return (
    <div className="min-h-0 overflow-y-auto px-5 pb-6">
      {!coders.length ? <p className="py-6 text-sm text-muted-foreground">当前没有后台任务</p> : null}
      {groups.filter((group) => group.items.length).map(({ title, items }) => (
        <section key={title} aria-label={title} className="wl-task-group">
          <h3>{title}</h3>
          <ul>{items.map((coder) => {
            const expanded = selectedId === coder.id;
            const elapsed = !isSettled(coder.status) && taskElapsedText(coder.createdAt, now);
            const detail = singleLine(coder.error || (coder.status === 'running' ? coder.progress : '')) || agentStatusText(coder.status);
            return <li key={coder.id}>
              <button type="button" className="wl-task-select" aria-expanded={expanded} onClick={() => onSelect(expanded ? '' : coder.id)}>
                <span>{taskTitle(coder)}</span><span aria-hidden="true">{expanded ? '−' : '+'}</span>
              </button>
              <p className="text-sm text-muted-foreground">{detail}</p>
              {coder.conversationId ? <button type="button" className="wl-task-open" onClick={() => onOpenConversation(coder.conversationId!)}>
                {coder.status === 'waiting_for_input' ? '回到会话答复' : '打开所属会话'} ↗
              </button> : null}
              {expanded ? <div className="wl-task-inspect">
                {elapsed ? <p className="text-xs text-muted-foreground">已用时 {elapsed}</p> : null}
                <CoderDetail coder={coder} />
              </div> : null}
            </li>;
          })}</ul>
        </section>
      ))}
    </div>
  );
}

function CoderDetail({ coder }: { coder: ChatCoder }) {
  const detail = useQuery({
    queryKey: ['chat-coder-detail', coder.agentId, coder.id],
    queryFn: () => api.agentRun(coder.agentId!, coder.id),
    enabled: Boolean(coder.agentId),
    refetchInterval: isSettled(coder.status) ? false : 2_000,
  });
  const entries = detail.data ? coderTranscript(detail.data) : [];
  const activity = detail.data?.run.currentActivity || coder.currentActivity;
  const state = !coder.agentId ? '暂无执行明细' : detail.isError ? '执行明细加载失败'
    : detail.data ? (coder.status === 'running' && activity?.phase === 'model' ? '思考中…' : entries.length ? '' : '暂无执行明细') : '正在加载执行明细…';
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-[1lh] overflow-y-auto px-[1ch]">
      {entries.map((entry) => <CoderEntry key={entry.id} entry={entry} />)}
      {state ? <p className="text-[var(--term-muted)]">{state}</p> : null}
    </div>
  );
}

function CoderEntry({ entry }: { entry: TranscriptEntry }) {
  if (entry.kind === 'tool') return <ToolGroupRow entry={entry} />;
  if (entry.kind === 'message') {
    return (
      <div className="flex min-w-0">
        <span className="w-[2ch] shrink-0 text-[var(--term-accent)]">●</span>
        <StreamingMarkdown content={entry.text} className="wl-term-md min-w-0 flex-1 text-[inherit]" />
      </div>
    );
  }
  return (
    <div className="min-w-0">
      <p className={entry.kind === 'error' ? 'text-[var(--term-error)]' : 'text-[var(--term-muted)]'}>{entry.kind === 'error' ? '● Failed' : '· Reasoning'}</p>
      <p className={cn('whitespace-pre-wrap break-words pl-[2ch]', entry.kind === 'error' ? 'text-[var(--term-text)]' : 'text-[var(--term-muted)]')}>{entry.text}</p>
    </div>
  );
}

/** One grouped run of consecutive tool calls: `● tool · Status ... N tools`, then its summary. */
export function ToolGroupRow({ entry, children }: { entry: Extract<TranscriptEntry, { kind: 'tool' }>; children?: ReactNode }) {
  const tool = toolTranscript(entry);
  return (
    <div className="min-w-0">
      <p className="flex min-w-0 gap-[1ch]">
        <span className={cn('min-w-0 flex-1 truncate', entry.status === 'failed' ? 'text-[var(--term-error)]' : 'text-[var(--term-accent)]')}>● {singleLine(entry.toolName)} · {tool.status}</span>
        {entry.count ? <span className="shrink-0 text-[var(--term-muted)]">{toolCountText(entry.count)}</span> : null}
      </p>
      {tool.summary ? <p className="line-clamp-2 break-all pl-[2ch] text-[var(--term-muted)]">{tool.summary}</p> : null}
      {children}
    </div>
  );
}
