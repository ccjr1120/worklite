import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, Ellipsis, Plus } from 'lucide-react';
import { GROUP_AGENTS, GROUP_MEMBERS, type ConversationQuote, type ConversationMessage, type ConversationNoteOption, type GroupAgentId } from '@worklite/contracts';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { ChatHeader } from './chat-header';
import { listenForMessageCopy } from './message-copy';
import { Composer, type ComposerHandle } from './composer';
import { GroupInfo } from './group-info';
import { ImageLightbox } from './image-lightbox';
import { artifactAttachment, MessageBubble, StreamingBubble } from './message-bubble';
import { RunOverview, useConversationUsage } from './run-overview';
import { RunPanel, type RunFocus } from './run-panel';
import { errorText, useConversationStream } from './use-conversation-stream';

type ConversationPage = 'group' | 'info';

type Props = {
  id?: string;
  title: string;
  wide: boolean;
  /** Narrow screens only: which full-screen page is shown. Wide screens show the run panel and the group together. */
  page: ConversationPage;
  onCreate: () => void;
  creating: boolean;
  createError: string;
  onBack: () => void;
  onOpenInfo: () => void;
  onCloseInfo: () => void;
  onCreated: (id: string) => Promise<void>;
  onSwitch: (id: string) => Promise<void>;
  /** The group does not exist (or is not reachable) any more. */
  onMissing?: (id: string) => void;
  /** The input takes focus when the group opens. */
  focusInput: boolean;
  /** Wide screens: wraps the header title into the group switcher. */
  switcher?: (label: string) => ReactNode;
};

const MessageHistory = memo(function MessageHistory({ messages, disabledChoices, wide, onQuote, onMention, onSelectRun, onPreviewImage, onChoose }: {
  messages: ConversationMessage[];
  wide: boolean;
  onQuote: (quote: ConversationQuote) => void;
  disabledChoices: ReadonlySet<string>;
  onMention?: (agent: GroupAgentId) => void;
  onSelectRun: (runId: string) => void;
  onPreviewImage: (url: string, trigger: HTMLSpanElement) => void;
  onChoose: (messageId: string, option: ConversationNoteOption) => void;
}) {
  return messages.map((message) => <MessageBubble key={message.id} message={message} wide={wide} onQuote={onQuote} onMention={onMention} onSelectRun={onSelectRun}
    onPreviewImage={onPreviewImage} choicesDisabled={disabledChoices.has(message.id)} onChoose={(option) => onChoose(message.id, option)} />);
});

/** One group: the message log and composer, with the run panel beside it (wide) or on the info page (narrow). */
export function Conversation({ id, title, wide, page, onCreate, creating, createError, onBack, onOpenInfo, onCloseInfo, onCreated, onSwitch, onMissing, focusInput, switcher }: Props) {
  useEffect(listenForMessageCopy, []);
  const stream = useConversationStream(id, onMissing);
  const { messages, deltas, busyAgents, queuedMessages, runs, ready, connectionError } = stream;
  const [preview, setPreview] = useState<{ url: string; trigger: HTMLSpanElement; open: boolean } | null>(null);
  const [error, setError] = useState('');
  const [disabledChoices, setDisabledChoices] = useState<ReadonlySet<string>>(() => new Set());
  const submittedChoices = useRef(new Set<string>());
  const [focus, setFocus] = useState<RunFocus | null>(null);
  const composer = useRef<ComposerHandle>(null);
  const quoteMessage = useCallback((quote: ConversationQuote) => composer.current?.quoteMessage(quote), []);
  const mention = useCallback((agent: GroupAgentId) => composer.current?.mentionMember(agent), []);
  const onMention = wide ? undefined : mention;
  const previewImage = useCallback((url: string, trigger: HTMLSpanElement) => setPreview({ url, trigger, open: true }), []);
  const scroll = useRef<HTMLDivElement>(null);
  const focusCount = useRef(0);
  const follow = useRef(true);

  useEffect(() => {
    if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [messages, deltas, page]);

  const showRun = useCallback((runId: string) => {
    focusCount.current += 1;
    setFocus({ runId, nonce: focusCount.current });
    if (!wide) onOpenInfo();
  }, [wide, onOpenInfo]);

  async function stop(agent: GroupAgentId, runId: string) {
    if (!id) return;
    setError('');
    try { await api.cancelTurn(id, agent, runId); }
    catch (cause) { setError(errorText(cause)); }
  }

  const sendChoice = useCallback(async (messageId: string, { text, mentions, taskId, stop, quote }: ConversationNoteOption) => {
    if (!id || submittedChoices.current.has(messageId)) return;
    submittedChoices.current.add(messageId);
    setDisabledChoices(new Set(submittedChoices.current));
    setError('');
    try {
      await api.sendMessage(id, { text, mentions, taskId, stop, quote });
    } catch (cause) {
      submittedChoices.current.delete(messageId);
      setDisabledChoices(new Set(submittedChoices.current));
      setError(errorText(cause));
    }
  }, [id]);

  const usage = useConversationUsage(id);
  const titles = useMemo(() => new Map(messages.flatMap((message) => message.kind === 'input' || message.kind === 'handoff'
    ? [[message.id, message.payload.text] as const] : [])), [messages]);
  const images = useMemo(() => messages
    .filter((message) => message.kind === 'artifact')
    .map(artifactAttachment)
    .filter((attachment) => attachment.isImage), [messages]);
  const imageIndex = useMemo(() => images.findIndex((image) => image.url === preview?.url), [images, preview?.url]);
  const activeRuns = useMemo(() => runs.filter((run) => run.status === 'running'), [runs]);
  const panel = <><RunOverview busyAgents={busyAgents} showMembers={wide} usage={usage} />
    {wide ? <h2 className="shrink-0 px-3 pt-3 text-sm font-medium">执行</h2> : null}
    <RunPanel titles={titles} runs={runs} steps={stream.steps} generation={stream.generation} focus={focus} loadSteps={stream.loadSteps} onStop={stop} /></>;

  if (!wide && page === 'info') {
    return <GroupInfo busyAgents={busyAgents} usage={usage} panel={panel} onBack={() => { setFocus(null); onCloseInfo(); }} />;
  }

  const heading = `${title || '新群聊'} (${Object.keys(GROUP_MEMBERS).length})`;
  const createButton = <Button type="button" variant="ghost" size="icon-compact" aria-label="新建群聊" disabled={creating} onClick={onCreate}><Plus /></Button>;
  const top = <>
    {createError ? <p role="alert" className="mb-2 text-sm text-danger">{createError}</p> : null}
    {error || connectionError ? <p role="alert" className="mb-2 text-sm text-danger">{error || connectionError}
      {!ready ? <Button type="button" variant="ghost" onClick={stream.retry}>重试</Button> : null}
    </p> : null}
    {activeRuns.length ? <ul aria-label="运行中的成员" className="mb-2 flex flex-wrap gap-2">
      {activeRuns.map((run) => <li key={run.id}><Button type="button" variant="secondary" size="sm" onClick={() => showRun(run.id)}>
        <span className="max-w-56 truncate">{GROUP_AGENTS[run.agent]} 运行中{activeRuns.some((other) => other.id !== run.id && other.agent === run.agent) && ` · ${titles.get(run.triggerMessageId) ?? run.id}`}</span>
      </Button></li>)}
    </ul> : null}
    {queuedMessages.length ? <ul aria-label="排队中的消息" className="mb-2 flex flex-col gap-1 text-sm text-muted-foreground">
      {queuedMessages.map((message) => <li key={message.id} className="truncate">排队中 · @{GROUP_AGENTS[message.agent]} {message.text}</li>)}
    </ul> : null}
  </>;

  return <div className="flex h-full min-h-0 flex-col md:flex-row">
    {wide ? <aside aria-label="运行" className="flex w-72 shrink-0 flex-col border-r border-border lg:w-80">{panel}</aside> : null}
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface-subtle" aria-label="对话">
      {wide ? <ChatHeader leading={createButton} title={switcher ? switcher(heading) : heading} />
        : <ChatHeader center title={heading}
          leading={<>
            <Button type="button" variant="ghost" size="icon-compact" aria-label="返回群聊列表" onClick={onBack}><ChevronLeft /></Button>
            {createButton}
          </>}
          trailing={<Button type="button" variant="ghost" size="icon-compact" aria-label="群聊信息" onClick={onOpenInfo}><Ellipsis /></Button>} />}
      <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto px-3"
        onScroll={(event) => { const node = event.currentTarget; follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80; }}>
        <div className="flex flex-col gap-4 py-4" role="log" aria-label="消息">
          <MessageHistory wide={wide} onQuote={quoteMessage} messages={messages} disabledChoices={disabledChoices} onMention={onMention} onSelectRun={showRun}
            onPreviewImage={previewImage} onChoose={sendChoice} />
          {runs.map((run) => deltas[run.id] && run.status === 'running'
            ? <StreamingBubble key={run.id} agent={run.agent} content={deltas[run.id]!} onMention={onMention} onSelectRun={showRun} runId={run.id} /> : null)}
          {!ready && !connectionError ? <p role="status" className="text-sm text-muted-foreground">正在加载对话…</p> : null}
        </div>
      </div>
      <ImageLightbox images={images} index={imageIndex} open={preview?.open === true} trigger={preview?.trigger}
        onNavigate={(url) => setPreview((current) => current && { ...current, url })}
        onClose={() => setPreview((current) => current && { ...current, open: false })} />
      <Composer ref={composer} wide={wide} id={id} ready={ready} queued={queuedMessages} top={top} onError={setError} onCreated={onCreated} onSwitch={onSwitch} focusInput={focusInput} onSent={() => { follow.current = true; }} />
    </section>
  </div>;
}
