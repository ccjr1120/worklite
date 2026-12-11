import { isChatDraft, type ChatDraft } from './mention';

// Up/Down recall in the composer walks the messages the user has sent. The list is independent of
// any conversation, so it lives in localStorage and survives /clear, switching conversations and
// reloading the app. Entries are ordered newest first.
const INPUT_HISTORY_KEY = 'worklite.chat.input-history';
export const INPUT_HISTORY_LIMIT = 500;

/** Returns the stored history, or an empty list when storage is unavailable or holds something else. */
export function readInputHistory(): ChatDraft[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(INPUT_HISTORY_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isChatDraft).slice(0, INPUT_HISTORY_LIMIT) : [];
  } catch {
    return [];
  }
}

/**
 * Records a sent message at the front of the stored history and returns the new list.
 * Blank text is ignored and a message equal to the latest entry is not repeated.
 */
export function recordInputHistory(draft: ChatDraft): ChatDraft[] {
  const entries = readInputHistory();
  if (!draft.text.trim() || JSON.stringify(entries[0]) === JSON.stringify(draft)) return entries;
  const next = [draft, ...entries].slice(0, INPUT_HISTORY_LIMIT);
  try {
    window.localStorage.setItem(INPUT_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Private mode or a full quota keeps the in-memory history working for this session.
  }
  return next;
}
