// Opening "Group Chat" from the navigation resumes the group the user was last in. The
// record lives in localStorage so it survives leaving the Chat route and reloading the app.
const LAST_CONVERSATION_KEY = 'worklite.chat.last-conversation';

/** The last opened group id, or `null` when none was recorded or storage is unavailable. */
export function readLastConversation(): string | null {
  try {
    return window.localStorage.getItem(LAST_CONVERSATION_KEY) || null;
  } catch {
    return null;
  }
}

export function writeLastConversation(id: string): void {
  try {
    window.localStorage.setItem(LAST_CONVERSATION_KEY, id);
  } catch {
    // Private mode or a full quota only loses the resume shortcut.
  }
}

/** The group no longer exists (or is not reachable): drop the record if it still points at it. */
export function clearLastConversation(id: string): void {
  try {
    if (window.localStorage.getItem(LAST_CONVERSATION_KEY) === id) window.localStorage.removeItem(LAST_CONVERSATION_KEY);
  } catch {
    // Nothing to clean up when storage is unavailable.
  }
}

/** Search params for opening the Chat route: the last group when recorded, else the default view. */
export function chatEntrySearch(): { conversation?: string } {
  const id = readLastConversation();
  return id ? { conversation: id } : {};
}
