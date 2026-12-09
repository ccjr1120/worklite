import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConversationMessage, ConversationStreamEvent } from '@worklite/contracts';
import { api } from '@/api/client';
import { ChatWorkspace } from './index';

vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({ useSearch: () => ({ conversation: 'conv_web' }), useNavigate: () => vi.fn() }),
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

class MockEventSource {
  static readonly instances: MockEventSource[] = [];
  onmessage?: (event: { data: string }) => void;
  close = vi.fn();
  constructor(readonly url: string) { MockEventSource.instances.push(this); }
  emit(event: ConversationStreamEvent) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  MockEventSource.instances.length = 0;
});

it('replays messages and renders a member reply with its author and attachment', async () => {
  vi.stubGlobal('EventSource', MockEventSource);
  const conversation = { id: 'conv_web', title: 'Plan', channel: 'web' as const, busyAgents: [], createdAt: '', updatedAt: '' };
  const base = { conversationId: conversation.id, createdAt: '' };
  const runId = 'run_1';
  const initial: ConversationMessage = { ...base, id: 'msg_1', sequence: 1, author: 'user', kind: 'input', payload: { text: 'Prepare a report', mentions: [] } };
  const note: ConversationMessage = { ...base, id: 'msg_2', sequence: 2, author: 'coder', kind: 'note', payload: { text: 'Report ready.', runId } };
  const result: ConversationMessage = { ...base, id: 'msg_3', sequence: 3, author: 'coder', kind: 'artifact', payload: { path: '/tmp/report.pdf', runId } };
  vi.spyOn(api, 'conversations').mockResolvedValue([conversation]);
  vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [initial], queuedMessages: [] });

  render(<QueryClientProvider client={new QueryClient()}><ChatWorkspace /></QueryClientProvider>);
  expect(await screen.findByText('Prepare a report')).toBeVisible();
  const stream = MockEventSource.instances.at(-1);
  expect(stream?.url).toBe('/api/conversations/conv_web/events?after=1');

  act(() => {
    stream?.emit({ type: 'message', message: initial });
    stream?.emit({ type: 'message', message: note });
    stream?.emit({ type: 'message', message: result });
  });
  expect(screen.getAllByText('Prepare a report')).toHaveLength(1);
  expect(screen.getByText('Report ready.')).toBeVisible();
  expect(screen.getAllByText('代码助手')).toHaveLength(2);
  expect(screen.getByRole('link', { name: 'report.pdf' })).toHaveAttribute('href', '/api/conversations/conv_web/messages/msg_3/files/0');
});
