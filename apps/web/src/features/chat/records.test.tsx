import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/i18n/config';
import { api } from '@/api/client';
import { ConversationRecords } from './records';

vi.mock('@/components/locale-provider', () => ({ useLocale: () => ({ locale: 'zh-CN' }) }));
vi.mock('@/features/coders/coder-run-detail', () => ({ CoderRunDialog: () => null }));
vi.mock('@/api/queries', () => ({
  useChatConversationRecordsQuery: () => ({ data: { conversation: { id: 'chat', channel: 'web' } }, isLoading: false, isError: false }),
  usePortkeyGatewayStatsQuery: () => ({ data: { attribution: { groups: [] } } }),
}));
function mount(id = 'chat') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><ConversationRecords conversationId={id} /></QueryClientProvider>);
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
beforeEach(() => {
  vi.spyOn(api, 'chatConversationRecordPage').mockResolvedValue({ items: [], nextCursor: null });
});
function toggle(label: string) {
  const details = screen.getByText(label).closest('details')!;
  details.open = !details.open;
  fireEvent(details, new Event('toggle'));
  return details;
}

describe('conversation record loading', () => {
  it('defers event fetches and JSON rendering until their sections and rows are opened', async () => {
    vi.mocked(api.chatConversationRecordPage).mockImplementation(async (_id, section) => section === 'events'
      ? { items: [{ executionId: 'chat', sequence: 1, createdAt: '2026-11-12T10:00:00Z', data: { kind: 'status', status: 'failed', error: 'hidden diagnostic' } }], nextCursor: null } as never
      : { items: [], nextCursor: null });
    mount();
    await waitFor(() => expect(api.chatConversationRecordPage).toHaveBeenCalledWith('chat', 'submissions', undefined));
    expect(api.chatConversationRecordPage).not.toHaveBeenCalledWith('chat', 'events', undefined);
    act(() => { toggle('Agent 执行事件'); });
    await screen.findByText(/#1 ·/);
    expect(screen.queryByText(/hidden diagnostic/)).toBeNull();
    act(() => { toggle(screen.getByText(/#1 ·/).textContent!); });
    expect(screen.getByText(/hidden diagnostic/)).toBeTruthy();
  });

  it('fetches the next page on scroll and offers an explicit retry after a page failure', async () => {
    let tries = 0;
    vi.mocked(api.chatConversationRecordPage).mockImplementation(async (_id, section, cursor) => {
      if (section !== 'events') return { items: [], nextCursor: null };
      if (cursor && ++tries === 1) throw new Error('offline');
      return { items: [{ executionId: 'chat', sequence: cursor ? 1 : 2, createdAt: '2026-11-12T10:00:00Z', data: { kind: 'status', status: 'failed' } }], nextCursor: cursor ? null : 'next' } as never;
    });
    mount();
    act(() => { toggle('Agent 执行事件'); });
    const first = await screen.findByText(/#2 ·/);
    const host = first.closest('details')!.parentElement!;
    Object.defineProperties(host, { scrollHeight: { value: 1000 }, clientHeight: { value: 400 }, scrollTop: { value: 590, writable: true } });
    fireEvent.scroll(host);
    await screen.findByRole('alert');
    fireEvent.scroll(host);
    expect(tries).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText(/#1 ·/);
    expect(screen.getByText(/#2 ·/)).toBeTruthy();
    expect(tries).toBe(2);
  });
  it('downloads all pages only on demand', async () => {
    vi.spyOn(api, 'chatConversation').mockResolvedValue({ conversation: { id: 'chat', channel: 'web' }, execution: null } as never);
    vi.mocked(api.chatConversationRecordPage).mockImplementation(async (_id, section, cursor) => section === 'events'
      ? { items: [{ sequence: cursor ? 1 : 2 }], nextCursor: cursor ? null : 'older' } as never
      : { items: [], nextCursor: null });
    let downloaded: Blob | undefined;
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn((blob: Blob) => { downloaded = blob; return 'blob:download'; }) });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    mount();
    expect(api.chatConversation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '下载完整记录' }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    const reader = new FileReader();
    const contents = new Promise<string>((resolve) => { reader.onload = () => resolve(String(reader.result)); });
    reader.readAsText(downloaded!);
    expect(JSON.parse(await contents).events).toEqual([{ sequence: 2 }, { sequence: 1 }]);
    expect(api.chatConversationRecordPage).toHaveBeenCalledWith('chat', 'events', 'older');
  });

});
