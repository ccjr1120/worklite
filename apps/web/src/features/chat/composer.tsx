import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AtSign, Send } from 'lucide-react';
import type { GroupAgentId } from '@worklite/contracts';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { readChatDraft, writeChatDraft } from './draft-storage';
import { readInputHistory, recordInputHistory } from './input-history';
import { findMentionQuery, insertMention, matchingMembers, mentionsIn, type MentionQuery } from './mention';
import { MentionMenu, mentionListId, mentionOptionId } from './mention-menu';
import { conversationsKey, errorText } from './use-conversation-stream';

type Props = {
  id: string | undefined;
  ready: boolean;
  /** Shown above the input: the connection or request error and the busy members. */
  top: ReactNode;
  onError: (text: string) => void;
  /** A first message creates the group; the page then moves into it. */
  onCreated: (id: string) => Promise<void>;
  onSent: () => void;
};

/** The message input of a group: @ menu, input history, per-group draft and send. */
export function Composer({ id, ready, top, onError, onCreated, onSent }: Props) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(() => readChatDraft(id ?? null) ?? '');
  const [sending, setSending] = useState(false);
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const recall = useRef<{ items: string[]; cursor: number; draft: string }>(null);
  const members = mention ? matchingMembers(mention.query) : [];
  const picking = mention !== null && members.length > 0;
  const activeMember = picking ? members[active] : undefined;

  useEffect(() => {
    if (caret.current === null || !input.current) return;
    input.current.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [draft]);

  // Grows from one line up to the CSS max height, then scrolls.
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${node.scrollHeight + node.offsetHeight - node.clientHeight}px`;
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

  /** Types an `@` at the caret, after a space when a word precedes it, so the menu opens. */
  function openMentions() {
    const at = input.current?.selectionStart ?? draft.length;
    const lead = at > 0 && !/\s/.test(draft[at - 1]) ? ' ' : '';
    const text = `${draft.slice(0, at)}${lead}@${draft.slice(at)}`;
    caret.current = at + lead.length + 1;
    recall.current = null;
    changeDraft(text);
    trackMention(text, caret.current);
    input.current?.focus();
  }

  function moveRecall(direction: number) {
    const history = recall.current ?? { items: readInputHistory(), cursor: -1, draft };
    history.cursor = Math.min(history.items.length - 1, Math.max(-1, history.cursor + direction));
    recall.current = history;
    changeDraft(history.items[history.cursor] ?? history.draft);
  }

  async function send(text: string) {
    if (!text.trim() || sending) return;
    setSending(true);
    onError('');
    try {
      const target = id ?? (await api.createConversation()).id;
      await api.sendMessage(target, text, mentionsIn(text));
      recordInputHistory(text);
      recall.current = null;
      changeDraft('');
      setMention(null);
      onSent();
      if (!id) {
        void queryClient.invalidateQueries({ queryKey: conversationsKey });
        await onCreated(target);
      }
    } catch (cause) {
      onError(errorText(cause));
    }
    setSending(false);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send(draft);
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

  return <form onSubmit={submit} className="shrink-0 border-t border-border bg-surface px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
    <div className="mx-auto w-full max-w-3xl">
      {top}
      <div className="relative flex items-end gap-2">
        {picking ? <MentionMenu members={members} active={active} onPick={pick} /> : null}
        <Button type="button" variant="ghost" size="icon" aria-label="提及成员" onMouseDown={(event) => event.preventDefault()} onClick={openMentions}><AtSign /></Button>
        <Textarea ref={input} aria-label="消息" rows={1} value={draft} placeholder="输入消息"
          className="max-h-36 min-h-10 flex-1 resize-none py-2 text-base md:text-sm"
          aria-haspopup="listbox"
          aria-controls={picking ? mentionListId : undefined}
          aria-activedescendant={activeMember ? mentionOptionId(activeMember) : undefined}
          onChange={(event) => { recall.current = null; changeDraft(event.target.value); trackMention(event.target.value, event.target.selectionStart); }}
          onSelect={(event) => trackMention(event.currentTarget.value, event.currentTarget.selectionStart)}
          onKeyDown={onKeyDown} />
        {draft.trim() ? <Button type="submit" size="icon" aria-label="发送" disabled={!ready || sending}><Send /></Button> : null}
      </div>
    </div>
  </form>;
}
