import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import type { ChatCoder } from '@worklite/contracts';
import { api } from '@/api/client';
import { StreamingMarkdown } from '@/components/ai/streaming-markdown';
import { cn } from '@/lib/utils';
import { agentMetrics, agentStateText, agentStatusText, coderTranscript, completedAgents, isSettled, singleLine, taskElapsedText, taskTitle, toolCountText, toolTranscript, type TranscriptEntry } from './terminal-format';

const completedTaskLimit = 7;
const coderEmptyArt = ['    ╭───────╮', '  ✦ │ ◉   ◉ │', '    │  ╰─╯  │', '    ╰───┬───╯', '      ──┴──  ✧'].join('\n');

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/** The CLI's workspace task sidebar: running coders, the selected coder's activity and recent completions. */
export function TerminalSidebar({ coders, selectedId, onSelect, wide }: {
  coders: ChatCoder[];
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  wide: boolean;
}) {
  const running = coders.filter((coder) => !isSettled(coder.status));
  const completed = completedAgents(coders).slice(0, completedTaskLimit);
  const selected = running.find((coder) => coder.id === selectedId) ?? running[0];
  const showDetails = wide && running.length > 0;
  const metrics = agentMetrics(selected);
  const now = useNow(running.length > 0);

  return (
    <aside aria-label="Running Task" className="flex min-h-0 w-2/5 shrink-0 flex-col border-r border-[var(--term-input-border)] pr-0">
      {!showDetails && metrics.length ? <p className="shrink-0 whitespace-pre px-0 text-[var(--term-muted)]">{metrics.join('\n')}</p> : null}
      <div className="flex min-h-0 flex-1">
        <div className={cn('flex min-h-0 min-w-0 flex-col', showDetails ? 'w-[32ch] shrink-0 border-r border-[var(--term-border)]' : 'flex-1')}>
          <h2 className="shrink-0 font-bold text-[var(--term-accent)]">Running Task</h2>
          {running.length ? (
            <ul className="min-h-0 flex-1 overflow-y-auto">
              {running.map((coder) => {
                const tool = coder.currentActivity?.phase === 'tool' && singleLine(coder.currentActivity.toolName);
                const detail = singleLine(coder.progress) || (tool ? `Running ${tool}` : '');
                const elapsed = taskElapsedText(coder.createdAt, now);
                const color = coder.status !== 'running' ? 'var(--term-paused)'
                  : coder.stage === 'model' || coder.currentActivity?.phase === 'model' ? 'var(--term-model)' : 'var(--term-accent)';
                return (
                  <li key={coder.id}>
                    <button type="button" className="block w-full min-w-0 cursor-default text-left" onMouseDown={(event) => { if (event.button === 0) { event.preventDefault(); onSelect(coder.id); } }}>
                      <span className="flex min-w-0"><span className="shrink-0" style={{ color }}>●&nbsp;</span><span className={cn('truncate', coder.id === selected?.id && 'font-bold')}>{taskTitle(coder)}</span></span>
                      {detail ? <span className="block truncate pl-[2ch] text-[var(--term-muted)]">{detail}</span> : null}
                      {elapsed ? <span className="block truncate pl-[2ch] text-[var(--term-muted)]">Worked for {elapsed}</span> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
              <pre aria-hidden="true" className="select-none font-[inherit] text-[var(--term-accent)]">{coderEmptyArt}</pre>
            </div>
          )}
        </div>
        {showDetails && selected ? <CoderDetail key={`${selected.agentId ?? ''}:${selected.id}`} coder={selected} /> : null}
      </div>
      {completed.length ? (
        <section aria-label="Completed Tasks" className="flex max-h-[40%] shrink-0 flex-col">
          <h2 className="shrink-0 font-bold text-[var(--term-accent)]">Completed Tasks</h2>
          <ul className="min-h-0 overflow-y-auto text-[var(--term-muted)]">
            {completed.map((coder) => {
              const title = taskTitle(coder);
              const failed = coder.status === 'failed', cancelled = coder.status === 'cancelled';
              const reason = singleLine(coder.error) || agentStatusText(coder.status);
              return (
                <li key={coder.id} className="truncate">
                  <span className={failed ? 'text-[var(--term-error)]' : cancelled ? '' : 'text-[var(--term-success)]'}>{failed ? '✗ ' : cancelled ? '– ' : '✓ '}</span>
                  {failed || cancelled ? (title ? `${title} · ${reason}` : reason) : title}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </aside>
  );
}

function CoderDetail({ coder }: { coder: ChatCoder }) {
  const detail = useQuery({
    queryKey: ['chat-coder-detail', coder.agentId, coder.id],
    queryFn: () => api.agentRun(coder.agentId!, coder.id),
    enabled: Boolean(coder.agentId),
    refetchInterval: 2_000,
  });
  const entries = detail.data ? coderTranscript(detail.data) : [];
  const activity = detail.data?.run.currentActivity || coder.currentActivity;
  const header = detail.data
    ? [`${coder.name} · ${agentStateText({ status: coder.status })}`, ...agentMetrics(coder), coder.task && `› ${coder.task}`]
    : [coder.name, agentStatusText(coder.status), coder.stage && `Stage ${coder.stage}`, ...agentMetrics(coder),
      coder.currentActivity?.phase === 'tool' && coder.currentActivity.toolName && `Tool ${coder.currentActivity.toolName}`,
      coder.progress, coder.task, coder.conversationTitle || coder.conversationId];
  const state = detail.isError ? 'Failed to refresh activity, retrying…'
    : detail.data ? (coder.status === 'running' && activity?.phase === 'model' ? 'Thinking…' : entries.length ? '' : 'No activity yet') : 'Loading activity…';
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-[1lh] overflow-y-auto px-[1ch]">
      <p className="whitespace-pre-wrap break-words">{header.filter(Boolean).join('\n\n')}</p>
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
