import { createFileRoute } from '@tanstack/react-router';
import { ChatWorkspace } from '@/features/chat';

type ChatSearch = { view?: 'channels'; conversation?: string };

export const Route = createFileRoute('/chat')({
  validateSearch: (search: Record<string, unknown>): ChatSearch => ({
    view: search.view === 'channels' ? 'channels' : undefined,
    conversation: typeof search.conversation === 'string' && search.conversation ? search.conversation : undefined,
  }),
  component: ChatWorkspace,
});
