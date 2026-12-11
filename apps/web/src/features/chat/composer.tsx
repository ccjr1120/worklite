import { messageClipboardType } from './message-copy';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type FormEvent, type Ref, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AtSign, Mic, Send } from 'lucide-react';
import type { ConversationQuote, GroupAgentId, QueuedConversationMessage } from '@worklite/contracts';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { readChatDraft, writeChatDraft } from './draft-storage';
import { readInputHistory, recordInputHistory } from './input-history';
import { findMentionQuery, insertMention, matchingMembers, replaceRange, type ChatDraft, type MentionQuery } from './mention';
import { MentionMenu, mentionListId, mentionOptionId } from './mention-menu';
import { RESUME_LIMIT, findSlashQuery, matchingCommands, type SlashCommand } from './slash-command';
import { SlashMenu, slashListId, slashOptionId, type SlashItem } from './slash-menu';
import { VoiceRecordingOverlay } from './voice-recording-overlay';
import { useVoiceInput } from './use-voice-input';
import { formatListTime } from './time';
import { conversationsKey, errorText } from './use-conversation-stream';

export type ComposerHandle = { quoteMessage: (quote: ConversationQuote) => void; mentionMember: (agent: GroupAgentId) => void };

type Props = {
  ref: Ref<ComposerHandle>;
  wide: boolean;
  id: string | undefined;
  ready: boolean;
  /** Messages waiting behind a running member; Esc withdraws the newest. */
  queued: QueuedConversationMessage[];
  /** Shown above the input: the connection or request error and the busy members. */
  top: ReactNode;
  onError: (text: string) => void;
  /** A first message creates the group; the page then moves into it. */
  onCreated: (id: string) => Promise<void>;
  onSent: () => void;
  /** `/resume` picked a group: the page moves into it. */
  onSwitch: (id: string) => Promise<void>;
  /** Focus the input once, when the group opens. */
  focusInput: boolean;
};

/** The message input of a group: @ menu typed in the input, input history, per-group draft and send. */
export function Composer({ ref, wide, id, ready, queued, top, onError, onCreated, onSent, onSwitch, focusInput }: Props) {
  const queryClient = useQueryClient();
  const [entry, setDraft] = useState(() => readChatDraft(id ?? null) ?? { text: '', positions: [] });
  const draft = entry.text;
  const latest = useRef(entry);
  const selection = useRef<{ start: number; end: number } | null>(null);
  const [quote, setQuote] = useState<ConversationQuote>();
  const [sending, setSending] = useState(false);
  const [mention, setMention] = useState<(MentionQuery & { selectionStart?: number }) | null>(null);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const recall = useRef<{ items: ChatDraft[]; cursor: number; draft: ChatDraft }>(null);
  const members = mention ? matchingMembers(mention.query) : [];
  const picking = mention !== null && members.length > 0;
  const activeMember = picking ? members[active] : undefined;
  const [resuming, setResuming] = useState(false);
  const slashQuery = findSlashQuery(draft);
  const commands = slashQuery === null ? [] : matchingCommands(slashQuery);
  const recent = useQuery({ queryKey: conversationsKey, queryFn: api.conversations, enabled: resuming });
  const groups = (recent.data ?? []).slice(0, RESUME_LIMIT);
  const slashItems: SlashItem[] = resuming
    ? groups.map((item) => ({ key: item.id, label: item.title || '新群聊', detail: formatListTime(item.lastMessage?.createdAt ?? item.updatedAt) }))
    : commands.map((command) => ({ key: command.id, label: `/${command.id}`, detail: command.description }));
  const slashing = !picking && slashItems.length > 0 && (resuming || commands.length > 0);
  const slashActive = slashing ? slashItems[Math.min(active, slashItems.length - 1)] : undefined;

  useEffect(() => {
    if (focusInput) input.current?.focus();
  }, [focusInput]);

  useLayoutEffect(() => {
    if (caret.current === null || !input.current) return;
    input.current.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [entry]);

  // Grows from one line up to the CSS max height, then scrolls.
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${node.scrollHeight + node.offsetHeight - node.clientHeight}px`;
  }, [draft]);

  useEffect(() => {
    const node = input.current;
    if (!node) return;
    const capture = () => { selection.current = { start: node.selectionStart, end: node.selectionEnd }; };
    node.addEventListener('beforeinput', capture);
    return () => node.removeEventListener('beforeinput', capture);
  }, []);

  function changeDraft(next: ChatDraft) {
    latest.current = next;
    setDraft(next);
    setMention(null);
    if (findSlashQuery(next.text) === null) setResuming(false);
    writeChatDraft(id ?? null, next);
  }

  function editText(node: HTMLTextAreaElement, inputType: string) {
    const text = node.value;
    const after = node.selectionStart;
    const before = selection.current;
    selection.current = null;
    recall.current = null;
    // Anchor the edit to the caret so identical adjacent tags retain their own identity.
    const end = draft.length - (text.length - after);
    const start = Math.min(before?.start ?? (inputType.startsWith('delete') ? after : end), end, after);
    const next = start >= 0 && draft.slice(0, start) === text.slice(0, start) && draft.slice(end) === text.slice(after)
      ? replaceRange(entry, start, end, text.slice(start, after))
      : { text, positions: [] };
    changeDraft(next);
    const query = findMentionQuery(text, after);
    if (query && (mention?.start === query.start || (query.start === start && text.slice(start, after) === '@'))) {
      setActive(0);
      setMention(query);
    }
  }

  async function showSent(target: string) {
    onSent();
    if (!id) {
      void queryClient.invalidateQueries({ queryKey: conversationsKey });
      await onCreated(target);
    }
  }

  const hold = useRef<{ pointerId: number; startY: number } | null>(null);
  const [cancelling, setCancelling] = useState<boolean | null>(null);
  const voice = useVoiceInput(id, async (target) => {
    if (!id) writeChatDraft(target, latest.current);
    await showSent(target);
  });
  const voiceBusy = voice.status !== 'idle';
  const recording = voice.status === 'recording';
  const recorded = voice.status === 'recorded';

  function releaseHold(event: React.PointerEvent<HTMLElement>, cancelled: boolean) {
    const gesture = hold.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    hold.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (cancelled || gesture.startY - event.clientY >= 64) voice.discard();
    else voice.stopAndSend();
    setCancelling(null);
  }

  function inputRange(): MentionQuery | null {
    const node = input.current;
    return node && { start: node.selectionStart, end: node.selectionEnd, query: '' };
  }

  function pick(agent: GroupAgentId, range = mention) {
    if (!range) return;
    const previous = range.start - 1;
    if (range.start === range.end && draft[previous] === '@'
      && !entry.positions.some((position) => position.start === previous)) {
      range = { ...range, start: previous };
    }
    const next = insertMention(draft, range, agent);
    caret.current = next.caret;
    recall.current = null;
    const picked = replaceRange(entry, range.start, range.end, next.text.slice(range.start, next.caret));
    picked.positions.push({ agent, start: range.start });
    picked.positions.sort((left, right) => left.start - right.start);
    changeDraft(picked);
    input.current?.focus();
  }

  useImperativeHandle(ref, () => ({
    quoteMessage(message) {
      setQuote(message);
      input.current?.focus();
    },
    mentionMember(agent) { pick(agent, inputRange()); },
  }));

  async function runCommand(command: SlashCommand) {
    changeDraft({ text: '', positions: [] });
    setActive(0);
    if (command === 'resume') { setResuming(true); void queryClient.invalidateQueries({ queryKey: conversationsKey }); return; }
    onError('');
    try {
      const created = await api.createConversation();
      await queryClient.invalidateQueries({ queryKey: conversationsKey });
      await onCreated(created.id);
    } catch (cause) {
      onError(errorText(cause));
    }
  }

  async function pickSlash(key: string) {
    if (!resuming) { await runCommand(key as SlashCommand); return; }
    setResuming(false);
    if (key !== id) await onSwitch(key);
  }

  function moveRecall(direction: number) {
    const history = recall.current ?? { items: readInputHistory(), cursor: -1, draft: entry };
    const cursor = Math.min(history.items.length - 1, Math.max(-1, history.cursor + direction));
    recall.current = { ...history, cursor };
    changeDraft(history.items[cursor] ?? history.draft);
  }

  async function send(text: string) {
    if (!text.trim() || sending || voiceBusy) return;
    setSending(true);
    onError('');
    try {
      const target = id ?? (await api.createConversation()).id;
      const recipients = [...new Set(entry.positions.map((position) => position.agent))];
      await api.sendMessage(target, { text, mentions: recipients, mentionPositions: entry.positions, quote: quote && { messageId: quote.messageId } });
      setQuote((current) => current === quote ? undefined : current);
      recordInputHistory(entry);
      recall.current = null;
      changeDraft({ text: '', positions: [] });
      setMention(null);
      await showSent(target);
    } catch (cause) {
      onError(errorText(cause));
    }
    setSending(false);
  }

  async function withdrawNewest() {
    const newest = queued.at(-1);
    if (!id || !newest) return;
    onError('');
    try { await api.withdrawQueued(id, newest.agent, newest.id); }
    catch (cause) { onError(errorText(cause)); }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send(draft);
  }

  function onPaste(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    if (!event.clipboardData.types.includes('text/plain')) return;
    const text = event.clipboardData.getData('text/plain');
    const normalized = event.clipboardData.types.includes(messageClipboardType) ? text : text.replace(/\r\n?/g, '\n')
      .replace(/^(?=\s*\n)\s+$|\n\s*$/, '')
      .replace(/^(?:[^\S\n]*\n)+/, '')
      .replace(/\n(?:[^\S\n]*\n){2,}/g, '\n\n');
    event.preventDefault();
    const node = event.currentTarget;
    const next = replaceRange(entry, node.selectionStart, node.selectionEnd, normalized);
    const position = node.selectionStart + normalized.length;
    recall.current = null;
    changeDraft(next);
    if (next.text === draft) node.setSelectionRange(position, position);
    else caret.current = position;
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (slashing) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setActive((current) => (Math.min(current, slashItems.length - 1) + (event.key === 'ArrowDown' ? 1 : -1) + slashItems.length) % slashItems.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        void pickSlash((slashActive ?? slashItems[0]).key);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        if (resuming) setResuming(false); else changeDraft({ text: '', positions: [] });
        return;
      }
    }
    if (resuming && event.key === 'Escape') { setResuming(false); return; }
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
    if (event.key === 'Escape' && queued.length) {
      event.preventDefault();
      void withdrawNewest();
      return;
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

  return <form onSubmit={submit} className="shrink-0 border-t border-border bg-surface px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
    <div className="w-full">
      {top}
      {quote && <div className="mb-1 flex items-center gap-2 text-sm text-muted-foreground">
        <span className="flex-1 truncate">正在引用：{quote.author}：{quote.text}</span>
        <Button type="button" size="compact" variant="ghost" aria-label="取消引用" onClick={() => setQuote(undefined)}>取消</Button>
      </div>}
      {!wide && (recording || recorded) ? <VoiceRecordingOverlay {...voice.meter} cancelling={cancelling === true} /> : voiceBusy ? <p role="status" className="mb-1 text-sm text-body">
        {recorded ? '录音已结束，可以发送或取消。' : recording ? '录音中…' : voice.status === 'sending' ? '发送中…' : voice.status === 'requesting' ? '正在请求麦克风权限…' : '转写中…'}
      </p> : null}
      {voice.error ? <div className="mb-1 flex items-center gap-2">
        <p role="alert" className="text-sm text-danger">{voice.error}</p>
        {voice.canRetry ? <Button type="button" variant="secondary" size="compact" disabled={!ready || sending} onClick={voice.retry}>重试</Button> : null}
      </div> : null}
      <div className="relative flex items-end gap-2">
        {slashing ? <SlashMenu label={resuming ? '最近群聊' : '命令'} items={slashItems} active={Math.min(active, slashItems.length - 1)} onPick={(key) => void pickSlash(key)} /> : null}
        {picking ? <MentionMenu members={members} active={active} onPick={pick} /> : null}
        {!wide ? <Button type="button" size="icon" variant="ghost" aria-label="@助手" aria-haspopup="listbox"
          aria-expanded={picking} aria-controls={picking ? mentionListId : undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            const range = inputRange();
            input.current?.focus();
            setActive(0);
            setMention(range && mention?.selectionStart === undefined
              ? { ...range, selectionStart: range.start } : null);
          }}><AtSign /></Button> : null}
        <Textarea ref={input} aria-label="消息" rows={1} value={draft} placeholder="输入消息"
          className="max-h-36 min-h-10 min-w-0 flex-1 resize-none py-2 text-base md:text-sm"
          aria-haspopup="listbox"
          aria-controls={slashing ? slashListId : picking ? mentionListId : undefined}
          aria-activedescendant={slashActive ? slashOptionId(slashActive.key) : activeMember ? mentionOptionId(activeMember) : undefined}
          onPaste={onPaste}
          onChange={(event) => editText(event.currentTarget, (event.nativeEvent as InputEvent).inputType ?? '')}
          onSelect={(event) => {
            const node = event.currentTarget;
            if (mention && (node.selectionStart !== (mention.selectionStart ?? mention.end) || node.selectionEnd !== mention.end)) setMention(null);
          }}
          onKeyDown={onKeyDown} />
        {wide && (recording || recorded) ? <Button type="button" variant="ghost" onClick={voice.discard}>取消</Button> : null}
        <Button type="button" size="icon" variant={recording ? 'destructive' : 'ghost'}
          className={wide ? undefined : 'touch-none select-none'}
          aria-label={!wide ? '按住说话' : recording || recorded ? '发送语音' : '开始录音'}
          disabled={cancelling === null && (!ready || sending || (voiceBusy && !recording && !recorded))}
          onContextMenu={(event) => { if (!wide) event.preventDefault(); }}
          onPointerDown={(event) => {
            if (wide || voiceBusy || hold.current || !event.isPrimary || event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            hold.current = { pointerId: event.pointerId, startY: event.clientY };
            setCancelling(false);
            void voice.start(true);
          }}
          onPointerMove={(event) => {
            if (hold.current?.pointerId === event.pointerId) setCancelling(hold.current.startY - event.clientY >= 64);
          }}
          onPointerUp={(event) => releaseHold(event, false)}
          onPointerCancel={(event) => releaseHold(event, true)}
          onLostPointerCapture={(event) => releaseHold(event, true)}
          onClick={() => { if (wide) { if (recording || recorded) voice.stopAndSend(); else void voice.start(false); } }}>
          {wide && (recording || recorded) ? <Send /> : <Mic />}
        </Button>
        {draft.trim() ? <Button type="submit" size="icon" aria-label="发送" disabled={!ready || sending || voiceBusy}><Send /></Button> : null}
      </div>
    </div>
  </form>;
}
