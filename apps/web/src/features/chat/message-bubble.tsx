import { useEffect, useRef, useState, type ReactNode } from 'react';
import { conversationQuote, type ConversationQuote, GROUP_AGENTS, GROUP_MEMBERS, type ConversationMessage, type ConversationNoteOption, type GroupAgentId, type GroupMemberId } from '@worklite/contracts';
import { api } from '@/api/client';
import { MarkdownImage } from '@/components/ai/markdown-image';
import { StreamingMarkdown } from '@/components/ai/streaming-markdown';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { MemberAvatar, MentionableAvatar } from './member-avatar';
import { VoiceMessageBar } from './voice-message-bar';
import { splitMentions } from './mention';

const bubble = 'min-w-0 max-w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm break-words';

type MentionHandler = (agent: GroupAgentId) => void;

/** A member's row: avatar, name above the bubble. Tapping it selects the run the message came from. */
function MemberRow({ agent, runId, onSelectRun, onMention, children }: { agent: GroupMemberId; onMention?: MentionHandler; runId?: string; onSelectRun: (runId: string) => void; children: ReactNode }) {
  const select = (event: React.MouseEvent) => { if (runId && !(event.target as HTMLElement).closest('a, button, video')) onSelectRun(runId); };
  const avatar = runId ? <button type="button" aria-label={`查看 ${GROUP_MEMBERS[agent]} 的运行`} onClick={() => onSelectRun(runId)} className="rounded-md focus-visible:outline-2 focus-visible:outline-ring">
    <MemberAvatar agent={agent} />
  </button> : <MemberAvatar agent={agent} />;
  return <div role="presentation" onClick={select} className={cn('flex max-w-[85%] items-start gap-2 self-start md:max-w-[70%]', runId && 'cursor-pointer')}>
    {onMention && agent !== 'router'
      ? <MentionableAvatar onMention={() => onMention(agent)}>{avatar}</MentionableAvatar>
      : avatar}
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-muted-foreground">{GROUP_MEMBERS[agent]}</span>
      {children}
    </div>
  </div>;
}

type MessageBubbleProps = {
  message: ConversationMessage;
  wide: boolean;
  onQuote: (quote: ConversationQuote) => void;
  onMention?: MentionHandler;
  onSelectRun: (runId: string) => void;
  onPreviewImage: (url: string, trigger: HTMLSpanElement) => void;
  choicesDisabled: boolean;
  onChoose: (option: ConversationNoteOption) => void;
};

function QuoteBody({ message, wide, onQuote, children }: Pick<MessageBubbleProps, 'message' | 'wide' | 'onQuote'> & { children: ReactNode }) {
  const [menuY, setMenuY] = useState<number>();
  const timer = useRef<number | undefined>(undefined);
  const origin = useRef({ x: 0, y: 0 });
  const root = useRef<HTMLDivElement>(null);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (menuY === undefined) return;
    function dismiss(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setMenuY(undefined);
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [menuY]);

  const quote = conversationQuote(message);
  const own = message.kind === 'input';
  return <div ref={root} id={own ? undefined : message.id} role="presentation"
    className={cn('group/quote relative min-w-0', own && 'ml-auto w-fit max-w-full')}
    onPointerDown={(event) => {
      cancel();
      if (wide || !quote || !event.isPrimary || event.button !== 0 || (event.target as Element).closest('button, a, video')) return;
      setMenuY(undefined);
      const { clientX: x, clientY: y } = event;
      origin.current = { x, y };
      const offset = y - event.currentTarget.getBoundingClientRect().top;
      timer.current = window.setTimeout(() => setMenuY(offset), 450);
    }}
    onPointerMove={(event) => {
      if (Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) > 10) cancel();
    }}
    onPointerUp={cancel} onPointerCancel={cancel} onPointerLeave={cancel}
    onClickCapture={(event) => {
      if (!wide && menuY !== undefined && !(event.target as Element).closest('button, a')) {
        event.stopPropagation();
      }
    }}>
    {children}
    {quote && (wide || menuY !== undefined) && <div
      className={cn('absolute z-10', wide ? (own ? 'right-full pr-1' : 'left-full pl-4') : (own ? 'left-0' : 'right-0'),
        wide && 'inset-y-0 pointer-events-none opacity-0 group-hover/quote:pointer-events-auto group-hover/quote:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100')}
      style={wide ? undefined : { top: Math.max(0, (menuY ?? 0) - 48) }}>
      <Button type="button" className="sticky top-1" size="compact" variant="secondary"
        onClick={() => { setMenuY(undefined); onQuote(quote); }}>引用</Button>
    </div>}
  </div>;
}

export function MessageBubble({ message, wide, onQuote, onMention, onSelectRun, onPreviewImage, choicesDisabled, onChoose }: MessageBubbleProps) {
  if (message.kind === 'input') {
    if (message.payload.voice) return <VoiceMessageBar voice={message.payload.voice} text={message.payload.text}
      src={api.conversationFile(message.conversationId, message.id, 0)} />;
    const { quote } = message.payload;
    return <div id={message.id} className="min-w-0 max-w-[85%] self-end md:max-w-[70%]">
      {quote && <button type="button" className="mb-1 block max-w-full truncate rounded border-l-2 border-brand bg-surface px-2 py-1 text-left text-xs text-muted-foreground"
        onClick={() => document.getElementById(quote.messageId)?.scrollIntoView({ block: 'center' })}>
        {quote.author}：{quote.text}
      </button>}
      <QuoteBody message={message} wide={wide} onQuote={onQuote}>
        <p data-message-body className="rounded-lg bg-brand px-3 py-2 text-sm whitespace-pre-wrap break-words text-brand-foreground">
          {splitMentions(message.payload.text, message.payload.mentionPositions).map((part, index) => part.agent
            ? <span key={index} className="rounded bg-brand-foreground/15 px-1 font-medium">{part.text}</span> : part.text)}
        </p>
      </QuoteBody>
    </div>;
  }
  const { author } = message;
  if (author === 'user') return null;
  return <MemberRow onMention={onMention} agent={author} runId={message.payload.runId} onSelectRun={onSelectRun}>
    <div className={bubble}>
      {message.kind === 'note' ? <>
        <QuoteBody message={message} wide={wide} onQuote={onQuote}>
          <div data-message-body><StreamingMarkdown content={message.payload.text} /></div>
        </QuoteBody>
        {author === 'router' && message.payload.options?.length ? <div className="mt-2 flex flex-wrap gap-2">
          {message.payload.options.map((option) => <Button key={option.taskId ?? option.label} type="button" variant="secondary" size="sm"
            className="min-w-0 max-w-full" title={option.label} disabled={choicesDisabled} onClick={() => onChoose(option)}>
            <span className="truncate">{option.label}</span>
          </Button>)}
        </div> : null}
      </> : null}
      {message.kind === 'handoff' ? <p data-message-body className="whitespace-pre-wrap">
        <span className="rounded bg-surface-subtle px-1 font-medium">@{GROUP_AGENTS[message.payload.target]}</span> {message.payload.text}
        {message.payload.confidence === undefined ? null : <span className="ml-2 text-xs text-muted-foreground">置信度 {Math.round(message.payload.confidence * 100)}%</span>}
      </p> : null}
      {message.kind === 'artifact' ? <article className="space-y-2">
        {message.payload.description ? <div data-message-body><StreamingMarkdown content={message.payload.description} /></div> : null}
        <Attachment message={message} onPreviewImage={onPreviewImage} />
      </article> : null}
    </div>
  </MemberRow>;
}

/** The reply a member is writing right now. */
export function StreamingBubble({ agent, content, runId, onSelectRun, onMention }: { onMention?: MentionHandler; agent: GroupMemberId; content: string; runId?: string; onSelectRun: (runId: string) => void }) {
  return <MemberRow onMention={onMention} agent={agent} runId={runId} onSelectRun={onSelectRun}>
    <div className={bubble}><div data-message-body><StreamingMarkdown content={content} streaming /></div></div>
  </MemberRow>;
}

export function artifactAttachment(message: Extract<ConversationMessage, { kind: 'artifact' }>) {
  const { path } = message.payload;
  const name = path.split('/').at(-1) || path;
  return {
    url: api.conversationFile(message.conversationId, message.id, 0),
    name,
    isImage: /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name),
  };
}

function Attachment({ message, onPreviewImage }: {
  message: Extract<ConversationMessage, { kind: 'artifact' }>;
  onPreviewImage: MessageBubbleProps['onPreviewImage'];
}) {
  const { url, name, isImage } = artifactAttachment(message);
  if (isImage) return <MarkdownImage src={url} alt={name} onPreview={(trigger) => onPreviewImage(url, trigger)} />;
  return <>
    {/* eslint-disable-next-line jsx-a11y/media-has-caption -- Chat attachments provide a video file without a separate caption track. */}
    {/\.mp4$/i.test(name) && <video className="block max-h-[60vh] max-w-full" controls playsInline preload="metadata" src={url} aria-label={name} />}
    <a className="block w-fit max-w-full break-all rounded-md border border-border bg-surface-subtle px-3 py-2 text-sm underline" href={url} download={name}>{name}</a>
  </>;
}
