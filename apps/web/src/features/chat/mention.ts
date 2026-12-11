import { GROUP_AGENTS, type MentionPosition, type GroupAgentId } from '@worklite/contracts';

const memberIds = Object.keys(GROUP_AGENTS) as GroupAgentId[];

export type MentionQuery = { start: number; end: number; query: string };

/** The `@` word the caret is inside of, if any. A `@` only opens the picker at the start of the text or after whitespace. */
export function findMentionQuery(text: string, caret: number): MentionQuery | null {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  if (!match) return null;
  return { start: caret - match[1].length - 1, end: caret, query: match[1] };
}

export function matchingMembers(query: string): GroupAgentId[] {
  const needle = query.toLowerCase();
  return memberIds.filter((id) => GROUP_AGENTS[id].toLowerCase().includes(needle) || id.includes(needle));
}

/** Replaces the typed `@word` with the member's tag and a trailing space. */
export function insertMention(text: string, at: MentionQuery, agent: GroupAgentId): { text: string; caret: number } {
  const tag = `@${GROUP_AGENTS[agent]} `;
  return { text: text.slice(0, at.start) + tag + text.slice(at.end), caret: at.start + tag.length };
}

export type ChatDraft = { text: string; positions: MentionPosition[] };

export function isChatDraft(value: unknown): value is ChatDraft {
  if (!value || typeof value !== 'object' || !('text' in value) || typeof value.text !== 'string'
    || !('positions' in value) || !Array.isArray(value.positions)) return false;
  const text = value.text;
  let end = 0;
  return value.positions.every((item: MentionPosition) => {
    if (!item || !Object.hasOwn(GROUP_AGENTS, item.agent) || !Number.isSafeInteger(item.start) || item.start < end) return false;
    const tag = `@${GROUP_AGENTS[item.agent]}`;
    end = item.start + tag.length;
    return text.startsWith(tag, item.start);
  });
}

/** Keep untouched tags anchored to their original occurrence across a replacement. */
export function replaceRange(draft: ChatDraft, start: number, end: number, inserted: string): ChatDraft {
  const positions = draft.positions.flatMap((item) => {
    if (item.start >= end) return [{ ...item, start: item.start + inserted.length - (end - start) }];
    if (item.start + 1 + GROUP_AGENTS[item.agent].length <= start) return [item];
    return [];
  });
  return { text: draft.text.slice(0, start) + inserted + draft.text.slice(end), positions };
}

export function splitMentions(text: string, positions: readonly MentionPosition[] = []): Array<{ text: string; agent?: GroupAgentId }> {
  const parts: Array<{ text: string; agent?: GroupAgentId }> = [];
  let offset = 0;
  for (const { start, agent } of positions) {
    if (start > offset) parts.push({ text: text.slice(offset, start) });
    offset = start + 1 + GROUP_AGENTS[agent].length;
    parts.push({ text: text.slice(start, offset), agent });
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) });
  return parts;
}
