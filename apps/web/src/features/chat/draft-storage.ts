import { isChatDraft, type ChatDraft } from './mention';

// A chat draft has to survive leaving the Chat route and reloading the app, so it lives in
// localStorage instead of component state. Drafts are keyed per conversation; the composer
// that has not created a conversation yet uses a reserved key until the server returns its id.
const DRAFT_STORAGE_PREFIX = 'worklite.chat.draft.';

// Real ids and the new-conversation slot get different namespaces so a server id can
// never collide with the reserved slot.
function draftStorageKey(conversationId: string | null): string {
  return `${DRAFT_STORAGE_PREFIX}${conversationId === null ? 'new' : `conversation.${conversationId}`}`;
}

export function readChatDraft(conversationId: string | null): ChatDraft | null {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(draftStorageKey(conversationId)) ?? 'null');
    return isChatDraft(value) ? value : null;
  } catch {
    return null;
  }
}

export function writeChatDraft(conversationId: string | null, draft: ChatDraft): void {
  try {
    if (draft.text) window.localStorage.setItem(draftStorageKey(conversationId), JSON.stringify(draft));
    else window.localStorage.removeItem(draftStorageKey(conversationId));
  } catch {
    // Private mode or a full quota keeps the in-memory draft working for this session.
  }
}

/** The server created a conversation from the new-conversation composer: retire its draft. */
export function clearNewConversationDraft(): void {
  writeChatDraft(null, { text: '', positions: [] });
}
