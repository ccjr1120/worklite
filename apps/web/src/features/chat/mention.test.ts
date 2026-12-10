import { expect, it } from 'vitest';
import { findMentionQuery, insertMention, matchingMembers, mentionsIn, splitMentions } from './mention';

it('opens only for an @ word at the start or after whitespace', () => {
  expect(findMentionQuery('@', 1)).toEqual({ start: 0, end: 1, query: '' });
  expect(findMentionQuery('hi @代', 5)).toEqual({ start: 3, end: 5, query: '代' });
  expect(findMentionQuery('mail a@b', 8)).toBeNull();
  expect(findMentionQuery('@代码助手 done', 10)).toBeNull();
});

it('replaces the typed word with a tag and derives the mentions from the tags in the text', () => {
  const next = insertMention('hi @代 x', { start: 3, end: 5, query: '代' }, 'coder');
  expect(next).toEqual({ text: 'hi @代码助手  x', caret: 9 });
  expect(mentionsIn('@代码助手 @小程序助手 go')).toEqual(['coder', 'miniprogram']);
  expect(mentionsIn('x@代码助手 go')).toEqual([]);
});

it('splits a user message into text and tags', () => {
  expect(splitMentions('@Chat 你好', ['chat'])).toEqual([{ text: '@Chat', agent: 'chat' }, { text: ' 你好', agent: undefined }]);
  expect(splitMentions('plain', [])).toEqual([{ text: 'plain' }]);
});

it('never offers Fast Router: it dispatches messages and cannot be mentioned', () => {
  expect(matchingMembers('')).toEqual(['chat', 'coder', 'miniprogram']);
  expect(matchingMembers('Fast')).toEqual([]);
  expect(mentionsIn('@Fast Router hi')).toEqual([]);
});
