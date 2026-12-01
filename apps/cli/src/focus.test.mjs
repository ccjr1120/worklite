import { test, expect } from 'bun:test';
import { createTestRenderer } from '@opentui/core/testing';
import { OpenTuiTerminal } from './terminal.mjs';

async function screen(check, width = 160) {
  const setup = await createTestRenderer({ width, height: 30, exitOnCtrlC: false });
  const ui = new OpenTuiTerminal(setup.renderer, { env: { TERM: 'xterm-256color' }, output: { isTTY: true } });
  ui.start();
  try { await check({ ...setup, ui }); }
  finally { ui.close(); await ui.whenClosed; }
}

for (const width of [80, 120, 160]) test(`clicking outside the composer preserves typing and cursor at width ${width}`, () => screen(async ({ ui, mockMouse, mockInput, flush }) => {
  ui.selectTaskTab('agents');
  ui.print('> 会话消息');
  ui.setCoders([
    { id: 'one', kind: 'execution', name: 'Coder One', task: '任务一', status: 'running' },
    { id: 'two', kind: 'execution', name: 'Coder Two', task: '任务二', status: 'running' },
  ]);
  ui.setQueue([{ id: 'queued', status: 'queued', text: '排队消息' }]);
  ui.setText('草稿👋'); mockInput.pressArrow('left'); await flush();
  const cursor = ui.editor.cursorOffset;
  const targets = [ui.headerArt, ui.info, ui.messageList.getChildren()[0].getChildren()[1], ui.scroll, ui.queueScroll, ui.prompt, ui.composer];
  if (ui.sidebar.visible) targets.push(ui.agentScroll, ui.agentRows.get('two').title);
  if (ui.agentDetailScroll.visible && ui.sidebar.visible) targets.push(ui.agentDetailScroll, ui.agentDetail);
  for (const target of targets) {
    await mockMouse.click(target.x, target.y); await flush();
    expect(ui.editor.focused).toBe(true);
    expect(ui.editor.cursorOffset).toBe(cursor);
    expect(ui.editor.plainText).toBe('草稿👋');
  }
  if (ui.sidebar.visible) expect(ui.selectedAgentId).toBe('two');
  await mockInput.typeText('继续'); expect(ui.editor.plainText).toBe('草稿继续👋');
  await mockInput.pasteBracketedText('粘贴'); expect(ui.editor.plainText).toBe('草稿继续粘贴👋');
  const lines = []; ui.onLine = (line) => lines.push(line);
  mockInput.pressEnter(); expect(lines).toEqual(['草稿继续粘贴👋']);
}, width));

test('clicking command and session menus keeps text input and keyboard navigation working', () => screen(async ({ ui, mockMouse, mockInput, flush }) => {
  ui.setText('/res'); await flush();
  await mockMouse.click(ui.select.x + 1, ui.select.y); await flush();
  expect(ui.editor.focused).toBe(true); expect(ui.editor.plainText).toBe('/res');
  mockInput.pressTab(); expect(ui.editor.plainText).toBe('/resume ');
  const selected = [];
  ui.showSessions({ items: [{ id: 'one', title: '旧会话一' }, { id: 'two', title: '旧会话二' }] }, { onSelect: (id) => selected.push(id) });
  await flush(); await mockMouse.click(ui.select.x + 1, ui.select.y + 1); await flush();
  expect(ui.editor.focused).toBe(true);
  await mockInput.typeText('旧'); await flush(); expect(ui.editor.plainText).toBe('旧');
  mockInput.pressArrow('down'); mockInput.pressEnter(); expect(selected).toEqual(['two']);
}));
