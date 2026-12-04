import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import type { ConversationMessage, ConversationStreamEvent } from '@worklite/contracts';
import { api } from '@/api/client';
import { MarkdownImage } from '@/components/ai/markdown-image';
import { StreamingMarkdown } from '@/components/ai/streaming-markdown';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { readInputHistory, recordInputHistory } from './input-history';
import { readChatDraft, writeChatDraft } from './draft-storage';
import { WechatConfiguration } from './wechat-configuration';

const route = getRouteApi('/chat');
const conversationsKey = ['conversations', 'web'] as const;
const taskStatus = { pending: '待执行', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消' };

export function ChatWorkspace() {
  const { view, conversation } = route.useSearch();
  const query = useQuery({ queryKey: conversationsKey, queryFn: api.conversations });
  const navigate = route.useNavigate();
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');

  async function create() {
    setCreating(true);
    setError('');
    try {
      const item = await api.createConversation();
      await queryClient.invalidateQueries({ queryKey: conversationsKey });
      await navigate({ search: { conversation: item.id } });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setCreating(false);
    }
  }

  return <div className="flex h-full min-h-0 flex-col md:flex-row">
    <aside className="flex max-h-40 shrink-0 flex-col border-b border-border md:max-h-none md:w-56 md:border-r md:border-b-0">
      <div className="flex gap-2 p-3">
        <Button type="button" size="compact" onClick={() => void create()} disabled={creating}>新建对话</Button>
        <Link to="/chat" search={{ view: 'channels' }} className="self-center rounded px-2 py-1 text-sm hover:bg-surface-subtle">微信设置</Link>
      </div>
      {error || query.error ? <p role="alert" className="px-3 text-sm text-danger">{error || errorText(query.error)}</p> : null}
      <nav aria-label="会话" className="flex flex-col gap-1 overflow-auto px-3 pb-3">
        {query.data?.map((item) => <Link key={item.id} to="/chat" search={{ conversation: item.id }}
          aria-current={item.id === conversation && !view ? 'page' : undefined}
          className={cn('truncate rounded-md px-2 py-1.5 text-sm hover:bg-surface-subtle', item.id === conversation && !view && 'bg-surface-subtle font-medium')}>
          {item.title || '新对话'}
        </Link>)}
      </nav>
    </aside>
    <div className="min-h-0 min-w-0 flex-1">
      {view === 'channels' ? <div className="h-full overflow-auto"><WechatConfiguration /></div>
        : <Conversation key={conversation ?? 'new'} id={conversation} />}
    </div>
  </div>;
}

function Conversation({ id }: { id?: string }) {
  const queryClient = useQueryClient();
  const navigate = route.useNavigate();
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [questions, setQuestions] = useState<string[]>([]);
  const [delta, setDelta] = useState('');
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(!id);
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState(() => readChatDraft(id ?? null) ?? '');
  const [error, setError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [loadingAttempt, setLoadingAttempt] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const recall = useRef<{ items: string[]; cursor: number; draft: string }>(null);

  useEffect(() => {
    if (!id) return;
    const abort = new AbortController();
    let events: EventSource | undefined;
    void api.conversation(id, abort.signal).then((detail) => {
      if (abort.signal.aborted) return;
      setMessages(detail.messages);
      setQuestions(detail.openQuestions);
      setBusy(detail.conversation.busy);
      setReady(true);
      let sequence = detail.messages.at(-1)?.sequence ?? 0;
      events = new EventSource(api.conversationEvents(id, sequence));
      events.onopen = () => { setDelta(''); setConnectionError(''); };
      events.onerror = () => setConnectionError('连接中断，正在重连…');
      events.onmessage = (event: MessageEvent<string>) => {
        const update = JSON.parse(event.data) as ConversationStreamEvent;
        switch (update.type) {
          case 'busy': setBusy(update.busy); setDelta(''); break;
          case 'delta': setDelta((text) => text + update.text); break;
          case 'questions': setQuestions(update.openQuestions); break;
          case 'message': {
            const message = update.message;
            if (message.sequence <= sequence) break;
            sequence = message.sequence;
            setMessages((current) => [...current, message]);
            if (message.kind === 'note') setDelta('');
            if (message.kind === 'input') void queryClient.invalidateQueries({ queryKey: conversationsKey });
            break;
          }
        }
      };
    }).catch((cause: unknown) => { if (!abort.signal.aborted) setConnectionError(errorText(cause)); });
    return () => { abort.abort(); events?.close(); };
  }, [id, loadingAttempt, queryClient]);

  useEffect(() => {
    if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [messages, delta]);

  function changeDraft(text: string) {
    setDraft(text);
    writeChatDraft(id ?? null, text);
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

  async function send(text: string, questionId = questions[0], clearDraft = true) {
    if (!text.trim() || sending || (busy && !questionId)) return;
    setSending(true);
    await act(async () => {
      const target = id ?? (await api.createConversation()).id;
      if (questionId) await api.answerQuestion(target, questionId, text);
      else await api.sendMessage(target, text);
      recordInputHistory(text);
      if (clearDraft) { recall.current = null; changeDraft(''); }
      follow.current = true;
      if (!id) {
        void queryClient.invalidateQueries({ queryKey: conversationsKey });
        await navigate({ search: { conversation: target } });
      }
    });
    setSending(false);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send(draft);
  }

  const latestTaskEvent = new Map<string, string>();
  for (const message of messages) {
    if (message.kind === 'progress') for (const item of message.payload.items) latestTaskEvent.set(item.id, message.id);
    if (message.kind === 'result') latestTaskEvent.set(message.payload.taskId, message.id);
  }

  return <section className="flex h-full min-h-0 flex-col" aria-label="对话">
    <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto px-4"
      onScroll={(event) => { const node = event.currentTarget; follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80; }}>
      <div className="mx-auto flex max-w-3xl flex-col gap-5 py-5" role="log" aria-label="消息">
        {messages.map((message) => <Message key={message.id} message={message}
          latestTaskEvent={latestTaskEvent} questions={questions}
          answer={(questionId, text) => { void send(text, questionId, false); }}
          cancel={(taskId) => { if (id) void act(() => api.cancelTask(id, taskId)); }} />)}
        {delta ? <StreamingMarkdown content={delta} streaming /> : null}
        {!ready && !connectionError ? <p role="status" className="text-sm text-muted-foreground">正在加载对话…</p> : null}
      </div>
    </div>
    <form onSubmit={submit} className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-4">
      {error || connectionError ? <p role="alert" className="mb-2 text-sm text-danger">{error || connectionError}
        {!ready ? <Button type="button" variant="ghost" onClick={() => setLoadingAttempt((attempt) => attempt + 1)}>重试</Button> : null}
      </p> : null}
      <div className="flex items-end gap-2">
        <Textarea aria-label={questions.length ? '回答问题' : '消息'} rows={3} value={draft}
          placeholder={questions.length ? '回答后台任务的问题' : '输入消息'}
          onChange={(event) => { recall.current = null; changeDraft(event.target.value); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (['ArrowUp', 'ArrowDown'].includes(event.key) && (!draft || recall.current)) {
              event.preventDefault();
              moveRecall(event.key === 'ArrowUp' ? 1 : -1);
              return;
            }
            if (event.key !== 'Enter' || event.shiftKey) return;
            event.preventDefault();
            void send(draft);
          }} />
        {busy && id ? <Button type="button" variant="secondary" onClick={() => void act(() => api.cancelTurn(id))}>停止</Button> : null}
        <Button type="submit" disabled={!ready || sending || !draft.trim() || (busy && questions.length === 0)}>发送</Button>
      </div>
    </form>
  </section>;
}

function Message({ message, latestTaskEvent, questions, answer, cancel }: {
  message: ConversationMessage;
  latestTaskEvent: Map<string, string>;
  questions: string[];
  answer: (id: string, text: string) => void;
  cancel: (taskId: string) => void;
}) {
  switch (message.kind) {
    case 'tool': return null;
    case 'input': return <p className="max-w-[85%] self-end rounded-lg bg-brand-subtle px-3 py-2 text-sm whitespace-pre-wrap break-words">{message.payload.text}</p>;
    case 'note': return <StreamingMarkdown content={message.payload.text} />;
    case 'question': {
      const { questionId, text, options } = message.payload;
      return <article className="space-y-2 rounded-lg border border-border p-3">
        <StreamingMarkdown content={text} />
        {options?.length ? <div className="flex flex-wrap gap-2">
          {options.map((option, index) => <Button key={index} type="button" variant="secondary" size="compact"
            disabled={!questions.includes(questionId)} onClick={() => answer(questionId, option)}>{option}</Button>)}
        </div> : null}
      </article>;
    }
    case 'progress': return message.payload.items.filter((item) => latestTaskEvent.get(item.id) === message.id).map((item) =>
      <article key={item.id} className="rounded-lg border border-border p-3 text-sm">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 break-words font-medium">{item.title}</span>
          <span className="text-muted-foreground">{taskStatus[item.status]}</span>
          {(item.status === 'running' || item.status === 'pending') && <Button type="button" variant="ghost" size="compact" onClick={() => cancel(item.id)}>取消</Button>}
        </div>
        {item.progress ? <details className="mt-2"><summary>查看进展</summary><StreamingMarkdown content={item.progress} /></details> : null}
      </article>);
    case 'result': return <article className="space-y-2 rounded-lg border border-border p-3">
      <p className="flex flex-wrap gap-2 text-sm"><strong>{message.payload.title}</strong><span className="text-muted-foreground">{taskStatus[message.payload.status]}</span></p>
      {message.payload.text ? <StreamingMarkdown content={message.payload.text} /> : null}
      {message.payload.attachments.map((path, index) => <Attachment key={index} message={message} path={path} index={index} />)}
    </article>;
    case 'artifact': return <article className="space-y-2">
      {message.payload.description ? <StreamingMarkdown content={message.payload.description} /> : null}
      <Attachment message={message} path={message.payload.path} index={0} />
    </article>;
  }
}

function Attachment({ message, path, index }: { message: ConversationMessage; path: string; index: number }) {
  const url = api.conversationFile(message.conversationId, message.id, index);
  const name = path.split('/').at(-1) || path;
  return /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name)
    ? <MarkdownImage src={url} alt={name} />
    : <a className="block w-fit break-all text-sm text-brand underline" href={url} download={name}>{name}</a>;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : '请求失败，请重试。';
}
