import { test, expect } from 'bun:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestRenderer } from '@opentui/core/testing';
import { OpenTuiTerminal } from './terminal.mjs';

async function screen(check, dimensions = {}) {
  const setup = await createTestRenderer({ width: 80, height: 24, ...dimensions });
  const ui = new OpenTuiTerminal(setup.renderer);
  const lines = []; ui.onLine = (line) => lines.push(line); ui.start();
  try { await check({ ...setup, ui, lines }); }
  finally { ui.close(); await ui.whenClosed; }
}

test('native frame keeps a fixed composer below scrollable messages', () => screen(async ({ ui, flush, captureCharFrame }) => {
  ui.print('> 你好，WorkLite'); ui.chunk('## 流式回复\n\n支持 **Markdown** 和 `code`。'); ui.finish();
  await flush(); const frame = captureCharFrame();
  expect(frame).toContain('你好，WorkLite'); expect(frame).toContain('流式回复'); expect(frame).toContain('Markdown');
  expect(frame).not.toContain('**Markdown**'); expect(frame).not.toContain('## 流式回复');
  const rows = frame.trimEnd().split('\n'); expect(rows.at(-2)).toContain('╰'); expect(rows.at(-1)).toContain('Enter 发送');
}));

test('native textarea preserves Unicode and multiline paste as one submission', () => screen(async ({ mockInput, ui, lines, flush }) => {
  await mockInput.pasteBracketedText('第一行👋\n第二行中文'); await flush(); expect(lines).toEqual([]);
  expect(ui.editor.plainText).toBe('第一行👋\n第二行中文');
  mockInput.pressEnter(); expect(lines).toEqual(['第一行👋\n第二行中文']); expect(ui.editor.plainText).toBe('');
  await mockInput.typeText('one'); mockInput.pressKey('j', { ctrl: true }); await mockInput.typeText('two\\'); mockInput.pressEnter();
  await mockInput.typeText('three'); mockInput.pressEnter(); expect(lines.at(-1)).toBe('one\ntwo\nthree');
}));

test('streaming updates leave the draft and its cursor intact', () => screen(async ({ ui, mockInput, flush, captureCharFrame }) => {
  await mockInput.typeText('中文草稿'); mockInput.pressKey('👋'); mockInput.pressArrow('left'); const cursor = ui.editor.cursorOffset;
  ui.chunk('你好'); await flush(); ui.chunk('，世界。'); await flush();
  expect(ui.editor.plainText).toBe('中文草稿👋'); expect(ui.editor.cursorOffset).toBe(cursor);
  expect(captureCharFrame()).toContain('你好，世界。'); ui.finish();
}));

test('slash menu filters commands and supports arrows, Tab and Enter', () => screen(async ({ mockInput, ui, lines, flush, captureCharFrame }) => {
  await mockInput.typeText('/res'); await flush(); expect(captureCharFrame()).toContain('/resume');
  expect(ui.select.options.map((option) => option.value)).toEqual(['/resume']);
  mockInput.pressTab(); expect(ui.editor.plainText).toBe('/resume '); expect(ui.mode).toBeNull();
  mockInput.pressEnter(); expect(lines).toEqual(['/resume ']);
  await mockInput.typeText('/'); mockInput.pressArrow('down'); mockInput.pressEnter(); expect(lines.at(-1)).toBe('/new');
}));

test('busy Enter keeps a draft; empty Escape interrupts and Ctrl+D exits', () => screen(async ({ mockInput, ui, lines }) => {
  let interrupts = 0, exits = 0; ui.onInterrupt = () => interrupts++; ui.onClose = () => exits++;
  ui.setBusy(true); await mockInput.typeText('稍后发送'); mockInput.pressEnter(); expect(lines).toEqual([]); expect(ui.editor.plainText).toBe('稍后发送');
  mockInput.pressEscape(); await delay(80); expect(interrupts).toBe(0); ui.clearDraft(); mockInput.pressEscape(); await delay(80); expect(interrupts).toBe(1);
  mockInput.pressKey('d', { ctrl: true }); expect(exits).toBe(1);
}));

test('question choices render once and selected answers use the existing channel protocol', () => screen(async ({ ui, mockInput, flush, captureCharFrame, lines }) => {
  ui.chunk('选哪个？\n1. 苹果\n2. 香蕉'); ui.finish();
  ui.showQuestion({ question: '选哪个？', options: ['苹果', '香蕉'] }, { questionShown: true }); await flush();
  const frame = captureCharFrame(); expect(frame.split('苹果').length).toBe(2); expect(frame.split('选哪个？').length).toBe(2);
  mockInput.pressArrow('down'); mockInput.pressEnter(); expect(lines).toEqual(['2']); expect(ui.mode).toBeNull();
}));

test('session picker filters titles, selects by stable id and restores drafts on Escape', () => screen(async ({ ui, mockInput }) => {
  let selected = null; ui.setText('未发送草稿');
  const page = { items: [{ id: 'one', title: '修复登录' }, { id: 'two', title: '设计 CLI' }] };
  ui.showSessions(page, { onSelect: (id) => { selected = id; } }); await mockInput.typeText('CLI');
  expect(ui.select.options.length).toBe(1); mockInput.pressEnter(); expect(selected).toBe('two');
  ui.setText('保留'); ui.showSessions(page, { onSelect() {} }); mockInput.pressEscape(); await delay(80); expect(ui.editor.plainText).toBe('保留');
}));

test('scrolling away from the bottom holds position as more tokens arrive', () => screen(async ({ ui, flush, mockInput }) => {
  ui.chunk(Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n')); await flush(); expect(ui.scroll.scrollTop).toBeGreaterThan(0);
  ui.scroll.scrollTo(0); await flush(); ui.chunk('\nmore text'); await flush(); expect(ui.scroll.scrollTop).toBe(0);
  mockInput.pressKey('\x1b[6~'); await flush(); expect(ui.scroll.scrollTop).toBeGreaterThan(0);
  mockInput.pressKey('END', { ctrl: true }); await flush(); expect(ui.scroll.scrollTop).toBeGreaterThan(20);
}));

test('short narrow terminals retain composer, menu and editable CJK text after resize', () => screen(async ({ ui, resize, mockInput, flush, captureCharFrame }) => {
  ui.chunk('长消息\n'.repeat(40)); ui.finish(); resize(38, 12); await flush();
  await mockInput.typeText('/res'); await flush(); const frame = captureCharFrame();
  expect(frame).toContain('/resume'); expect(frame).toContain('╭'); expect(frame).toContain('Enter 发送');
  expect(ui.header.height).toBe(1); expect(ui.editor.width).toBeGreaterThan(0);
}));

test('clear and repeated cleanup free native nodes and preserve input history', () => screen(async ({ ui, mockInput, flush, captureCharFrame }) => {
  await mockInput.typeText('hello'); mockInput.pressEnter(); ui.chunk('old answer'); ui.finish(); ui.clear(); await flush();
  expect(captureCharFrame()).not.toContain('old answer'); expect(captureCharFrame()).toContain('输入消息开始对话');
  mockInput.pressArrow('up'); expect(ui.editor.plainText).toBe('hello');
  ui.close(); ui.close(); await ui.whenClosed;
}));

test('fenced code uses Tree-sitter highlighting and cleanup waits for pending work', () => screen(async ({ ui, flush, captureSpans }) => {
  ui.chunk('```ts\nconst answer = 42;\n```'); ui.finish(); await flush();
  const codes = [];
  const visit = (node) => { if ('highlightingDone' in node) codes.push(node); for (const child of node.getChildren()) visit(child); };
  visit(ui.root); expect(codes.length).toBeGreaterThan(0);
  await Promise.all(codes.map((code) => code.highlightingDone)); await flush();
  expect(codes[0].getLineHighlights(0).length).toBeGreaterThan(0);
  expect(JSON.stringify(captureSpans())).toContain('const');
}));

test('completion and picker filtering work when keys arrive in one terminal packet', () => screen(async ({ ui, mockInput, lines }) => {
  mockInput.pressKey('/hel\t\r'); expect(lines).toEqual(['/help ']);
  let selected;
  ui.showSessions({ items: [{ id: 'one', title: '登录' }, { id: 'two', title: 'CLI' }] }, { onSelect: (id) => { selected = id; } });
  mockInput.pressKey('CLI\r'); expect(selected).toBe('two');
}));

test('cancelling a pending question removes stale choices', () => screen(async ({ ui, mockInput, lines }) => {
  ui.showQuestion({ question: '继续？', options: ['确认'] }); ui.clearQuestion();
  expect(ui.mode).toBeNull(); mockInput.pressEnter(); expect(lines).toEqual([]);
}));
