import { expect, it } from 'vitest';
import { findSlashQuery, matchingCommands } from './slash-command';

it('opens only when the whole input is one slash word', () => {
  expect(findSlashQuery('/')).toBe('');
  expect(findSlashQuery('/re')).toBe('re');
  expect(findSlashQuery('hi /new')).toBeNull();
  expect(findSlashQuery('/new now')).toBeNull();
  expect(findSlashQuery('/a\nb')).toBeNull();
  expect(findSlashQuery('')).toBeNull();
});

it('matches commands by prefix', () => {
  expect(matchingCommands('').map((c) => c.id)).toEqual(['new', 'clear', 'resume']);
  expect(matchingCommands('R').map((c) => c.id)).toEqual(['resume']);
  expect(matchingCommands('cl').map((c) => c.id)).toEqual(['clear']);
  expect(matchingCommands('x')).toEqual([]);
});
