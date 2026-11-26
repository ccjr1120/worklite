import { Link } from '@tanstack/react-router';
import {
  Ban,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleX,
  FileCode2,
  Hourglass,
  LoaderCircle,
  MessageCircleQuestion,
  MessageSquareText,
  Pencil,
  RefreshCw,
  ShieldAlert,
  X,
} from 'lucide-react';
import { createContext, memo, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  type AgentExecutionView,
  agentTaskDisplayText,
  type AgentToolCallView,
  type ChatConversationView,
  type ChatSubmissionView,
  type RunView,
  splitChatAttachmentImages,
  type WorkflowView,
} from '@worklite/contracts';
import { MarkdownImage } from '@/components/ai/markdown-image';
import { Message, MessageContent, MessageResponse } from '@/components/ai-elements/message';
import { StatusBadge, type StatusKey, toStatusKey } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { focusRingInset, surfaceInteraction } from '@/components/ui/interaction';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { TruncatedText } from '@/components/ui/truncated-text';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatDateTime } from '@/i18n/format';
import type { AppLocale } from '@/i18n/locale';
import { cn } from '@/lib/utils';
import { toSingleLine } from '@/lib/single-line';
import { AgentRunError } from './agent-run-transcript';
import { messagePreview } from './attachment-preview';
import { ExecutionChecklist, parseChecklistProgress } from './execution-checklist';
import { CodexToolCallPanel } from './project-task-panel';

type TranscriptMessage = AgentExecutionView['messages'][number];

type TurnSegment = { kind: 'message'; item: TranscriptMessage } | { kind: 'tool'; item: AgentToolCallView } | { kind: 'question'; item: AgentToolCallView; text: string };

type PendingReceipt = ChatConversationView['pendingReceipts'][number];

type ActiveWorkflowRun = { workflow: WorkflowView; run: RunView; input: string };

// Every transcript entry carries its own timestamp and the transcript is that one sequence; no category is
// appended after the conversation. Unsent queued messages are rendered by the caller after the sequence.
type TimelineEntry =
  | { kind: 'user'; item: TranscriptMessage }
  | { kind: 'assistant'; segments: TurnSegment[] }
  | { kind: 'agentInvocation'; call: AgentToolCallView }
  | { kind: 'summaryDivider'; item: TranscriptMessage }
  | { kind: 'task'; submission: ChatSubmissionView }
  | { kind: 'workflowRun'; active: ActiveWorkflowRun }
  | { kind: 'receipt'; receipt: PendingReceipt }
  | { kind: 'question'; question: NonNullable<AgentExecutionView['pendingQuestion']> }
  | { kind: 'cancelled' }
  | { kind: 'failure' };

type TimedEntry = { at: string; order: number; entry: TimelineEntry | { kind: 'segment'; segment: TurnSegment } };

// One Chat turn is one identity block: every assistant message and Skill call between two other entries
// shares a single avatar and content column, so a turn that answers, runs a script, and answers again does
// not read as three speakers. A task card or other entry between them splits the turn at its time.
function buildTimeline(sources: {
  execution: AgentExecutionView | null;
  submissions: ChatSubmissionView[];
  workflowRun: ActiveWorkflowRun | null;
  receipts: PendingReceipt[];
  question: AgentExecutionView['pendingQuestion'];
  cancelled: boolean;
  failed: boolean;
}): TimelineEntry[] {
  const timed: TimedEntry[] = [];
  const push = (at: string, entry: TimedEntry['entry']) => timed.push({ at, order: timed.length, entry });
  const execution = sources.execution;
  for (const item of execution?.messages ?? []) {
    // The pending question card owns the active question; retain its message as history after answering.
    if (item.agentMessage?.format === 'question' && item.id === sources.question?.id) continue;
    // A summary divider is a marker between turns, never a spoken message in a turn.
    if (item.kind === 'summary_divider') { push(item.createdAt, { kind: 'summaryDivider', item }); continue; }
    push(item.createdAt, { kind: 'segment', segment: { kind: 'message', item } });
  }
  for (const item of execution?.toolCalls ?? []) {
    if (item.agentInvocation) { push(item.createdAt, { kind: 'agentInvocation', call: item }); continue; }
    if (!item.question) { push(item.createdAt, { kind: 'segment', segment: { kind: 'tool', item } }); continue; }
    // An active question is represented only by the pending question note. A settled one stays
    // as an exchange: its question line in the asking turn and the answer as a user message.
    if (item.status === 'running') continue;
    push(item.createdAt, { kind: 'segment', segment: { kind: 'question', item, text: item.question.text } });
    if (item.question.answer) push(item.finishedAt ?? item.createdAt, { kind: 'segment', segment: { kind: 'message', item: { id: `${item.id}:answer`, role: 'user', content: item.question.answer, createdAt: item.finishedAt ?? item.createdAt } } });
  }
  for (const submission of sources.submissions) {
    if (submission.reference?.kind !== 'conversation' && (submission.reference || submission.error)) push(submission.createdAt, { kind: 'task', submission });
  }
  if (sources.workflowRun) push(sources.workflowRun.run.startedAt, { kind: 'workflowRun', active: sources.workflowRun });
  for (const receipt of sources.receipts) push(receipt.createdAt, { kind: 'receipt', receipt });
  if (sources.question) push(sources.question.createdAt, { kind: 'question', question: sources.question });
  if (execution && sources.cancelled) push(execution.updatedAt, { kind: 'cancelled' });
  if (execution && sources.failed) push(execution.updatedAt, { kind: 'failure' });
  timed.sort((left, right) => Date.parse(left.at) - Date.parse(right.at) || left.order - right.order);

  const entries: TimelineEntry[] = [];
  for (const { entry } of timed) {
    if (entry.kind !== 'segment') { entries.push(entry); continue; }
    const { segment } = entry;
    if (segment.kind === 'message' && segment.item.role === 'user') { entries.push({ kind: 'user', item: segment.item }); continue; }
    const last = entries[entries.length - 1];
    if (last?.kind === 'assistant') last.segments.push(segment);
    else entries.push({ kind: 'assistant', segments: [segment] });
  }
  return entries;
}

// A pending message has been submitted but not yet accepted by the server; it keeps its
// place with reduced emphasis while the working note below it reports progress.
// Memoized on message identity: timeline rebuilds keep settled messages referentially stable,
// so a streaming turn does not re-render earlier messages.
const UserMessage = memo(function UserMessage({ message, pending = false, editable = false, onEdit }: {
  message: TranscriptMessage;
  pending?: boolean;
  // Only the conversation's latest user message offers editing: rewinding discards every
  // later message and tool result, which is only ever safe at the end of the conversation.
  editable?: boolean;
  onEdit?: (messageId: string, text: string) => void;
}) {
  const { t } = useTranslation('assistant');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (editing) editTextareaRef.current?.focus(); }, [editing]);
  // Images the reader pasted into the composer travel in the message text as attachment references;
  // show them as the pictures they are instead of printing their Markdown in the bubble.
  const { text, images } = splitChatAttachmentImages(agentTaskDisplayText(message.content));
  if (editing) {
    return (
      <Message from="user" aria-label={t('speaker.you')} className="wl-enter">
        <div className="w-full max-w-[min(78%,640px)] space-y-2">
          <Textarea ref={editTextareaRef} value={draft} onChange={(event) => setDraft(event.target.value)} rows={Math.min(8, Math.max(2, draft.split('\n').length))} className="text-sm" />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="compact" onClick={() => setEditing(false)}>{t('edit.cancel')}</Button>
            <Button type="button" variant="secondary" size="compact" disabled={!draft.trim()} onClick={() => { setEditing(false); onEdit?.(message.id, draft.trim()); }}>
              <Check className="size-3.5" aria-hidden="true" />{t('edit.save')}
            </Button>
          </div>
        </div>
      </Message>
    );
  }
  return (
    <Message from="user" aria-label={t('speaker.you')} aria-busy={pending || undefined} className="wl-enter group">
      <div className="flex min-w-0 max-w-[min(78%,640px)] flex-col items-end gap-1">
        <MessageContent className={cn('rounded-2xl rounded-br-md bg-brand-subtle px-4 py-2.5 transition-opacity duration-[140ms] ease-[var(--ease-out)]', pending && 'opacity-60')}>
          {text ? <p className="whitespace-pre-wrap break-words text-sm leading-6">{text.split(/(\[@[^\]\n]+\]\(\/agents\/[^)\s]+\))/g).map((part, index) => {
            const mention = /^\[(@[^\]\n]+)\]\(\/agents\/([^?/)]+)\?runId=([A-Za-z0-9_-]+)(?:&executionId=[^\s)]+)?\)$/.exec(part);
            return mention ? <Link key={index} to="/agents/$agentId" params={{ agentId: decodeURIComponent(mention[2]!) }} search={{ runId: mention[3] }} className="font-medium text-brand-text hover:underline">{mention[1]}</Link> : part;
          })}</p> : null}
          {images.map((image) => <MarkdownImage key={image.id} src={image.url} alt={image.alt} />)}
        </MessageContent>
        {editable ? (
          <Button type="button" variant="ghost" size="compact" className="h-6 px-1.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100" onClick={() => { setDraft(text); setEditing(true); }}>
            <Pencil className="size-3" aria-hidden="true" />{t('edit.action')}
          </Button>
        ) : null}
      </div>
    </Message>
  );
}, (left, right) => left.pending === right.pending && left.editable === right.editable && left.message === right.message);

function sameSegments(left: TurnSegment[], right: TurnSegment[]): boolean {
  return left.length === right.length && left.every((segment, index) => segment.kind === right[index].kind && segment.item === right[index].item);
}

function ReasoningDisclosure({ text }: { text: string }) {
  const { t } = useTranslation('assistant');
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mb-2">
      <CollapsibleTrigger className={cn('flex items-center gap-1.5 text-[13px] text-muted-foreground hover:text-foreground', focusRingInset)}>
        <Brain className="size-3.5" aria-hidden="true" />{t(open ? 'reasoning.hide' : 'reasoning.show')}
        <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-1.5 whitespace-pre-wrap break-words rounded-md border border-border bg-surface-subtle px-3 py-2 text-[13px] text-muted-foreground">
        {text}
      </CollapsibleContent>
    </Collapsible>
  );
}

const AssistantTurn = memo(function AssistantTurn({ segments, working, streamingReplyId, contextCompaction, markdownEnabled, executionId, regenerable = false, onRegenerate }: {
  segments: TurnSegment[];
  working: boolean;
  streamingReplyId?: string;
  contextCompaction?: AgentExecutionView['contextCompaction'];
  markdownEnabled: boolean;
  executionId?: string;
  // Only the conversation's latest reply offers regeneration, for the same reason editing is
  // limited to the latest user message: rewinding discards everything after the target message.
  regenerable?: boolean;
  onRegenerate?: (messageId: string) => void;
}) {
  const { t } = useTranslation('assistant');
  const lastMessageSegment = [...segments].reverse().find((segment) => segment.kind === 'message');
  const streaming = segments.some((segment) => segment.kind === 'message' && segment.item.id === streamingReplyId);
  const showWorkingNote = working && !streaming && (contextCompaction?.status === 'running' || segments.at(-1)?.kind !== 'message');
  const active = streaming || showWorkingNote;
  const agentGroups = new Map<string, { first: string; messages: TranscriptMessage[] }>();
  for (const segment of segments) {
    if (segment.kind !== 'message' || !segment.item.agentMessage) continue;
    const id = segment.item.agentMessage.executionId;
    const group = agentGroups.get(id) ?? { first: segment.item.id, messages: [] };
    group.messages.push(segment.item); agentGroups.set(id, group);
  }
  return (
    <Message from="assistant" aria-label={t('speaker.assistant')} className="wl-enter group">
      <div className="grid min-w-0 w-full grid-cols-[2rem_minmax(0,1fr)] items-start gap-3">
        <span className={cn('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface shadow-xs transition-shadow duration-[200ms]', active && 'wl-live-glow border-transparent')}>
          <MessageSquareText className={cn('size-4 transition-colors duration-[200ms]', active ? 'text-brand' : 'text-muted-foreground')} aria-hidden="true" />
        </span>
        <MessageContent className="min-w-0 w-full pt-1 [&>:first-child]:mt-0">
          {segments.map((segment, index) => segment.kind === 'message'
            ? segment.item.agentMessage
              ? agentGroups.get(segment.item.agentMessage.executionId)?.first === segment.item.id
                ? <details key={segment.item.id} open data-agent-execution-id={segment.item.agentMessage.executionId}><summary className="text-xs text-muted-foreground">{segment.item.agentMessage.agentName}</summary>{agentGroups.get(segment.item.agentMessage.executionId)!.messages.map((message) => <AgentDeliveredMessage key={message.id} message={message} markdownEnabled={markdownEnabled} executionId={executionId} />)}</details>
                : null
              : segment.item.progressReport
              ? <ProgressReportCard key={segment.item.id} message={segment.item} report={segment.item.progressReport} streaming={working && index === segments.length - 1} markdownEnabled={markdownEnabled} />
              : <div key={segment.item.id}>
                  {segment.item.reasoning ? <ReasoningDisclosure text={segment.item.reasoning} /> : null}
                  <MessageResponse content={segment.item.content} enabled={markdownEnabled} className={segment.item.id === streamingReplyId ? 'wl-caret' : undefined} />
                </div>
            : segment.kind === 'question'
              ? <AskedQuestion key={segment.item.id} text={segment.text} />
              : <ToolCallPanel key={segment.item.id} call={segment.item} />)}
          {showWorkingNote ? <WorkingNote contextCompaction={contextCompaction} /> : null}
          {regenerable && !working && lastMessageSegment?.kind === 'message' ? (
            <Button type="button" variant="ghost" size="compact" className="mt-1 h-6 px-1.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100" onClick={() => onRegenerate?.(lastMessageSegment.item.id)}>
              <RefreshCw className="size-3" aria-hidden="true" />{t('edit.regenerate')}
            </Button>
          ) : null}
        </MessageContent>
      </div>
    </Message>
  );
}, (left, right) => left.working === right.working && left.streamingReplyId === right.streamingReplyId && left.contextCompaction === right.contextCompaction && left.markdownEnabled === right.markdownEnabled && left.executionId === right.executionId && left.regenerable === right.regenerable && sameSegments(left.segments, right.segments));

// Expansion is one shared choice for the whole conversation: every progress card follows it,
// so a later periodic report keeps the reader's current selection. The owner resets it to the
// compact default when the conversation changes or the page reloads.
export const ProgressReportExpansionContext = createContext<{ expanded: boolean; toggle: () => void }>({ expanded: false, toggle: () => undefined });

function ProgressReportCard({ message, report, streaming }: {
  message: TranscriptMessage;
  report: NonNullable<TranscriptMessage['progressReport']>;
  streaming: boolean;
  markdownEnabled: boolean;
}) {
  const { t } = useTranslation('assistant');
  return <div className="my-2 space-y-2" role="group" aria-label={t('backgroundProgress')} data-background-task-id={message.agentMessage?.backgroundTaskId} aria-busy={streaming || undefined}>
    {report.items.map((item) => item.kind === 'agent' && item.agentId && item.runId ? <AgentTaskCard key={`${item.kind}:${item.id}`} agentId={item.agentId} runId={item.runId} agentName={item.title} task={item.task} status={item.status} progress={[item.stage, item.progress].filter(Boolean).join(' — ')} /> : <article key={`${item.kind}:${item.id}`} className="rounded-lg border border-border bg-surface px-3 py-2.5">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 break-words text-sm font-medium">{item.kind === 'agent' && item.agentId && item.runId ? <Link to="/agents/$agentId" params={{ agentId: item.agentId }} search={{ runId: item.runId }} className="text-brand-text hover:underline">@{item.title}</Link> : item.title}</p>
        <StatusBadge status={toStatusKey(item.status)} className="shrink-0" />
      </div>
      {item.progress ? parseChecklistProgress(item.progress) ? <div className="mt-1"><ExecutionChecklist steps={parseChecklistProgress(item.progress)!} /></div> : <p className="mt-1 whitespace-pre-line break-words text-[13px] text-muted-foreground">{item.progress}</p> : item.kind === 'task' && item.stage ? <p className="mt-1 text-[13px] text-muted-foreground">{t(`codex.stage.${item.stage}`, { defaultValue: item.stage })}</p> : null}
    </article>)}
  </div>;
}

function BackgroundAgentResult({ content, markdownEnabled }: { content: string; markdownEnabled: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const textId = useId();
  return (
    <div role="presentation" className="relative text-muted-foreground" onClick={(event) => event.stopPropagation()}>
      <button
        type="button"
        aria-expanded={expanded}
        aria-labelledby={textId}
        className={cn('absolute inset-0 w-full cursor-pointer', focusRingInset)}
        onClick={() => setExpanded((value) => !value)}
      />
      {expanded ? (
        // Leave Markdown links and image previews interactive when the row is expanded.
        <div id={textId} className="pointer-events-none relative [&_:is(a,button,[role=button])]:pointer-events-auto">
          <MessageResponse content={content} enabled={markdownEnabled} />
        </div>
      ) : <span id={textId} className="pointer-events-none relative line-clamp-2 whitespace-pre-wrap break-words leading-6">{content}</span>}
    </div>
  );
}

function AgentDeliveredMessage({ message, markdownEnabled, executionId }: { message: TranscriptMessage; markdownEnabled: boolean; executionId?: string }) {
  const event = message.agentMessage!;
  // Automatic terminal reports were stored as notes, including historical failure reports.
  const backgroundResult = event.executionId !== executionId && (
    event.format === 'result' ||
    event.format === 'note' && /^platform:(completed|failed|cancelled):/.test(event.dedupeKey ?? '')
  );
  return <div data-agent-execution-id={event.executionId} data-reply-to={event.replyTo} className="min-w-0">
    {message.progressReport ? <ProgressReportCard message={message} report={message.progressReport} streaming={false} markdownEnabled={markdownEnabled} />
      : event.format === 'question' ? <AskedQuestion text={message.content} />
      : backgroundResult ? <BackgroundAgentResult content={message.content} markdownEnabled={markdownEnabled} />
      : <MessageResponse content={message.content} enabled={markdownEnabled} />}
  </div>;
}

function AskedQuestion({ text }: { text: string }) {
  return (
    <p className="wl-fade my-2 flex items-start gap-2 text-sm text-muted-foreground">
      <MessageCircleQuestion className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 whitespace-pre-wrap break-words">{text}</span>
    </p>
  );
}

function WorkingNote({ contextCompaction }: { contextCompaction?: AgentExecutionView['contextCompaction'] }) {
  const { t } = useTranslation('assistant');
  return (
    <p className="wl-fade inline-flex items-center gap-2.5 rounded-full bg-brand-subtle px-3 py-1.5 text-[13px] font-medium text-brand-text" role="status">
      <span className="wl-live text-brand" aria-hidden="true" />
      {contextCompaction?.status === 'running' ? t('execution.compacting', { round: contextCompaction.round, completed: contextCompaction.completed, total: contextCompaction.total }) : t('execution.working')}
    </p>
  );
}

// The skeleton stands in for the messages being loaded. Its shape is decorative, so the
// loading state itself is announced once as text rather than through the placeholder.
function TranscriptSkeleton() {
  const { t } = useTranslation('assistant');
  return (
    <>
      <p className="sr-only" role="status">{t('execution.loading')}</p>
      <div className="space-y-5 py-2" aria-hidden="true">
        <div className="flex justify-end"><Skeleton className="h-16 w-[min(60%,360px)] rounded-md" /></div>
        <div className="flex items-start gap-3">
          <Skeleton className="size-8 shrink-0 rounded-md" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-4 w-[85%]" />
            <Skeleton className="h-4 w-[70%]" />
            <Skeleton className="h-4 w-[45%]" />
          </div>
        </div>
      </div>
    </>
  );
}

function QuestionNote({ question, onAnswer, busy }: { question: NonNullable<AgentExecutionView['pendingQuestion']>; onAnswer: (answer: string, authorization?: { recoveryDecision?: 'adopt_command' | 'mark_failed'; newConversation?: boolean }) => void; busy: boolean }) {
  const [selected, setSelected] = useState<string | null>(null);
  const { t } = useTranslation('assistant');
  return (
    <div className="wl-enter my-3 rounded-xl border border-warning/30 bg-warning-subtle px-4 py-3" role="status">
      <p className="flex items-start gap-2 text-sm font-medium"><Hourglass className="wl-breathe mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />{question.question}</p>
      {question.action === 'new_conversation' ? <Button type="button" variant="secondary" size="compact" className="mt-2" disabled={busy} onClick={() => onAnswer(t('history.new'), { newConversation: true })}>{busy ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" /> : null}{t('history.new')}</Button> : null}
      {question.recovery ? <div className="mt-2 flex flex-wrap gap-2">
        {question.recovery.commandExecutionId ? <Button type="button" variant="secondary" size="compact" disabled={busy} onClick={() => onAnswer(t('codex.adopt'), { recoveryDecision: 'adopt_command' })}>{t('codex.adopt')}</Button> : null}
        <Button type="button" variant="secondary" size="compact" disabled={busy} onClick={() => onAnswer(t('codex.markFailed'), { recoveryDecision: 'mark_failed' })}>{t('codex.markFailed')}</Button>
      </div> : null}
      {question.options.length > 0 ? <div className="mt-2 flex min-w-0 max-w-full flex-wrap gap-2">{question.options.map((option) => <Button key={option} type="button" variant="secondary" size="compact" className="min-w-0 max-w-full" title={option} disabled={busy} onClick={() => { setSelected(option); onAnswer(option); }}>{busy && selected === option ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" /> : null}<span className="min-w-0 max-w-full truncate">{option}</span></Button>)}</div> : null}
    </div>
  );
}

// A cancellation is a state, not a speaker, so it renders without an identity mark
// while keeping its own status region for assistive technology.
function CancelledNote() {
  const { t } = useTranslation('assistant');
  return (
    <p className="wl-fade flex items-center gap-2 py-3 text-[13px] text-muted-foreground" role="status">
      <Ban className="size-4 shrink-0" aria-hidden="true" />
      {t('execution.cancelled')}
    </p>
  );
}

// A summarize divider separates the compressed history from the continuing conversation.
// It is a persisted state marker, not a message, so it renders without an identity mark.
// A divider whose message carries the summary text toggles that text in place; one without
// content stays a plain marker.
const SummaryDivider = memo(function SummaryDivider({ label, message }: { label: string; message: TranscriptMessage }) {
  const { t } = useTranslation('assistant');
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const summary = message.content.trim();
  if (!summary) {
    return (
      <div className="wl-fade flex items-center gap-3 py-3" role="separator" aria-label={label}>
        <div className="h-px flex-1 bg-border" aria-hidden="true" />
        <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
        <div className="h-px flex-1 bg-border" aria-hidden="true" />
      </div>
    );
  }
  return (
    <div className="wl-fade py-3">
      <div className="flex items-center gap-3" role="separator" aria-label={label}>
        <div className="h-px flex-1 bg-border" aria-hidden="true" />
        <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
        <div className="h-px flex-1 bg-border" aria-hidden="true" />
      </div>
      <div className="mt-1 flex justify-center">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setExpanded((value) => !value)}
          className={cn('inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs text-muted-foreground hover:bg-surface-subtle hover:text-foreground', focusRingInset)}
        >
          {expanded ? t('summarize.hideSummary') : t('summarize.showSummary')}
          <ChevronDown className={cn('size-3 transition-transform duration-[120ms]', expanded && 'rotate-180')} aria-hidden="true" />
        </button>
      </div>
      {expanded ? (
        <div id={contentId} className="wl-fade mt-2 rounded-lg border border-border bg-surface px-4 py-3">
          <MessageResponse content={summary} enabled />
        </div>
      ) : null}
    </div>
  );
});

function FailureNote({ execution, message, onRetry, retryDisabled, locale }: { execution: AgentExecutionView | null; message: string; onRetry: () => void; retryDisabled: boolean; locale: AppLocale }) {
  const { t } = useTranslation('assistant');
  if (!execution) return null;
  return (
    <div className="wl-enter my-2 flex items-start gap-2.5 rounded-xl border border-danger/25 bg-danger-subtle px-4 py-3 text-[13px] text-danger" role="alert">
      <CircleX className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p>{message}</p>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <Button type="button" variant="link" size="sm" className="h-auto px-0 text-danger" disabled={retryDisabled} onClick={onRetry}>
            <RefreshCw className="mr-1 size-3.5" aria-hidden="true" />{t('execution.retry')}
          </Button>
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none">{t('execution.diagnostics')}</summary>
            <dl className="mt-2 grid gap-1 font-mono">
              <div><dt className="inline font-sans">{t('execution.id')}: </dt><dd className="inline break-all">{execution.id}</dd></div>
              <div><dt className="inline font-sans">{t('execution.phase')}: </dt><dd className="inline">{execution.phase}</dd></div>
              <div><dt className="inline font-sans">{t('execution.errorCode')}: </dt><dd className="inline">{execution.errorCode ?? t('execution.none')}</dd></div>
              <div><dt className="inline font-sans">{t('execution.updated')}: </dt><dd className="inline font-sans">{formatDateTime(new Date(execution.updatedAt), locale)}</dd></div>
            </dl>
          </details>
        </div>
      </div>
    </div>
  );
}

function QueueRows({ queued, paused, sendingId, onRemove }: { queued: Array<{ id: string; text: string }>; paused: boolean; sendingId: string | null; onRemove: (id: string) => void }) {
  const { t } = useTranslation('assistant');
  if (queued.length === 0) return null;
  return (
    <section className="wl-enter mt-3 rounded-xl border border-dashed border-border bg-surface-subtle/60 p-3" role="status" aria-label={t('queue.title', { count: queued.length })}>
      <p className="text-xs font-medium text-muted-foreground">{t('queue.title', { count: queued.length })}</p>
      <ol className="mt-2 space-y-1.5">
        {queued.map((item, index) => (
          <li key={item.id} className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0 font-mono text-xs text-muted-foreground">{index + 1}</span>
            <TruncatedText text={messagePreview(item.text, (count) => t('attachment.imageSummary', { count }))} className="flex-1 text-[13px] leading-5" />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon-compact" aria-label={t('queue.remove')} disabled={sendingId === item.id} onClick={() => onRemove(item.id)}>
                  {sendingId === item.id ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" /> : <X className="size-3.5" aria-hidden="true" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('queue.remove')}</TooltipContent>
            </Tooltip>
          </li>
        ))}
      </ol>
      {paused ? <p className="mt-2 text-xs text-muted-foreground">{t('queue.paused')}</p> : null}
    </section>
  );
}

function AgentTaskCard({ agentId, runId, agentName, task, status, progress, error }: {
  agentId: string;
  runId: string;
  agentName: string;
  task?: string;
  status: string;
  progress?: string;
  error?: string | null;
}) {
  const { t } = useTranslation('assistant');
  return (
    <article className="min-w-0 rounded-lg border border-border bg-surface px-3 py-2.5">
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 truncate text-sm font-medium">
          <Link to="/agents/$agentId" params={{ agentId }} search={{ runId }} className="text-brand-text hover:underline">@{agentName}</Link>
          {task ? <> {toSingleLine(task)}</> : null}
        </p>
        {progress ? <p className="min-w-0 max-w-[40%] truncate text-[13px] text-muted-foreground">{progress}</p> : null}
        <StatusBadge status={toStatusKey(status)} label={status === 'running' ? t('agentTask.running') : status === 'unknown' ? t('agentTask.unknown') : undefined} className="shrink-0" />
      </div>
      {status === 'failed' || status === 'cancelled' ? <AgentRunError error={error} /> : null}
    </article>
  );
}

function AgentInvocationMessage({ call }: { call: AgentToolCallView }) {
  const { t } = useTranslation('assistant');
  const invocation = call.agentInvocation;
  if (!invocation) return null;
  const status = invocation.status ?? (call.status === 'completed' ? 'unknown' : call.status);
  const progress = status === 'running' && invocation.phase ? t(`agentTask.phase.${invocation.phase}`) : undefined;
  return (
    <Message tabIndex={-1} from="assistant" className="wl-enter outline-none">
      <MessageContent className="min-w-0 w-full">
        <AgentTaskCard {...invocation} status={status} progress={progress} />
      </MessageContent>
    </Message>
  );
}

function ToolCallPanel({ call }: { call: AgentToolCallView }) {
  if (call.agentInvocation) return <AgentInvocationMessage call={call} />;
  if (call.projectTask) return <CodexToolCallPanel task={call.projectTask} />;
  return <StandardToolCallPanel call={call} />;
}

function StandardToolCallPanel({ call }: { call: AgentToolCallView }) {
  const { t } = useTranslation('assistant');
  const [expanded, setExpanded] = useState(false);
  const finished = call.status === 'completed' || call.status === 'failed' || call.status === 'cancelled';
  const resource = call.result?.type === 'resource' ? call.result : null;
  const dispatch = call.result?.type === 'dispatch' ? call.result : null;
  const navigation = call.result?.type === 'navigation' ? call.result : null;
  const scriptName = call.scriptPath?.split('/').pop() || call.mcpToolName || t('tool.script');
  // Tool statuses map onto the shared keys; an unknown status falls back to a neutral mark
  // rather than reading as a failure.
  const statusKey: StatusKey = call.status === 'completed' ? 'completed' : call.status === 'running' ? 'running' : call.status === 'failed' ? 'failed' : call.status === 'cancelled' ? 'cancelled' : 'idle';
  return (
    <article className={cn('wl-enter my-2 overflow-hidden rounded-lg border bg-surface shadow-xs transition-[border-color,box-shadow] duration-[200ms]', call.status === 'running' ? 'border-brand/40 wl-live-glow' : call.status === 'failed' ? 'border-danger/30' : 'border-border')} aria-label={t('tool.label')}>
      <button
        type="button"
        className={cn('flex min-h-11 w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-surface-subtle/70', surfaceInteraction, focusRingInset)}
        aria-expanded={expanded}
        aria-label={expanded ? t('tool.collapse') : t('tool.expand')}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-sm bg-surface-subtle"><FileCode2 className="size-3.5 text-muted-foreground" aria-hidden="true" /></span>
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">
          {call.shell ? 'Shell' : call.projectTask ? t('codex.panel') : call.skillName || t('tool.label')} <span className="font-mono text-xs font-normal text-muted-foreground">/ {scriptName}</span>
        </span>
        {finished && call.exitCode !== null ? <span className="hidden shrink-0 font-mono text-xs text-muted-foreground sm:inline">{t('tool.exitCode', { code: call.exitCode })}</span> : null}
        <StatusBadge status={statusKey} label={t(`tool.status.${call.status}`)} />
        <ChevronDown className={cn('size-4 shrink-0 text-muted-foreground transition-transform duration-[200ms] ease-[var(--ease-out)]', !expanded && '-rotate-90')} aria-hidden="true" />
      </button>
      {expanded ? (
        <div className="wl-fade border-t border-border px-3 pb-3 pt-2.5">
          <dl className="grid gap-3 text-xs sm:grid-cols-2">
            <div><dt className="font-medium text-muted-foreground">{t(call.shell ? 'shell.command' : 'tool.script')}</dt><dd className="mt-1 whitespace-pre-wrap break-all font-mono">{call.shell?.command ?? call.scriptPath}</dd></div>
            <div><dt className="font-medium text-muted-foreground">{t('tool.workingDirectory')}</dt><dd className="mt-1 break-all font-mono">{call.workingDirectory}</dd></div>
            <div><dt className="font-medium text-muted-foreground">{t('tool.toolCallId')}</dt><dd className="mt-1 break-all font-mono">{call.id}</dd></div>
            <div><dt className="font-medium text-muted-foreground">{t('tool.commandExecutionId')}</dt><dd className="mt-1 break-all font-mono">{call.commandExecutionId || t('tool.none')}</dd></div>
            <div className="sm:col-span-2">
              <dt className="font-medium text-muted-foreground">{t('tool.arguments')}</dt>
              <dd><pre className="mt-1 overflow-x-auto rounded-md border border-border bg-background p-2.5 font-mono"><code>{JSON.stringify(call.arguments)}</code></pre></dd>
            </div>
          </dl>
          {!call.shell ? <p className="mt-3 flex items-start gap-2 text-[13px] text-warning">
            <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />{t('tool.warning')}
          </p> : null}
          {finished ? (
            <div className="mt-3">
              <p className="text-xs font-medium text-muted-foreground">{t('tool.output', { code: call.exitCode ?? t('tool.noExitCode') })}</p>
              <pre className="mt-1 max-h-40 overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-xs"><code>{call.output || t('tool.noOutput')}</code></pre>
            </div>
          ) : null}
          {dispatch ? <Button asChild type="button" variant="link" size="sm" className="mt-2 h-auto px-0"><a href={dispatch.route}>{t('tool.openResource')}<ChevronRight className="size-3.5" aria-hidden="true" /></a></Button> : null}
          {navigation ? <Button asChild type="button" variant="link" size="sm" className="mt-2 h-auto px-0"><a href={navigation.route}>{t('tool.openResource')}<ChevronRight className="size-3.5" aria-hidden="true" /></a></Button> : null}
          {resource ? (
            <Button asChild type="button" variant="link" size="sm" className="mt-2 h-auto px-0">
              <a href={resource.route}>{resource.resourceType === 'provider' ? t('tool.openSecureProvider') : t('tool.openResource')}<ChevronRight className="size-3.5" aria-hidden="true" /></a>
            </Button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

export { AgentInvocationMessage, ToolCallPanel, AssistantTurn, buildTimeline, CancelledNote, CodexToolCallPanel, FailureNote, QuestionNote, QueueRows, SummaryDivider, TranscriptSkeleton, UserMessage };
