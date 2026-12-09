import { expect, it } from 'vitest';
import { formatListTime } from './time';

const now = new Date(2026, 11, 10, 15, 0);

it('shows HH:mm for today, 昨天 for yesterday, M月D日 within the year and YYYY/M/D before', () => {
  expect(formatListTime(new Date(2026, 11, 10, 9, 5).toISOString(), now)).toBe('09:05');
  expect(formatListTime(new Date(2026, 11, 9, 23, 59).toISOString(), now)).toBe('昨天');
  expect(formatListTime(new Date(2026, 2, 3, 8, 0).toISOString(), now)).toBe('3月3日');
  expect(formatListTime(new Date(2025, 11, 31, 8, 0).toISOString(), now)).toBe('2025/12/31');
});

it('counts calendar days, not 24-hour spans', () => {
  expect(formatListTime(new Date(2026, 11, 9, 0, 1).toISOString(), new Date(2026, 11, 10, 0, 0))).toBe('昨天');
  expect(formatListTime(new Date(2026, 11, 8, 23, 0).toISOString(), now)).toBe('12月8日');
});

it('returns an empty string for an invalid date', () => {
  expect(formatListTime('', now)).toBe('');
});
