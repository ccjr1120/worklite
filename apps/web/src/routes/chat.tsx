import { createFileRoute } from '@tanstack/react-router';
import { ChatWorkspace } from '@/features/chat';

type ChatSearch = { view?: 'channels' | 'info'; conversation?: string };

export const Route = createFileRoute('/chat')({
  validateSearch: (search: Record<string, unknown>): ChatSearch => {
    const conversation = typeof search.conversation === 'string' && search.conversation ? search.conversation : undefined;
    return {
      // The info page belongs to a group.
      view: search.view === 'channels' || (search.view === 'info' && conversation) ? search.view : undefined,
      conversation,
    };
  },
  component: ChatWorkspace,
});
