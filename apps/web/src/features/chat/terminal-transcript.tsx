import { memo, useEffect, useState } from 'react';
import type { AgentExecutionMessage, AgentToolCallView, ChatConversationView } from '@worklite/contracts';
import { StreamingMarkdown } from '@/components/ai/streaming-markdown';
import { cn } from '@/lib/utils';
import type { ChatStreamExecution } from './use-chat-stream';
import { agentStatusText, chatToolActivity, groupToolCalls, replyDurationText, taskTitle, type ToolEntry } from './terminal-format';
import { ToolGroupRow } from './terminal-sidebar';

/** A line the pane printed itself (command output, warnings), kept in transcript order by time. */
export type TerminalNotice = { id: string; text: string; at: number; tone?: 'error' };

type Row =
  | { kind: 'message'; at: number; message: AgentExecutionMessage }
  | { kind: 'tools'; at: number; calls: AgentToolCallView[] }
  | { kind: 'notice'; at: number; notice: TerminalNotice }
  | { kind: 'receipt'; at: number; receipt: ChatConversationView['pendingReceipts'][number] };

const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// Stored tool rows can have whole-second precision; a user message from that second can have
// started the call, provided the call hadn't already finished when it was admitted (CLI rule).
function callTimestamp(call: AgentToolCallView, userTimesBySecond: Map<number, number[]>) {
  const created = Date.parse(call.createdAt);
  if (!Number.isFinite(created)) return Infinity;
  if (created % 1000 !== 0) return created;
  const finished = Date.parse(call.finishedAt ?? '');
  const candidates = (userTimesBySecond.get(created / 1000) ?? []).filter((at) => at > created && (!Number.isFinite(finished) || at < finished));
  return candidates.length ? candidates[candidates.length - 1] : created;
}

const hiddenMessage = (message: AgentExecutionMessage) => message.agentMessage?.format === 'progress' || Boolean(message.progressReport);

function buildRows(execution: ChatStreamExecution | null, notices: TerminalNotice[], receipts: ChatConversationView['pendingReceipts']): Row[] {
  const rows: Row[] = [];
  const messages = (execution?.messages ?? []).filter((message) => !hiddenMessage(message) && (message.role === 'user' || message.content.trim()));
  const userTimes = messages.filter((message) => message.role === 'user').map((message) => Date.parse(message.createdAt));
  const userTimesBySecond = new Map<number, number[]>();
  for (const at of userTimes) {
    const second = Math.floor(at / 1000);
    userTimesBySecond.set(second, [...userTimesBySecond.get(second) ?? [], at]);
  }
  const calls = (execution?.toolCalls ?? []).map((call) => ({ call, at: callTimestamp(call, userTimesBySecond) })).sort((a, b) => a.at - b.at);
  let next = 0;
  const pushCall = (call: AgentToolCallView, at: number) => {
    const last = rows.at(-1);
    if (last?.kind === 'tools') last.calls.push(call);
    else rows.push({ kind: 'tools', at, calls: [call] });
  };
  for (const message of messages) {
    const at = Date.parse(message.createdAt);
    while (next < calls.length && calls[next].at < at) { pushCall(calls[next].call, calls[next].at); next++; }
    rows.push({ kind: 'message', at, message });
  }
  for (; next < calls.length; next++) pushCall(calls[next].call, calls[next].at);
  const extra: Row[] = [
    ...notices.map((notice): Row => ({ kind: 'notice', at: notice.at, notice })),
    ...receipts.map((receipt): Row => ({ kind: 'receipt', at: Date.parse(receipt.createdAt), receipt })),
  ];
  // Stable merge: server rows keep their order, printed lines land after rows at or before their time.
  const merged: Row[] = [];
  let index = 0;
  for (const row of rows) {
    while (index < extra.length && extra[index].at < row.at) merged.push(extra[index++]);
    merged.push(row);
  }
  return [...merged, ...extra.slice(index)];
}

export function TerminalTranscript({ execution, notices, receipts, streamingReplyId }: {
  execution: ChatStreamExecution | null;
  notices: TerminalNotice[];
  receipts: ChatConversationView['pendingReceipts'];
  streamingReplyId?: string;
}) {
  const rows = buildRows(execution, notices, receipts);
  return (
    <div className="flex flex-col gap-[1lh]">
      {rows.map((row) => {
        switch (row.kind) {
          case 'message': return <MessageRow key={row.message.id} message={row.message} streaming={row.message.id === streamingReplyId} />;
          case 'tools': return <ToolCalls key={row.calls[0].id} calls={row.calls} />;
          case 'receipt': return (
            <div key={row.receipt.id}>
              <UserLine text={row.receipt.text} />
              <p className={row.receipt.error ? 'text-[var(--term-error)]' : 'text-[var(--term-muted)]'}>{row.receipt.error || 'Queued'}</p>
            </div>
          );
          case 'notice': return <p key={row.notice.id} className={cn('whitespace-pre-wrap break-words', row.notice.tone === 'error' ? 'text-[var(--term-error)]' : 'text-[var(--term-muted)]')}>{row.notice.text}</p>;
        }
      })}
    </div>
  );
}

const markdownLink = /\[[^\]]*\]\([^)]+\)|https?:\/\//;

function UserLine({ text }: { text: string }) {
  return (
    <div className="ml-auto flex w-fit min-w-0 max-w-[92%] rounded-xl rounded-br-sm bg-brand-subtle px-3.5 py-2.5">
      <span className="w-[2ch] shrink-0 text-[var(--term-accent)]">&gt;</span>
      {markdownLink.test(text)
        ? <StreamingMarkdown content={text} className="wl-term-md min-w-0 flex-1 text-[inherit]" />
        : <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{text}</p>}
    </div>
  );
}

const MessageRow = memo(function MessageRow({ message, streaming }: { message: AgentExecutionMessage; streaming: boolean }) {
  if (message.role === 'user') return <UserLine text={message.content} />;
  // Native lists already have markers, so a reply that opens with one leaves the gutter blank.
  const list = /^\s*(?:[-*+]|\d+[.)])\s/.test(message.content);
  return (
    <div className="flex min-w-0">
      <span className="w-[2ch] shrink-0 text-[var(--term-accent)]">{list ? '' : '•'}</span>
      <div className="min-w-0 flex-1">
        <StreamingMarkdown content={message.content} streaming={streaming} className="wl-term-md text-[inherit]" />
        {!streaming && message.replyDurationMs !== undefined ? <p className="text-[var(--term-muted)]">{replyDurationText(message.replyDurationMs)}</p> : null}
      </div>
    </div>
  );
});

function ToolCalls({ calls }: { calls: AgentToolCallView[] }) {
  const [entry] = groupToolCalls(calls.map(chatToolActivity)) as ToolEntry[];
  return (
    <ToolGroupRow entry={entry}>
      {calls.flatMap((call) => call.agentInvocation ? [(
        <p key={call.id} className="break-words text-[var(--term-muted)]">
          @{taskTitle({ id: call.agentInvocation.agentId, name: call.agentInvocation.agentName, task: call.agentInvocation.task })} · {agentStatusText(call.agentInvocation.status)}
          {call.agentInvocation.status === 'running' && call.agentInvocation.progress ? ` · ${call.agentInvocation.progress}` : ''}
        </p>
      )] : [])}
    </ToolGroupRow>
  );
}

/** `⠋ Thinking…` with the CLI's 80 ms braille spinner. */
export function SpinnerStatus({ text }: { text: string }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setFrame((value) => (value + 1) % spinnerFrames.length), 80);
    return () => window.clearInterval(timer);
  }, []);
  return <p role="status" className="text-[var(--term-accent)]">{spinnerFrames[frame]} {text}</p>;
}
