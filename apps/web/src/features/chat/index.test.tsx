import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConversationMessage, ConversationStreamEvent } from '@worklite/contracts';
import { api } from '@/api/client';
import '@/i18n/config';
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

it('replays messages, answers an open question and renders the result attachment', async () => {
  vi.stubGlobal('EventSource', MockEventSource);
  const conversation = { id: 'conv_web', title: 'Plan', channel: 'web' as const, busy: false, createdAt: '', updatedAt: '' };
  const base = { conversationId: conversation.id, createdAt: '' };
  const initial: ConversationMessage = { ...base, id: 'msg_1', sequence: 1, kind: 'input', payload: { text: 'Prepare a report' } };
  const question: ConversationMessage = {
    ...base, id: 'msg_2', sequence: 2, kind: 'question',
    payload: { questionId: 'q_report', text: 'Which format?', options: ['Text', 'PDF'] },
  };
  const result: ConversationMessage = {
    ...base, id: 'msg_3', sequence: 3, kind: 'result',
    payload: { taskId: 'task', title: 'Report', status: 'completed', text: 'Report ready.', attachments: ['/tmp/report.pdf'] },
  };
  vi.spyOn(api, 'conversations').mockResolvedValue([conversation]);
  vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [initial], queuedMessages: [], openQuestions: [] });
  const answer = vi.spyOn(api, 'answerQuestion').mockResolvedValue(undefined);

  render(<QueryClientProvider client={new QueryClient()}><ChatWorkspace /></QueryClientProvider>);
  expect(await screen.findByText('Prepare a report')).toBeVisible();
  const stream = MockEventSource.instances.at(-1);
  expect(stream?.url).toBe('/api/conversations/conv_web/events?after=1');

  act(() => {
    stream?.emit({ type: 'message', message: initial });
    stream?.emit({ type: 'message', message: question });
    stream?.emit({ type: 'questions', openQuestions: ['q_report'] });
  });
  expect(screen.getAllByText('Prepare a report')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  await waitFor(() => expect(answer).toHaveBeenCalledWith('conv_web', 'q_report', 'PDF'));

  act(() => {
    stream?.emit({ type: 'questions', openQuestions: [] });
    stream?.emit({ type: 'message', message: result });
  });
  expect(screen.getByRole('button', { name: 'PDF' })).toBeDisabled();
  expect(screen.getByRole('link', { name: 'report.pdf' })).toHaveAttribute('href', '/api/conversations/conv_web/messages/msg_3/files/0');
});
