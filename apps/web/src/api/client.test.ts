import { describe, expect, it, vi } from 'vitest';
import { api, apiRequest } from './client';

describe('apiRequest', () => {
  it('returns undefined for a successful 204 response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));

    await expect(apiRequest('/api/example', { method: 'DELETE' })).resolves.toBeUndefined();
  });

  it('preserves a structured API error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: 'Unable to save' }), { status: 400 })));

    await expect(apiRequest('/api/example')).rejects.toMatchObject({ status: 400, message: 'Unable to save' });
  });
});

describe('conversation client', () => {
  it('sends text and mentions on the selected conversation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    await api.sendMessage('conv_abc', 'hello', ['coder']);
    expect(fetchMock).toHaveBeenCalledWith('/api/conversations/conv_abc/messages',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ text: 'hello', mentions: ['coder'] }) }));
  });
});
