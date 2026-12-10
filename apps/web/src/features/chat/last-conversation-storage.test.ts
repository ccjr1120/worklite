import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chatEntrySearch, clearLastConversation, readLastConversation, writeLastConversation } from './last-conversation-storage';

beforeEach(() => window.localStorage.clear());
afterEach(() => vi.restoreAllMocks());

it('defaults to the standard view when nothing was recorded', () => {
  expect(readLastConversation()).toBeNull();
  expect(chatEntrySearch()).toEqual({});
});

it('resumes the recorded group', () => {
  writeLastConversation('conv_a');
  writeLastConversation('conv_b');
  expect(chatEntrySearch()).toEqual({ conversation: 'conv_b' });
});

it('clears only a record that still points at the missing group', () => {
  writeLastConversation('conv_b');
  clearLastConversation('conv_a');
  expect(readLastConversation()).toBe('conv_b');
  clearLastConversation('conv_b');
  expect(readLastConversation()).toBeNull();
});

it('tolerates unavailable storage', () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  expect(readLastConversation()).toBeNull();
  expect(() => writeLastConversation('conv_a')).not.toThrow();
  expect(() => clearLastConversation('conv_a')).not.toThrow();
});
