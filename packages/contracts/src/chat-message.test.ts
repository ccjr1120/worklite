import { describe, expect, it } from 'vitest';
import { CHAT_MESSAGE_MAX_BYTES, splitChatMessageText } from './chat-message';

describe('canonical message resource budget', () => {
  it('partitions oversized platform reports without losing Unicode, whitespace or code', () => {
    const text = '```ts\n' + '中😀\n'.repeat(20_000) + '\n```\nEnd';
    const parts = splitChatMessageText(text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join('')).toBe(text);
    expect(parts.every((part) => Buffer.byteLength(part) <= CHAT_MESSAGE_MAX_BYTES)).toBe(true);
    expect(parts.every((part) => !part.includes('\uFFFD'))).toBe(true);
  });

  it('keeps a reply larger than a transport fragment in one canonical message', () => {
    const text = '正文'.repeat(1000);
    expect(splitChatMessageText(text)).toEqual([text]);
    expect(splitChatMessageText('')).toEqual([]);
  });
});
