import { GROUP_AGENTS, type GroupAgentId } from '@worklite/contracts';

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

/** Members whose tag stands as a word in the text. The server validates these IDs and does not parse the text itself. */
export function mentionsIn(text: string): GroupAgentId[] {
  return memberIds.filter((agent) => new RegExp(`(?:^|\\s)@${GROUP_AGENTS[agent]}(?=\\s|$)`).test(text));
}

/** Splits a user message into plain text and the tags of the members it mentions. */
export function splitMentions(text: string, mentions: readonly GroupAgentId[]): Array<{ text: string; agent?: GroupAgentId }> {
  const tags = new Map<string, GroupAgentId>(mentions.map((agent) => [`@${GROUP_AGENTS[agent]}`, agent]));
  if (!tags.size) return [{ text }];
  const pattern = new RegExp(`(${[...tags.keys()].map((tag) => tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`);
  return text.split(pattern).filter(Boolean).map((part) => ({ text: part, agent: tags.get(part) }));
}
