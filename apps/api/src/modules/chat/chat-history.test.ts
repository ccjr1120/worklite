import type { LoopMessage } from '@worklite/agent-runtime';
import { describe, expect, it } from 'vitest';
import { HISTORY_MAX_CHARS, HISTORY_MIN_TURNS, HISTORY_STEP_TURNS, historyWindow, turnHistory } from './chat-history';

const turns = (count: number, size = 10): LoopMessage[] => Array.from({ length: count }, (_, index) =>
  turnHistory(`问题 ${index}`, [], `回答 ${index} ${'x'.repeat(size)}`)).flat();
const firstInput = (messages: LoopMessage[]) => messages[0]?.content;

describe('historyWindow', () => {
  it('keeps short conversations whole', () => {
    const all = turns(HISTORY_MIN_TURNS);
    expect(historyWindow(all)).toEqual(all);
  });

  it('moves the window start in steps so the cached prefix stays stable', () => {
    const starts = Array.from({ length: HISTORY_STEP_TURNS * 2 }, (_, extra) =>
      firstInput(historyWindow(turns(HISTORY_MIN_TURNS + extra))));
    expect(new Set(starts).size).toBe(2);
    expect(starts[0]).toBe('问题 0');
    expect(starts[HISTORY_STEP_TURNS]).toBe(`问题 ${HISTORY_STEP_TURNS}`);
  });

  it('caps history size and starts at a user input', () => {
    const window = historyWindow(turns(HISTORY_MIN_TURNS, HISTORY_MAX_CHARS / 4));
    expect(JSON.stringify(window).length).toBeLessThan(HISTORY_MAX_CHARS + 2_000);
    expect(window[0]?.role).toBe('user');
    expect(firstInput(window)).toMatch(/^问题/);
  });
});
