import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Menu, PanelRight } from 'lucide-react';
import { GROUP_AGENTS, type ConversationMessage, type GroupAgentId } from '@worklite/contracts';
import { api } from '@/api/client';
import { MarkdownImage } from '@/components/ai/markdown-image';
import { StreamingMarkdown } from '@/components/ai/streaming-markdown';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { readInputHistory, recordInputHistory } from './input-history';
import { readChatDraft, writeChatDraft } from './draft-storage';
import { findMentionQuery, insertMention, matchingMembers, mentionsIn, splitMentions, type MentionQuery } from './mention';
import { MentionMenu, mentionListId, mentionOptionId } from './mention-menu';
import { RunPanel, type RunFocus } from './run-panel';
import { conversationsKey, errorText, useConversationStream } from './use-conversation-stream';
import { useQueryClient } from '@tanstack/react-query';

type Props = { id?: string; title: string; wide: boolean; onOpenList: () => void; onCreated: (id: string) => Promise<void> };

/** The run panel and the group chat of one conversation. Below `md` the panel is a drawer behind a top bar. */
export function Conversation({ id, title, wide, onOpenList, onCreated }: Props) {
  const queryClient = useQueryClient();
  const stream = useConversationStream(id);
  const { messages, deltas, busyAgents, runs, ready, connectionError } = stream;
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState(() => readChatDraft(id ?? null) ?? '');
  const [error, setError] = useState('');
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [active, setActive] = useState(0);
  const [focus, setFocus] = useState<RunFocus | null>(null);
  const [runsOpen, setRunsOpen] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const focusCount = useRef(0);
  const follow = useRef(true);
  const recall = useRef<{ items: string[]; cursor: number; draft: string }>(null);
  const members = mention ? matchingMembers(mention.query) : [];
  const picking = mention !== null && members.length > 0;

  useEffect(() => {
    if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [messages, deltas]);

  useEffect(() => {
    if (caret.current === null || !input.current) return;
    input.current.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [draft]);

  function changeDraft(text: string) {
    setDraft(text);
    writeChatDraft(id ?? null, text);
  }

  function trackMention(text: string, position: number) {
    const found = findMentionQuery(text, position);
    setMention((current) => {
      if (found?.query !== current?.query) setActive(0);
      return found;
    });
  }

  function pick(agent: GroupAgentId) {
    if (!mention) return;
    const next = insertMention(draft, mention, agent);
    caret.current = next.caret;
    recall.current = null;
    changeDraft(next.text);
    setMention(null);
    input.current?.focus();
  }

  function moveRecall(direction: number) {
    const history = recall.current ?? { items: readInputHistory(), cursor: -1, draft };
    history.cursor = Math.min(history.items.length - 1, Math.max(-1, history.cursor + direction));
    recall.current = history;
    changeDraft(history.items[history.cursor] ?? history.draft);
  }

  async function act(action: () => Promise<void>) {
    setError('');
    try { await action(); }
    catch (cause) { setError(errorText(cause)); }
  }

  async function send(text: string) {
    if (!text.trim() || sending) return;
    setSending(true);
    await act(async () => {
      const target = id ?? (await api.createConversation()).id;
      await api.sendMessage(target, text, mentionsIn(text));
      recordInputHistory(text);
      recall.current = null;
      changeDraft('');
      setMention(null);
      follow.current = true;
      if (!id) {
        void queryClient.invalidateQueries({ queryKey: conversationsKey });
        await onCreated(target);
      }
    });
    setSending(false);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send(draft);
  }

  function showRun(runId: string) {
    focusCount.current += 1;
    setFocus({ runId, nonce: focusCount.current });
    if (!wide) setRunsOpen(true);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (picking) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setActive((current) => (current + (event.key === 'ArrowDown' ? 1 : -1) + members.length) % members.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        pick(members[active] ?? members[0]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMention(null);
        return;
      }
    }
    if (['ArrowUp', 'ArrowDown'].includes(event.key) && (!draft || recall.current)) {
      event.preventDefault();
      moveRecall(event.key === 'ArrowUp' ? 1 : -1);
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    void send(draft);
  }

  const panel = <RunPanel runs={runs} steps={stream.steps} generation={stream.generation} focus={focus} loadSteps={stream.loadSteps}
    onStop={(agent) => { if (id) void act(() => api.cancelTurn(id, agent)); }} />;
  const activeMember = picking ? members[active] : undefined;

  return <div className="flex h-full min-h-0 flex-col md:flex-row">
    {wide ? <aside aria-label="运行" className="flex w-72 shrink-0 flex-col border-r border-border lg:w-80">{panel}</aside>
      : <header className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2">
        <Button type="button" variant="ghost" size="icon-compact" aria-label="会话列表" onClick={onOpenList}><Menu /></Button>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{title || '新对话'}</span>
        <Button type="button" variant="ghost" size="compact" aria-label={busyAgents.length ? `运行面板，${busyAgents.length} 个成员运行中` : '运行面板'} onClick={() => setRunsOpen(true)}>
          <PanelRight />{busyAgents.length ? <Badge variant="info"><span>{busyAgents.length}</span></Badge> : null}
        </Button>
      </header>}
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="对话">
      <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto px-4"
        onScroll={(event) => { const node = event.currentTarget; follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80; }}>
        <div className="mx-auto flex max-w-3xl flex-col gap-5 py-5" role="log" aria-label="消息">
          {messages.map((message) => <Message key={message.id} message={message} onSelectRun={showRun} />)}
          {(Object.keys(GROUP_AGENTS) as GroupAgentId[]).map((agent) => deltas[agent]
            ? <div key={agent} className="space-y-1"><p className="text-xs text-muted-foreground">{GROUP_AGENTS[agent]}</p><StreamingMarkdown content={deltas[agent]} streaming /></div> : null)}
          {!ready && !connectionError ? <p role="status" className="text-sm text-muted-foreground">正在加载对话…</p> : null}
        </div>
      </div>
      <form onSubmit={submit} className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {error || connectionError ? <p role="alert" className="mb-2 text-sm text-danger">{error || connectionError}
          {!ready ? <Button type="button" variant="ghost" onClick={stream.retry}>重试</Button> : null}
        </p> : null}
        {busyAgents.length ? <ul aria-label="运行中的成员" className="mb-2 flex flex-wrap gap-2">
          {busyAgents.map((agent) => {
            const run = runs.find((item) => item.agent === agent && item.status === 'running');
            return <li key={agent}><Button type="button" variant="secondary" size="sm" disabled={!run} onClick={() => run && showRun(run.id)}>{GROUP_AGENTS[agent]} 运行中</Button></li>;
          })}
        </ul> : null}
        <div className="relative flex items-end gap-2">
          {picking ? <MentionMenu members={members} active={active} onPick={pick} /> : null}
          <Textarea ref={input} aria-label="消息" rows={3} value={draft} className="text-base md:text-sm"
            placeholder="输入消息"
            aria-haspopup="listbox"
            aria-controls={picking ? mentionListId : undefined}
            aria-activedescendant={activeMember ? mentionOptionId(activeMember) : undefined}
            onChange={(event) => { recall.current = null; changeDraft(event.target.value); trackMention(event.target.value, event.target.selectionStart); }}
            onSelect={(event) => trackMention(event.currentTarget.value, event.currentTarget.selectionStart)}
            onKeyDown={onKeyDown} />
          <Button type="submit" disabled={!ready || sending || !draft.trim()}>发送</Button>
        </div>
      </form>
    </section>
    {wide ? null : <Sheet open={runsOpen} onOpenChange={(open) => { setRunsOpen(open); if (!open) setFocus(null); }}>
      <SheetContent side="right" aria-describedby={undefined}>
        <SheetHeader><SheetTitle>运行面板</SheetTitle></SheetHeader>
        {panel}
      </SheetContent>
    </Sheet>}
  </div>;
}

function Message({ message, onSelectRun }: { message: ConversationMessage; onSelectRun: (runId: string) => void }) {
  if (message.kind === 'input') {
    return <p className="max-w-[85%] self-end rounded-lg bg-brand-subtle px-3 py-2 text-sm whitespace-pre-wrap break-words">
      {splitMentions(message.payload.text, message.payload.mentions).map((part, index) => part.agent
        ? <span key={index} className="rounded bg-surface px-1 text-brand-text">{part.text}</span> : part.text)}
    </p>;
  }
  const name = message.author === 'user' ? '' : GROUP_AGENTS[message.author];
  const runId = message.payload.runId;
  const select = (event: React.MouseEvent) => { if (!(event.target as HTMLElement).closest('a, button')) onSelectRun(runId); };
  const label = message.kind === 'handoff' ? null
    : <button type="button" aria-label={`查看 ${name} 的运行`} onClick={() => onSelectRun(runId)} className="text-xs text-muted-foreground hover:text-foreground">{name}</button>;
  return <div className={cn('cursor-pointer space-y-1')} onClick={select} role="presentation">
    {label}
    {message.kind === 'note' ? <StreamingMarkdown content={message.payload.text} /> : null}
    {message.kind === 'handoff' ? <p className="text-sm whitespace-pre-wrap break-words">
      <button type="button" aria-label={`查看 ${name} 的运行`} onClick={() => onSelectRun(runId)} className="text-muted-foreground hover:text-foreground">{name}</button>{' '}
      <span className="text-brand-text">@{GROUP_AGENTS[message.payload.target]}</span> {message.payload.text}
    </p> : null}
    {message.kind === 'artifact' ? <article className="space-y-2">
      {message.payload.description ? <StreamingMarkdown content={message.payload.description} /> : null}
      <Attachment message={message} path={message.payload.path} index={0} />
    </article> : null}
  </div>;
}

function Attachment({ message, path, index }: { message: ConversationMessage; path: string; index: number }) {
  const url = api.conversationFile(message.conversationId, message.id, index);
  const name = path.split('/').at(-1) || path;
  return /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name)
    ? <MarkdownImage src={url} alt={name} />
    : <a className="block w-fit break-all text-sm text-brand underline" href={url} download={name}>{name}</a>;
}
