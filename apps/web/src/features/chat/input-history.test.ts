import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INPUT_HISTORY_LIMIT, readInputHistory, recordInputHistory } from './input-history';

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('input history', () => {
  it('stores messages newest first and reads them back', () => {
    recordInputHistory('first');
    expect(recordInputHistory('second')).toEqual(['second', 'first']);
    expect(readInputHistory()).toEqual(['second', 'first']);
  });

  it('ignores blank text and adjacent duplicates but keeps older repeats', () => {
    recordInputHistory('a');
    recordInputHistory('   ');
    recordInputHistory('a');
    recordInputHistory('b');
    expect(recordInputHistory('a')).toEqual(['a', 'b', 'a']);
  });

  it('keeps only the newest entries up to the limit', () => {
    for (let i = 0; i < INPUT_HISTORY_LIMIT + 5; i += 1) recordInputHistory(`m${i}`);
    const entries = readInputHistory();
    expect(entries).toHaveLength(INPUT_HISTORY_LIMIT);
    expect(entries[0]).toBe(`m${INPUT_HISTORY_LIMIT + 4}`);
  });

  it('treats malformed storage as empty', () => {
    window.localStorage.setItem('worklite.chat.input-history', '{oops');
    expect(readInputHistory()).toEqual([]);
    window.localStorage.setItem('worklite.chat.input-history', '{"a":1}');
    expect(readInputHistory()).toEqual([]);
  });

  it('still returns the in-memory result when storage rejects writes', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect(recordInputHistory('x')).toEqual(['x']);
  });
});
