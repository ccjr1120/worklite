import { test, expect, spyOn } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestRenderer, setRendererCapabilities } from '@opentui/core/testing';
import { RGBA, createClipboard, createRendererClipboardAdapter } from '@opentui/core';
import { Transcript } from '../../../scripts/cli/conversation.mjs';
import { OpenTuiTerminal } from './terminal.mjs';

async function screen(check, dimensions = {}, settings = {}) {
  const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false, ...dimensions });
  const ui = new OpenTuiTerminal(setup.renderer, { output: { isTTY: true }, env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' }, ...settings });
  const lines = []; ui.onLine = (line) => lines.push(line); ui.start();
  try { await check({ ...setup, ui, lines }); }
  finally { ui.close(); await ui.whenClosed; }
}

const taskColumn = (frame) => frame.split('\n').map((line) => line.replace(/^│/, '').split('│')[0].trimEnd());

test('Markdown file and image labels carry absolute browser links in the native frame', () => screen(async ({ ui, renderer, flush, captureCharFrame }) => {
  setRendererCapabilities(renderer, { hyperlinks: true });
  ui.print('> ![user attachment](/api/chat/attachments/att_1)');
  ui.chunk('[report.md](/api/artifacts/art_1/content?download=true)\n\n![image attachment](/api/chat/attachments/att_2)\n\n[external file](https://example.com/file.pdf)\n\n[unsafe link](javascript:alert%281%29)\n\n[local uri](file:///tmp/a.png)\n\n![local drive](C:\\Users\\me\\shot.png)\n\n`[code label](/api/x)`');
  ui.finish();
  await flush();
  const frame = captureCharFrame().split('\n');
  const linkAt = (label) => {
    const row = frame.findIndex((line) => line.includes(label));
    expect(row).toBeGreaterThanOrEqual(0);
    return renderer.getLinkAt(frame[row].indexOf(label), row);
  };
  expect(linkAt('user attachment')).toBe('https://worklite.example/custom/api/chat/attachments/att_1');
  expect(linkAt('report.md')).toBe('https://worklite.example/custom/api/artifacts/art_1/content?preview=true');
  expect(linkAt('image attachment')).toBe('https://worklite.example/custom/api/chat/attachments/att_2');
  expect(linkAt('external file')).toBe('https://example.com/file.pdf');
  expect(linkAt('unsafe link')).toBeNull();
  // Local files are only reachable through WorkLite artifact URLs, never file:// links.
  expect(linkAt('local uri')).toBeNull();
  expect(linkAt('local drive')).toBeNull();
  expect(linkAt('code label')).toBeNull();
  const capabilities = setRendererCapabilities(renderer, { hyperlinks: false });
  renderer.emit('capabilities', capabilities);
  await flush();
  expect(captureCharFrame()).toContain('https://worklite.example/custom/api/chat/attachments/att_1');
}, {}, { apiBase: 'https://worklite.example/custom/api' }));

for (const hyperlinks of [true, false]) test(`single click opens a screenshot with native hyperlinks ${hyperlinks}`, async () => {
  const opened = [];
  await screen(async ({ ui, renderer, mockMouse, flush, captureCharFrame }) => {
    setRendererCapabilities(renderer, { hyperlinks });
    ui.updateMessage({ id: 'screenshot', content: '已截取 ![屏幕截图](/api/artifacts/art_shot/content?download=true)' });
    ui.finish();
    await flush();
    const frame = captureCharFrame().split('\n');
    const y = frame.findIndex((line) => line.includes('屏幕截图'));
    expect(y).toBeGreaterThanOrEqual(0);
    const x = globalThis.Bun.stringWidth(frame[y].split('屏幕截图')[0]);
    await mockMouse.drag(x, y, x + 4, y);
    await mockMouse.click(x, y, 2);
    await mockMouse.click(x, y, 0, { modifiers: { alt: true } });
    await mockMouse.click(x - 2, y);
    expect(opened).toEqual([]);
    await mockMouse.click(x, y);
    expect(opened).toEqual(['https://worklite.example/custom/api/artifacts/art_shot/content?preview=true']);
  }, {}, { apiBase: 'https://worklite.example/custom/api', openUrl: (url) => opened.push(url) });
});

test('literal URLs link only their own cells in notices and replies', () => screen(async ({ ui, renderer, flush, captureCharFrame }) => {
  setRendererCapabilities(renderer, { hyperlinks: true });
  ui.print('Preview: (https://example.com/preview(a)?a=1&b=2).');
  ui.print('Local: [http://[::1]:23390/]');
  ui.chunk('登录：https://example.com/login。请打开。\n\n'
    + '登录： https://example.com/scan。请打开。\n\n'
    + '[https://example.com/a。b](https://example.com/a。b)\n\n'
    + '`https://example.com/code`');
  ui.finish();
  await flush();
  const linkAt = (label, offset = 0) => {
    const frame = captureCharFrame().split('\n');
    const y = frame.findIndex((line) => line.includes(label));
    expect(y).toBeGreaterThanOrEqual(0);
    const x = globalThis.Bun.stringWidth(frame[y].slice(0, frame[y].indexOf(label))) + offset;
    return renderer.getLinkAt(x, y);
  };
  expect(linkAt('https://example.com/preview(a)?a=1&b=2')).toBe('https://example.com/preview(a)?a=1&b=2');
  expect(linkAt(').')).toBeNull();
  expect(linkAt('http://[::1]:23390/')).toBe('http://[::1]:23390/');
  expect(linkAt('/]', 1)).toBeNull();
  expect(linkAt('https://example.com/login')).toBe('https://example.com/login');
  expect(linkAt('https://example.com/scan')).toBe('https://example.com/scan');
  expect(linkAt('。请打开。')).toBeNull();
  expect(linkAt('https://example.com/a%E3%80%82b')).toBe('https://example.com/a%E3%80%82b');
  expect(linkAt('https://example.com/code')).toBeNull();
}));

test('SVG artifacts render as images and failed SVG previews retain their browser link', async () => {
  const requested = [], opened = [];
  const server = globalThis.Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      const { pathname, search } = new URL(request.url);
      requested.push(pathname + search);
      if (pathname.includes('broken')) return new Response('unavailable', { status: 404 });
      return new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><rect width="400" height="200" fill="red"/></svg>', { headers: { 'Content-Type': 'image/svg+xml' } });
    },
  });
  try {
    await screen(async ({ ui, renderer, mockMouse, flush, captureCharFrame }) => {
      setRendererCapabilities(renderer, { hyperlinks: true, image_protocol: 'blocks' });
      ui.updateMessage({ id: 'svg', content: '[diagram.svg](/api/artifacts/art_svg/content?download=true) ![broken](./broken.svg)' }, { streaming: true });
      const { previews } = ui.messages[0];
      expect(previews.getChildren()).toHaveLength(0);
      ui.finish();
      const [diagram, broken] = previews.getChildren();
      for (let i = 0; !diagram.visible && i < 100; i++) await delay(20);
      expect(diagram.visible).toBe(true);
      expect(diagram.image?.width).toBe(240);
      expect(diagram.effectiveProtocol).toBe('blocks');
      expect(broken.visible).toBe(false);
      expect(requested).toContain('/api/artifacts/art_svg/content?preview=true');
      expect(requested).toContain('/broken.svg');
      await flush();
      const frame = captureCharFrame().split('\n');
      const row = frame.findIndex((line) => line.includes('broken'));
      expect(row).toBeGreaterThanOrEqual(0);
      expect(renderer.getLinkAt(frame[row].indexOf('broken'), row)).toBe(new URL('/broken.svg', server.url).href);
      await mockMouse.click(diagram.x + 1, diagram.y + 1);
      expect(opened).toEqual([new URL('/api/artifacts/art_svg/content?preview=true', server.url).href]);
      ui.updateMessage({ id: 'svg', content: 'Revised reply' });
      expect(previews.getChildren()).toHaveLength(0);
    }, {}, { apiBase: new URL('/api', server.url).href, openUrl: (url) => opened.push(url) });
  } finally {
    await server.stop(true);
  }
});

test('Agent dispatches update by call ID in narrow Chat with global Coders enabled', () => screen(async ({ ui, renderer, flush, captureCharFrame }) => {
  ui.selectTaskTab('agents');
  setRendererCapabilities(renderer, { hyperlinks: true });
  ui.setCoders([{ id: 'coder', kind: 'execution', name: 'Coder', status: 'running' }]);
  const invocation = (id, status) => ({
    id, status: 'completed', agentInvocation: { agentName: 'Worker', runId: 'shared-run', task: 'Review', status },
  });
  const transcript = new Transcript({ onTool: (call) => ui.showToolCall(call) });
  transcript.snapshot({ id: 'chat', toolCalls: [invocation('first', 'running')] });
  await flush();
  expect(ui.sidebar.visible).toBe(false);
  expect(captureCharFrame()).toContain('@Worker: Review · Running');
  const row = ui.dispatchRows.get('first');
  const update = invocation('first', 'running');
  update.agentInvocation.progress = 'Testing redirects';
  transcript.snapshot({ id: 'chat', toolCalls: [update] });
  await flush();
  expect(captureCharFrame()).toContain('Running · Testing redirects');
  expect(ui.dispatchRows.get('first')).toBe(row);

  transcript.snapshot({ id: 'chat', toolCalls: [invocation('first', 'completed'), invocation('second', 'failed')] });
  ui.updateMessage({ id: 'result', content: 'Done [report.md](/api/artifacts/report/content)' });
  ui.finish(); await flush();
  let frame = captureCharFrame();
  expect(ui.dispatchRows.get('first')).toBe(row);
  expect(frame.match(/@Worker/g)).toHaveLength(2);
  expect(frame).toContain('@Worker: Review · Completed');
  expect(frame).toContain('@Worker: Review · Failed');
  const lines = frame.split('\n');
  const resultRow = lines.findIndex((line) => line.includes('Done report.md'));
  expect(resultRow).toBeGreaterThanOrEqual(0);
  expect(renderer.getLinkAt(lines[resultRow].indexOf('report.md'), resultRow)).toBe('https://worklite.example/api/artifacts/report/content?preview=true');
  expect(ui.agents.map((agent) => agent.id)).toEqual(['coder']);

  ui.resetConversation();
  await flush();
  frame = captureCharFrame();
  expect(frame).not.toContain('@Worker');
  expect(ui.dispatchRows.size).toBe(0);
}, { width: 60 }, { apiBase: 'https://worklite.example/api' }));

test('live and resumed dispatches stay above the next user message', () => screen(async ({ ui, mockInput, lines }) => {
  const makeTranscript = () => new Transcript({
    onUser: (text) => ui.print(`> ${text}`),
    onTool: (call) => ui.showToolCall(call),
  });
  let transcript = makeTranscript();
  const first = { id: 'first', role: 'user', content: 'Start optimization', createdAt: '2026-11-25T09:54:35.200Z' };
  const second = { id: 'queued_second', role: 'user', content: 'Ask about tokens', createdAt: '2026-11-25T09:54:35.700Z' };
  const call = { id: 'call', mcpToolName: 'run_bg_task', status: 'completed', createdAt: '2026-11-25T09:54:35.000Z', finishedAt: '2026-11-25T09:54:35.600Z' };
  const dispatch = { ...call, agentInvocation: { agentName: 'Coder', task: 'Optimize ESC', status: 'running' } };
  const view = { id: 'chat', messages: [first, second], toolCalls: [dispatch] };
  const assertOrder = () => {
    const group = ui.toolGroupsByCallId.get(call.id);
    const children = ui.messageList.getChildren();
    expect(children.indexOf(ui.messages[0].box)).toBeLessThan(children.indexOf(group.box));
    expect(children.indexOf(group.box)).toBeLessThan(children.indexOf(ui.messages[1].box));
    expect(group.box.getChildren()).toContain(ui.dispatchRows.get(call.id));
    expect(ui.messages).toHaveLength(2);
  };

  transcript.snapshot({ id: 'chat', messages: [first] });
  ui.setBusy(true);
  await mockInput.typeText(second.content); mockInput.pressEnter();
  expect(lines).toEqual([second.content]);
  expect(ui.messages).toHaveLength(1);
  transcript.apply({ executionId: 'chat', data: { kind: 'tool_call', call } });
  transcript.snapshot({ ...view, toolCalls: [call] });
  transcript.snapshot(view); // Metadata can first arrive after the second message was displayed.
  assertOrder();

  ui.resetConversation();
  transcript = makeTranscript();
  transcript.snapshot(view);
  assertOrder();
}));

test('composer aligns with the chat column with or without the sidebar while editing and resizing', () => screen(async ({ ui, resize, mockInput, flush, captureCharFrame, captureSpans }) => {
  ui.selectTaskTab('agents');
  ui.setCoders([{ id: 'one', kind: 'execution', name: 'Coder', task: '任务', status: 'running' }]);
  for (const width of [160, 120, 100, 99, 80, 12, 6, 80]) {
    resize(width, 24); ui.setText('中文abcdefghijk\n第二行'); await flush();
    const rows = captureCharFrame().split('\n');
    const chatWidth = width - (ui.sidebar.visible ? ui.sidebarWidth + 1 : 0);
    expect(ui.composer.x).toBe(ui.chat.x); expect(ui.composer.width).toBe(chatWidth);
    expect(ui.composer.x).toBe(ui.messageList.x); expect(ui.composer.width).toBe(ui.messageList.width);
    expect(ui.composer.x).toBe(ui.headerArt.x); expect(ui.composer.width).toBe(ui.headerArt.width);
    if (ui.sidebar.visible) {
      expect(ui.sidebar.x).toBe(0); expect(ui.sidebar.width).toBe(Math.floor((width * 4) / 10));
      expect(ui.sidebar.x + ui.sidebar.width + 1).toBe(ui.composer.x);
      expect(ui.sidebar.y).toBe(ui.chat.y); expect(ui.sidebar.height).toBe(ui.chat.height);
    }
    expect(ui.composer.y + ui.composer.height).toBe(ui.info.y);
    expect(ui.info.y + ui.info.height).toBe(24);
    expect(ui.info.x).toBe(ui.chat.x); expect(ui.info.width).toBe(chatWidth);
    const spans = captureSpans().lines[ui.editor.y].spans;
    expect(spans.reduce((total, span) => total + span.width, 0)).toBe(width);
    for (const span of spans) expect(span.bg.a).toBe(0);
    expect(rows[ui.composer.y].slice(ui.chat.x)).toBe('─'.repeat(chatWidth));
    expect(rows[ui.composer.y + ui.composer.height - 1].slice(ui.chat.x)).toBe('─'.repeat(chatWidth));
    expect(rows[ui.editor.y].slice(ui.chat.x).startsWith(' › ')).toBe(true);
    expect(ui.editor.x).toBe(ui.chat.x + 3); expect(ui.editor.width).toBe(chatWidth - 4);
    expect(ui.editor.backgroundColor.a).toBe(0);
    expect(ui.composer.backgroundColor.a).toBe(0);
    mockInput.pressArrow('left'); mockInput.pressBackspace(); await flush();
    expect(captureCharFrame().split('\n')[ui.editor.y].slice(ui.chat.x).startsWith(' › ')).toBe(true);
  }
  for (const focused of [false, true]) {
    if (focused) ui.editor.focus(); else ui.editor.blur();
    await flush();
    expect(ui.composer.borderColor).toEqual(RGBA.fromHex(ui.colors.inputBorder));
    expect(ui.prompt.fg).toEqual(RGBA.fromHex(ui.colors.accent));
    expect(ui.editor.backgroundColor.a).toBe(0);
  }
}));

for (const noColor of [false, true]) test(`panels and menus keep terminal backgrounds transparent (noColor=${noColor})`, () => screen(async ({ ui, resize, flush, captureSpans, mockInput }) => {
  ui.setCoders([{ id: 'coder', kind: 'execution', name: 'Coder', task: '任务', status: 'running' }]);
  ui.setCoderDetail('coder', { run: { activities: [{ id: 'step', kind: 'message', text: '**执行记录**' }] } });
  ui.print('> 中文消息'); ui.chunk('**回复**\n\n```js\nconst x = 1;\n```'); ui.finish();
  ui.setQueue([{ id: 'queued', status: 'delivered', text: '等待消费' }]);
  const checkFrame = async () => {
    await flush();
    expect(captureSpans().lines.flatMap((line) => line.spans).every((span) => span.bg.a === 0)).toBe(true);
    for (const panel of [ui.composer, ui.info, ui.queuePanel, ui.overlay].filter((panel) => panel.visible)) {
      expect(panel.x).toBe(ui.chat.x); expect(panel.width).toBe(ui.chat.width);
    }
  };
  for (const width of [200, 140, 120, 100, 99, 38, 6]) {
    resize(width, 24); ui.setText('草稿'); await checkFrame();
    ui.editor.blur(); await checkFrame(); ui.editor.focus();
    ui.setText('/'); await checkFrame();
    const selectedSpan = () => {
      let column = 0;
      return captureSpans().lines[ui.select.y + ui.select.getSelectedIndex()].spans.find((span) => {
        column += span.width; return column > ui.select.x;
      });
    };
    expect(selectedSpan().attributes & 1).toBe(1);
    mockInput.pressArrow('down'); await checkFrame(); expect(selectedSpan().attributes & 1).toBe(1);
    ui.showQuestion({ question: '选择', options: ['苹果', '香蕉'] }); await checkFrame();
    ui.showSessions({ items: [{ id: 'session', title: '旧会话' }] }, { onSelect() {} }); await checkFrame();
    ui.dismissMenu();
  }
}, { width: 200, height: 24 }, { noColor }));

test('model information renders muted below the composer with sanitized fields and fallback', () => screen(async ({ ui, flush, captureCharFrame, captureSpans }) => {
  await flush();
  expect(ui.info.y).toBe(ui.composer.y + ui.composer.height);
  expect(ui.info.fg.equals(RGBA.fromHex(ui.colors.muted))).toBe(true);
  expect(captureCharFrame()).toContain('Model unavailable');
  expect(captureCharFrame()).not.toContain('模型');
  ui.setModelInfo({ model: 'gemini-4-hydrogen-xhigh', providerName: 'antigravity', runtime: { kind: 'native' } }); await flush();
  expect(captureCharFrame()).toContain('model antigravity/gemini-4-hydrogen-xhigh · Runtime native');
  const infoSpan = captureSpans().lines[ui.info.y].spans.find((span) => span.text.includes('model antigravity/'));
  expect(infoSpan.fg.equals(RGBA.fromHex(ui.colors.muted))).toBe(true);
  ui.setModelInfo({ model: 'gpt' }); await flush();
  expect(captureCharFrame().split('\n')[ui.info.y].slice(ui.chat.x)).toMatch(/^\s*model gpt · Chat tokens/);
  ui.setModelInfo({ model: '', runtime: { kind: 'native' } }); await flush();
  expect(captureCharFrame()).toContain('Model unconfigured · Runtime native');
}, { width: 132 }));

test('terminal focus restores input with menus and another component focused, preserving draft and cursor', () => screen(async ({ ui, renderer, mockInput, flush }) => {
  await mockInput.typeText('草稿'); mockInput.pressArrow('left'); const cursor = ui.editor.cursorOffset;
  // Test renderer has no active terminal session, so exercise its public events directly.
  const report = (event) => renderer.emit(event);
  ui.editor.blur(); report('focus'); expect(ui.editor.focused).toBe(true);
  expect(ui.editor.cursorOffset).toBe(cursor);
  report('blur'); report('focus'); expect(ui.editor.cursorOffset).toBe(cursor);
  await mockInput.typeText('新'); expect(ui.editor.plainText).toBe('草新稿');
  ui.setText('/res'); await flush(); ui.select.focusable = true; ui.select.focus();
  expect(ui.select.focused).toBe(true);
  report('blur'); report('focus'); expect(ui.editor.focused).toBe(true); expect(ui.select.focused).toBe(false);
  ui.select.focusable = false;
  expect(ui.mode).toBe('commands'); expect(ui.editor.plainText).toBe('/res');
  mockInput.pressTab(); expect(ui.editor.plainText).toBe('/resume ');
  ui.showSessions({ items: [{ id: 'session-one', title: '旧会话' }] }, { onSelect: () => {} });
  ui.editor.blur(); report('focus'); expect(ui.editor.focused).toBe(true);
  await mockInput.typeText('旧'); await flush(); expect(ui.editor.plainText).toBe('旧'); expect(ui.mode).toBe('sessions');
  ui.dismissMenu(); ui.editor.blur(); report('blur'); report('focus'); expect(ui.editor.focused).toBe(true);
}));

test('banner scrolls with the conversation while model information stays pinned below the composer', () => screen(async ({ ui, flush, captureCharFrame }) => {
  ui.setModelInfo({ model: 'gemini-4-hydrogen-xhigh', providerName: 'antigravity' });
  await flush(); const firstLine = ui.headerArt.plainText.split('\n')[0];
  expect(captureCharFrame()).toContain(firstLine);
  expect(ui.info.y).toBeGreaterThan(ui.composer.y);
  expect(captureCharFrame().split('\n')[ui.header.y + ui.header.height]).not.toContain('model antigravity/');
  expect(captureCharFrame()).toContain('model antigravity/gemini-4-hydrogen-xhigh');
  ui.chunk(Array.from({ length: 60 }, (_, i) => `history-${i}`).join('\n')); ui.finish(); await flush();
  expect(ui.scroll.scrollTop).toBeGreaterThan(0); expect(captureCharFrame()).not.toContain(firstLine);
  expect(captureCharFrame()).toContain('model antigravity/gemini-4-hydrogen-xhigh');
  ui.scroll.scrollTo(0); await flush(); expect(captureCharFrame()).toContain(firstLine);
  expect(captureCharFrame()).toContain('model antigravity/gemini-4-hydrogen-xhigh');
}));

test('agents keep task and progress on separate clipped lines and hide empty lines through clicks, updates and resizing', () => screen(async ({ ui, mockMouse, mockInput, flush, captureCharFrame, resize }) => {
  ui.selectTaskTab('agents');
  const view = agentView(3);
  view.toolCalls[0].agentInvocation.task = '很长的任务描述'.repeat(12);
  view.toolCalls[0].agentInvocation.progress = '进度内容'.repeat(30) + '\n不应另起一行';
  view.toolCalls[0].agentInvocation.phase = 'model';
  view.toolCalls[1].agentInvocation.phase = 'tool';
  view.toolCalls[2].agentInvocation.status = 'waiting_for_input';
  ui.setExecution(view); await mockInput.typeText('未发送'); await flush();
  const row = ui.agentRows.get('run-0'), cursor = ui.editor.cursorOffset;
  const colors = [...ui.agentRows.values()].map((item) => item.dot.fg);
  for (let i = 0; i < colors.length; i++) for (let j = i + 1; j < colors.length; j++) expect(colors[i].equals(colors[j])).toBe(false);
  for (const width of [120, 100, 140, 200]) {
    resize(width, 24); ui.setExecution(view); await flush();
    const rows = taskColumn(captureCharFrame());
    expect(rows[row.title.y]).toStartWith(width === 140 ? '● 开发 Agent 0: 很长的' : '● 开发 Agent 0: 很长的任务');
    expect(rows[row.title.y]).toEndWith('...');
    expect(rows[row.title.y]).not.toContain('进度内容');
    expect(rows[row.detail.y]).toStartWith('  进度内容'); expect(rows[row.detail.y]).toEndWith('...');
    expect(rows[row.detail.y]).not.toContain('不应另起一行');
    expect(row.detail.y).toBe(row.title.y + 1);
    expect(rows[row.detail.y + 3]).toBe('● 开发 Agent 1');
    // Without a start time the elapsed line is hidden; without progress only the title remains.
    expect(row.box.height).toBe(4); expect(row.elapsed.visible).toBe(false);
    expect(ui.agentRows.get('run-1').box.height).toBe(3); expect(ui.agentRows.get('run-1').detail.visible).toBe(false);
    await mockMouse.click(row.line.x + 3, row.line.y); await flush(); expect(row.box.height).toBe(4);
  }
  expect(ui.editor.plainText).toBe('未发送'); expect(ui.editor.cursorOffset).toBe(cursor); expect(ui.editor.focused).toBe(true);
}, { width: 120, height: 24 }));

test('native frame keeps a fixed composer below scrollable messages', () => screen(async ({ ui, flush, captureCharFrame }) => {
  ui.print('> 你好，WorkLite'); ui.chunk('## 流式回复\n\n支持 **Markdown** 和 `code`。'); ui.finish();
  await flush(); const frame = captureCharFrame();
  expect(frame).toContain('你好，WorkLite'); expect(frame).toContain('流式回复'); expect(frame).toContain('Markdown');
  expect(frame).not.toContain('**Markdown**'); expect(frame).not.toContain('## 流式回复');
  const rows = frame.split('\n'); expect(rows[ui.composer.y + ui.composer.height - 1]).toContain('─');
  expect(rows[ui.info.y]).toContain('Model unavailable');
  expect(frame).not.toContain('Enter 发送');
  expect(frame.split('WorkLite').length - 1).toBe(1); // Only the user's own text; the header is character art.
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

test('model picker filters by provider and model and preserves the draft on selection or Escape', () => screen(async ({ mockInput, ui, lines, flush, captureCharFrame }) => {
  const models = [{ label: 'codex/current', current: true }, { label: 'antigravity/gemini-one' }, { label: 'antigravity/gemini-two' }];
  const selected = [];
  const open = () => ui.showModels(models, (model) => selected.push(model));
  await mockInput.typeText('/mod'); mockInput.pressEnter();
  expect(lines).toEqual(['/model']);
  await mockInput.typeText('保留草稿');
  open(); await flush();
  expect(captureCharFrame()).toContain('codex/current (current)');
  await mockInput.typeText('antigravity'); mockInput.pressArrow('down'); mockInput.pressEnter();
  expect(selected).toEqual(['antigravity/gemini-two']); expect(ui.editor.plainText).toBe('保留草稿');
  open(); await mockInput.typeText('current'); mockInput.pressEscape(); await delay(80);
  expect(ui.mode).toBeNull(); expect(ui.editor.plainText).toBe('保留草稿');
}));

test('Enter submits during model generation and Escape forwards the draft state', () => screen(async ({ mockInput, ui, lines }) => {
  const escapes = [];
  let exits = 0; ui.onEscape = (hasDraft) => escapes.push(hasDraft); ui.onClose = () => exits++;
  ui.setBusy(true); await mockInput.typeText('稍后发送'); mockInput.pressEnter(); expect(lines).toEqual(['稍后发送']); expect(ui.editor.plainText).toBe('');
  await mockInput.typeText('草稿');
  mockInput.pressEscape(); await delay(80); expect(escapes).toEqual([true]);
  ui.clearDraft(); ui.setBusy(false); mockInput.pressEscape(); await delay(80); expect(escapes).toEqual([true, false]);
  mockInput.pressKey('d', { ctrl: true }); expect(exits).toBe(1);
}));

test('normal composer shows Ask anything after menus, questions and session selection', () => screen(async ({ ui, mockInput, flush, captureCharFrame }) => {
  await flush(); expect(captureCharFrame()).toContain('Ask anything');
  await mockInput.typeText('/help'); mockInput.pressTab(); ui.clearDraft();
  await flush(); expect(captureCharFrame()).toContain('Ask anything');
  ui.showQuestion({ question: '继续？', options: ['确认'] }); ui.clearQuestion();
  await flush(); expect(captureCharFrame()).toContain('Ask anything');
  ui.showSessions({ items: [{ id: 'one', title: '会话' }] }, { onSelect() {} }); mockInput.pressEnter();
  ui.clear(); await flush(); expect(captureCharFrame()).toContain('Ask anything');
}));

test('busy frames animate thinking and replies without moving the draft cursor and stop on idle or close', () => screen(async ({ ui, mockInput, flush, captureCharFrame }) => {
  ui.setBusy(true); await flush();
  const first = ui.status.plainText, timer = ui.spinnerTimer;
  expect(captureCharFrame()).toContain(first);
  await mockInput.typeText('中文草稿'); mockInput.pressKey('👋'); mockInput.pressArrow('left'); const cursor = ui.editor.cursorOffset;
  await delay(100); await flush();
  expect(ui.status.plainText).not.toBe(first); expect(captureCharFrame()).toContain(ui.status.plainText);
  expect(ui.editor.plainText).toBe('中文草稿👋'); expect(ui.editor.cursorOffset).toBe(cursor);
  ui.setBusy(true); expect(ui.spinnerTimer).toBe(timer);
  ui.chunk('正在输出'); const reply = ui.status.plainText;
  await delay(100); await flush();
  expect(ui.status.plainText).toContain('Replying'); expect(ui.status.plainText).not.toBe(reply);
  expect(captureCharFrame()).toContain(ui.status.plainText);
  expect(ui.editor.cursorOffset).toBe(cursor);
  ui.finish(); ui.setBusy(false); const stopped = ui.status.plainText;
  expect(ui.spinnerTimer).toBeUndefined(); await delay(100); await flush();
  expect(ui.status.plainText).toBe(stopped); expect(captureCharFrame()).not.toContain('Replying');
  ui.setBusy(true); expect(ui.status.plainText).toContain('Thinking');
  ui.close(); expect(ui.spinnerTimer).toBeUndefined(); await ui.whenClosed;
}));

test('only live model deltas switch the current turn to replying', () => screen(async ({ ui, flush }) => {
  ui.setBusy(true); ui.updateMessage({ id: 'old', content: '已有消息' });
  expect(ui.status.plainText).toContain('Thinking');
  ui.updateMessage({ id: 'live', content: '新回复' }, { streaming: true });
  expect(ui.status.plainText).toContain('Replying');
  ui.setBusy(false); await flush(); expect(ui.status.visible).toBe(false);
  ui.updateMessage({ id: 'result', content: '后台结果' });
  expect(ui.status.visible).toBe(false);
  ui.setBusy(true); expect(ui.status.plainText).toContain('Thinking');
}));

test('native renderer destruction clears a running spinner', () => screen(async ({ ui, renderer }) => {
  ui.setBusy(true); renderer.destroy(); await ui.whenClosed;
  expect(ui.closed).toBe(true); expect(ui.spinnerTimer).toBeUndefined();
}));

test('question choices render once and selected answers use the existing channel protocol', () => screen(async ({ ui, mockInput, flush, captureCharFrame, lines }) => {
  ui.chunk('选哪个？\n1. 苹果\n2. 香蕉'); ui.finish();
  ui.showQuestion({ question: '选哪个？', options: ['苹果', '香蕉'] }, { questionShown: true }); await flush();
  const frame = captureCharFrame(); expect(frame.split('苹果').length).toBe(2); expect(frame.split('选哪个？').length).toBe(2);
  mockInput.pressArrow('down'); mockInput.pressEnter(); expect(lines).toEqual(['2']); expect(ui.mode).toBeNull();
}));

test('Escape restores queued text to the composer without submitting or interrupting', () => screen(async ({ mockInput, ui, lines }) => {
  let interrupts = 0;
  ui.onInterrupt = () => interrupts++;
  ui.onEscape = () => ui.restoreDraft('排队消息\n第二行');
  ui.setText('已有草稿');
  // The run is between model calls, so the UI does not show the busy indicator.
  mockInput.pressEscape(); await delay(80);
  expect(ui.editor.plainText).toBe('已有草稿\n排队消息\n第二行');
  expect(lines).toEqual([]);
  expect(interrupts).toBe(0);
  mockInput.pressEnter();
  expect(lines).toEqual(['已有草稿\n排队消息\n第二行']);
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

test('hidden message scrollbars retain full viewport width, wheel scrolling and keyboard navigation after resize', () => screen(async ({ ui, flush, mockInput, mockMouse, resize, captureCharFrame }) => {
  ui.chunk(Array.from({ length: 80 }, (_, i) => `message-line-${i}`).join('\n')); ui.finish(); await flush();
  const checkBars = () => {
    expect(ui.scroll.verticalScrollBar.visible).toBe(false); expect(ui.scroll.horizontalScrollBar.visible).toBe(false);
    expect(ui.scroll.viewport.width).toBe(ui.scroll.width);
  };
  checkBars(); expect(captureCharFrame()).toContain('message-line-79');
  const bottom = ui.scroll.scrollTop;
  await mockMouse.scroll(ui.scroll.x + 2, ui.scroll.y + 2, 'up'); await flush();
  expect(ui.scroll.scrollTop).toBeLessThan(bottom);
  mockInput.pressKey('HOME', { ctrl: true }); await flush(); expect(captureCharFrame()).toContain('message-line-0');
  mockInput.pressKey('\x1b[6~'); await flush(); expect(ui.scroll.scrollTop).toBeGreaterThan(0);
  mockInput.pressKey('\x1b[5~'); await flush(); expect(ui.scroll.scrollTop).toBe(0);
  resize(38, 12); await flush(); checkBars();
  mockInput.pressKey('END', { ctrl: true }); await flush(); expect(captureCharFrame()).toContain('message-line-79');
  checkBars();
}));

test('long input scrolls without a scrollbar and keeps every pasted line', () => screen(async ({ ui, mockInput, flush, captureCharFrame }) => {
  const draft = Array.from({ length: 20 }, (_, i) => `draft-line-${i}`).join('\n');
  await mockInput.pasteBracketedText(draft); await flush();
  expect(ui.editor.plainText).toBe(draft); expect(ui.editor.scrollY).toBeGreaterThan(0);
  expect(captureCharFrame()).toContain('draft-line-19');
  const editorRows = captureCharFrame().split('\n').slice(ui.editor.y, ui.editor.y + ui.editor.height);
  for (const row of editorRows) expect(row[ui.editor.x + ui.editor.width - 1]).toBe(' ');
  expect(ui.editor.getChildren()).toHaveLength(0);
  for (let i = 0; i < 20; i++) mockInput.pressArrow('up');
  await flush(); expect(ui.editor.scrollY).toBe(0); expect(captureCharFrame()).toContain('draft-line-0');
  expect(ui.editor.plainText).toBe(draft); expect(ui.editor.getChildren()).toHaveLength(0);
}));

test('overflowing session and question lists hide indicators while keeping every choice reachable', () => screen(async ({ ui, mockInput, flush, captureCharFrame, lines }) => {
  let selected;
  const items = Array.from({ length: 12 }, (_, i) => ({ id: String(i), title: `session-${i}` }));
  ui.showSessions({ items }, { onSelect: (id) => { selected = id; } }); await flush();
  expect(ui.select.showScrollIndicator).toBe(false);
  for (let i = 0; i < 11; i++) mockInput.pressArrow('down');
  await flush(); expect(captureCharFrame()).toContain('session-11'); mockInput.pressEnter(); expect(selected).toBe('11');
  ui.showQuestion({ question: '选择', options: items.map((item) => item.title) }); await flush();
  expect(ui.select.showScrollIndicator).toBe(false);
  ui.select.setSelectedIndex(0);
  for (let i = 0; i < 11; i++) mockInput.pressArrow('down');
  await flush(); expect(captureCharFrame()).toContain('session-11'); mockInput.pressEnter(); expect(lines).toEqual(['12']);
}));

test('short narrow terminals retain composer, menu and editable CJK text after resize', () => screen(async ({ ui, resize, mockInput, flush, captureCharFrame }) => {
  ui.chunk('长消息\n'.repeat(40)); ui.finish(); resize(38, 12); await flush();
  await mockInput.typeText('/res'); await flush(); const frame = captureCharFrame();
  expect(frame).toContain('/resume'); expect(frame).toContain('─'); expect(frame).not.toContain('Enter 发送');
  expect(ui.header.height).toBe(3); expect(ui.editor.width).toBeGreaterThan(0);
}));

test('history loaded after reload navigates past multiline messages without sending them', () => screen(async ({ ui, mockInput, lines }) => {
  mockInput.pressArrow('up'); expect(ui.editor.plainText).toBe('第一行\n第二行');
  mockInput.pressArrow('up'); expect(ui.editor.plainText).toBe('更早的输入');
  mockInput.pressArrow('down'); expect(ui.editor.plainText).toBe('第一行\n第二行');
  mockInput.pressArrow('down'); expect(ui.editor.plainText).toBe('');
  expect(lines).toEqual([]);
}, {}, { inputHistory: ['第一行\n第二行', '更早的输入'] }));

test('clear and repeated cleanup free native nodes and preserve input history', () => screen(async ({ ui, mockInput, flush, captureCharFrame }) => {
  await mockInput.typeText('hello'); mockInput.pressEnter(); ui.chunk('old answer'); ui.finish(); ui.clear(); await flush();
  expect(captureCharFrame()).not.toContain('old answer'); expect(captureCharFrame()).not.toContain('输入消息开始对话');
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

function transcriptFor(ui) {
  return new Transcript({ onText: (text, message) => ui.updateMessage ? ui.updateMessage(message) : ui.chunk(text), onBoundary: () => ui.finish() });
}

test('Chat groups adjacent tools, shows compact usage beside the model, and keeps reply duration', () => screen(async ({ ui, flush, captureCharFrame, resize }) => {
  const transcript = new Transcript({
    onText: (_text, message, streaming) => ui.updateMessage(message, { streaming }),
    onBoundary: () => ui.finish(),
    onTool: (call) => ui.showToolCall(call),
    onReplyComplete: (message) => ui.setReplyDuration(message),
  });
  const apply = (data) => transcript.apply({ executionId: 'chat', data });
  const call = { id: 'call', mcpToolName: 'read_doc', status: 'running', createdAt: '2026-11-23T00:00:01Z' };
  const shell = { id: 'shell', shell: { command: 'rg readme' }, status: 'running', createdAt: '2026-11-23T00:00:01Z' };
  apply({ kind: 'tool_call', call });
  apply({ kind: 'tool_call', call: shell });
  apply({ kind: 'tool_call', call: { ...shell, status: 'completed' } });
  await flush();
  const group = ui.toolGroupsByCallId.get(call.id);
  expect(ui.toolGroupsByCallId.get(shell.id)).toBe(group);
  expect(captureCharFrame()).toContain('● read_doc · Running');
  apply({ kind: 'message_delta', messageId: 'reply', delta: 'Answer' });
  const other = { id: 'other', mcpToolName: 'lookup', status: 'completed' };
  apply({ kind: 'tool_call', call: other });
  await flush();
  expect(ui.toolGroupsByCallId.get(other.id)).not.toBe(group);
  expect(ui.messages[0].duration).toBeUndefined();

  const done = { ...call, status: 'completed' };
  apply({ kind: 'tool_call', call: done });
  apply({ kind: 'message_delta', messageId: 'reply', delta: '', finalText: 'Answer', replyDurationMs: 2_500 });
  transcript.snapshot({ id: 'chat', messages: [
    { id: 'reply', role: 'assistant', content: 'Answer', createdAt: '2026-11-23T00:00:02Z', replyDurationMs: 2_500 },
    { id: 'legacy', role: 'assistant', content: 'Older reply' },
  ], toolCalls: [done] });
  apply({ kind: 'tool_call', call });
  ui.setChatUsage({ inputTokens: 1_234, outputTokens: 30, cacheReadTokens: 900 });
  ui.setModelInfo({ model: 'gpt', providerName: 'local', runtime: { kind: 'native' } });
  await flush();

  const frame = captureCharFrame().split('\n').map((line) => line.slice(ui.chat.x)).join('\n');
  expect(ui.toolGroupsByCallId.get(call.id)).toBe(group);
  expect(frame).toContain('● shell · Completed');
  expect(frame).toContain('rg readme');
  expect(frame).toMatch(/● shell · Completed +2 tools/);
  expect(frame).toMatch(/rg readme\s*\n\s*\n/);
  expect(frame).toMatch(/● lookup · Completed +1 tool\n/);
  expect(frame).not.toContain('read_doc');
  expect(frame).toContain('● lookup · Completed');
  expect(frame.match(/Took 2.5 s/g)).toHaveLength(1);
  expect(frame.indexOf('Answer')).toBeLessThan(frame.indexOf('Took 2.5 s'));
  expect(frame.indexOf('Older reply')).toBeLessThan(frame.indexOf('Took —'));
  const footer = () => captureCharFrame().split('\n')[ui.composer.y + ui.composer.height];
  expect(footer()).toContain('model local/gpt · Runtime native · Chat tokens 1.3k (miss 334 · cache hit 900 · out 30)');
  resize(52, 24); await flush();
  expect(footer()).toContain('Chat tokens 1.3k · hit 900');
  resize(38, 24); await flush();
  expect(ui.info.height).toBe(1);
  expect(footer()).toContain('model local/gp...');
  expect(footer()).toContain('Chat tokens 1.3k');
  resize(170, 24); await flush();
  ui.resetConversation(); await flush();
  expect(ui.toolGroupsByCallId.size).toBe(0);
  expect(captureCharFrame()).toContain('Chat tokens 0 (miss 0 · cache hit 0 · out 0)');
}, { width: 170 }));

test('final snapshots replace revised stream text in the original message', () => screen(async ({ ui, flush, captureCharFrame }) => {
  const transcript = transcriptFor(ui);
  transcript.apply({ executionId: 'chat', data: { kind: 'message_delta', messageId: 'reply', delta: '过时的草稿' } });
  await flush();
  expect(captureCharFrame()).toContain('过时的草稿');
  const final = { id: 'chat', messages: [{ id: 'reply', role: 'assistant', content: '最终答复' }] };
  transcript.snapshot(final); transcript.finish(); transcript.snapshot(final); transcript.finish(); await flush();
  const frame = captureCharFrame();
  expect(frame).not.toContain('过时的草稿');
  expect(frame.split('最终答复').length - 1).toBe(1);
  expect(ui.messages.length).toBe(1);
}));

test('interleaved Agent updates retain message identity', () => screen(async ({ ui, flush, captureCharFrame }) => {
  const transcript = transcriptFor(ui);
  const message = (id, content) => ({ id, role: 'assistant', content });
  transcript.snapshot({ id: 'chat', messages: [message('one', '首条草稿'), message('two', '第二条回复')] });
  const result = { ...message('one', '第一条定稿'), agentMessage: { format: 'result', executionId: 'chat', seq: 1 } };
  transcript.snapshot({ id: 'chat', messages: [result, message('two', '第二条回复')] });
  transcript.finish(); await flush();
  const frame = captureCharFrame();
  expect(frame).not.toContain('首条草稿');
  expect(frame.indexOf('第一条定稿')).toBeLessThan(frame.indexOf('第二条回复'));
  expect(ui.messages.length).toBe(2);
}));

test('empty drafts use one row and multiline input grows, shrinks and reflows on resize', () => screen(async ({ ui, mockInput, resize, flush }) => {
  ui.setText('单行草稿'); await flush(); expect(ui.editor.height).toBe(1);
  ui.clearDraft(); await flush(); expect(ui.editor.height).toBe(1); expect(ui.composer.height).toBe(3);
  await mockInput.pasteBracketedText('第一行\n第二行\n第三行'); await flush();
  expect(ui.editor.height).toBe(3);
  ui.clearDraft(); await flush(); expect(ui.editor.height).toBe(1);
  ui.setText('中文输入'.repeat(14)); await flush(); expect(ui.editor.height).toBeGreaterThan(1);
  resize(38, 24); await flush(); const narrowHeight = ui.editor.height;
  resize(120, 24); await flush(); expect(ui.editor.height).toBeLessThan(narrowHeight);
  ui.clearDraft(); resize(38, 12); await flush(); expect(ui.editor.height).toBe(1);
}));

test('thinking stays below the messages and never occupies the header or footer', () => screen(async ({ ui, flush, captureCharFrame, mockInput }) => {
  ui.print('> 你好'); ui.setBusy(true); await flush();
  let frame = captureCharFrame();
  expect(frame).toContain('Thinking');
  expect(frame.indexOf('Thinking')).toBeGreaterThan(frame.indexOf('你好'));
  expect(ui.status.y).toBeGreaterThan(ui.header.y + ui.header.height - 1);
  expect(ui.status.y).toBeLessThan(ui.composer.y);
  expect(frame.split('\n')[0]).not.toContain('Thinking');
  await mockInput.typeText('保留草稿'); await flush();
  expect(ui.editor.plainText).toBe('保留草稿');
  expect(ui.status.y).toBeLessThan(ui.composer.y);
  ui.chunk('正在输出'); await flush();
  frame = captureCharFrame(); expect(frame.indexOf('Replying')).toBeGreaterThan(frame.indexOf('正在输出'));
  ui.finish(); ui.setBusy(false); await flush(); frame = captureCharFrame();
  expect(frame).not.toContain('Thinking'); expect(frame).not.toContain('Replying');
  ui.clear(); ui.setBusy(true); await flush(); expect(captureCharFrame()).toContain('Thinking');
}));

test('whitespace deltas do not create an empty assistant row', () => screen(async ({ ui, flush, captureCharFrame }) => {
  const transcript = transcriptFor(ui);
  const event = (delta) => ({ executionId: 'chat', data: { kind: 'message_delta', messageId: 'reply', delta } });
  transcript.apply(event('\n')); await flush();
  expect(ui.messages.length).toBe(0);
  expect(captureCharFrame()).toContain(ui.headerArt.plainText.split('\n')[0]);
  transcript.apply(event('实际回复')); transcript.finish(); await flush();
  expect(ui.messages.length).toBe(1);
  expect(captureCharFrame().split('实际回复').length - 1).toBe(1);
}));


test('live submissions and restored history use literal user and assistant gutters', () => screen(async ({ ui, mockInput, lines, flush, captureCharFrame }) => {
  const transcript = new Transcript({ onText: (_text, message) => ui.updateMessage(message), onBoundary: () => ui.finish(), onUser: (text) => ui.print(`> ${text}`) });
  const history = [{ id: 'old-user', role: 'user', content: '历史输入' }, { id: 'old-reply', role: 'assistant', content: '历史回复' }];
  transcript.snapshot({ id: 'chat', messages: history }); transcript.finish();
  await mockInput.pasteBracketedText('用户消息\n保持原文'); mockInput.pressEnter();
  transcript.apply({ executionId: 'chat', data: { kind: 'snapshot', execution: {
    id: 'chat', messages: [...history, { id: 'new-user', role: 'user', content: lines[0] }],
  } } });
  await flush(); const frame = captureCharFrame();
  expect(frame).toContain('> 用户消息'); expect(frame).toContain('> 历史输入'); expect(frame).toContain('• 历史回复');
  expect(lines).toEqual(['用户消息\n保持原文']);
  expect(ui.messages[1].body.content).toBe('历史回复');
  expect(ui.messages[2].body.plainText).toBe('用户消息\n保持原文');
}));

test('streamed list openings switch to their native marker without duplication', () => screen(async ({ ui, flush, captureCharFrame }) => {
  const transcript = transcriptFor(ui);
  const update = (content) => transcript.snapshot({ id: 'chat', messages: [{ id: 'reply', role: 'assistant', content }] });
  update('-'); await flush(); expect(ui.messages[0].marker.plainText).toBe('• ');
  update('- 第一项\n  - 子项'); transcript.finish(); await flush();
  const frame = captureCharFrame(); expect(frame).toContain('- 第一项'); expect(frame).toContain('- 子项');
  expect(frame).not.toContain('•'); expect(ui.messages[0].marker.plainText).toBe('  ');
}));

test('Markdown code, tables, quotes and wrapped lines stay inside a single reply gutter', () => screen(async ({ ui, flush, captureCharFrame, resize }) => {
  const content = '简短说明\n\n```ts\nconst answer = 42;\n```\n\n| 名称 | 值 |\n| --- | --- |\n| A | B |\n\n> 引用\n\n- 已有列表\n  - 嵌套列表';
  ui.updateMessage({ id: 'reply', content }); ui.finish(); await flush();
  let frame = captureCharFrame();
  expect(frame).toContain('• 简短说明'); expect(frame).toContain('const answer = 42;');
  expect(frame).toContain('名称'); expect(frame).toContain('引用'); expect(frame).toContain('嵌套列表');
  expect(frame.split('•').length - 1).toBe(1); expect(ui.messages[0].body.content).toBe(content);
  resize(38, 30); await flush(); frame = captureCharFrame();
  expect(frame).toContain('const answer = 42;'); expect(frame).toContain('嵌套列表');
  expect(ui.messages[0].body.width).toBeLessThan(ui.messages[0].box.width);
}));

test('monochrome messages keep their symbols without depending on color', async () => {
  const setup = await createTestRenderer({ width: 40, height: 16 });
  const ui = new OpenTuiTerminal(setup.renderer, { noColor: true });
  try {
    ui.print('> 输入'); ui.chunk('回复'); ui.finish(); await setup.flush();
    expect(setup.captureCharFrame()).toContain('> 输入'); expect(setup.captureCharFrame()).toContain('• 回复');
    expect(ui.colors.accent).toBe(ui.colors.text);
  } finally { ui.close(); await ui.whenClosed; }
});

const agentView = (count = 1) => ({ id: 'chat', status: 'completed', toolCalls: Array.from({ length: count }, (_, i) => ({
  id: `call-${i}`, status: 'completed', agentInvocation: { agentName: `开发 Agent ${i}`, runId: `run-${i}`, executionId: `run-${i}`, status: 'running', phase: 'skill' },
})) });

test('compact sidebar uses reported progress without disturbing the draft, menus or message scroll', () => screen(async ({ ui, flush, mockInput, captureCharFrame }) => {
  ui.selectTaskTab('agents');
  ui.chunk(Array.from({ length: 60 }, (_, i) => `消息 ${i}`).join('\n')); ui.finish(); await flush(); ui.scroll.scrollTo(0);
  await mockInput.typeText('中文草稿'); mockInput.pressKey('👋'); mockInput.pressArrow('left'); const cursor = ui.editor.cursorOffset;
  const view = agentView(2); view.toolCalls[1].agentInvocation.status = 'waiting_for_input';
  view.toolCalls[0].agentInvocation.progress = '测试通过\n  正在复核';
  ui.setExecution(view); await flush();
  let frame = captureCharFrame();
  expect(frame).toContain('Running Task'); expect(frame).toContain('● 开发 Agent 0');
  const first = ui.agentRows.get('run-0');
  expect(taskColumn(frame).slice(first.title.y, first.title.y + 5)).toEqual(['● 开发 Agent 0', '  测试通过 正在复核', expect.stringContaining('╰─'), expect.stringContaining('╭─'), '● 开发 Agent 1']);
  expect(ui.sidebar.x).toBe(0);
  expect(ui.chat.x).toBe(ui.sidebar.width + 1);
  expect(ui.composer.x).toBe(ui.chat.x);
  expect(ui.composer.width).toBe(ui.chat.width);
  expect(ui.editor.plainText).toBe('中文草稿👋'); expect(ui.editor.cursorOffset).toBe(cursor); expect(ui.editor.focused).toBe(true);
  expect(ui.scroll.scrollTop).toBe(0);
  const row = ui.agentRows.get('run-0'); ui.setExecution(view); expect(ui.agentRows.get('run-0')).toBe(row);
  ui.setText('/res'); await flush(); expect(captureCharFrame()).toContain('/resume'); mockInput.pressTab(); expect(ui.editor.plainText).toBe('/resume ');
  ui.setExecution({ ...view, toolCalls: [] }); await flush(); frame = captureCharFrame();
  expect(frame).not.toContain('开发 Agent'); expect(frame).not.toContain('测试通过'); expect(frame).not.toContain('当前无 Agent 记录'); expect(ui.sidebar.visible).toBe(true); expect(ui.chat.width).toBe(71);
}, { width: 120, height: 24 }));

test('sidebar hides below 100 columns and restores current state while drafts reflow and keep their cursor', () => screen(async ({ ui, resize, mockInput, flush, captureCharFrame }) => {
  ui.selectTaskTab('agents');
  ui.setExecution(agentView()); ui.setText('中文输入'.repeat(20)); await flush();
  const draft = ui.editor.plainText, wideHeight = ui.editor.height, cursor = ui.editor.cursorOffset;
  expect(ui.sidebar.visible).toBe(true); expect(ui.editor.height).toBeGreaterThan(1);
  resize(99, 24); await flush();
  expect(ui.sidebar.visible).toBe(false); expect(captureCharFrame()).not.toContain('当前 Agent'); expect(ui.editor.height).toBeLessThan(wideHeight);
  expect(ui.chat.width).toBe(99);
  resize(38, 12); await flush();
  expect(ui.editor.width).toBeGreaterThan(0); expect(ui.editor.plainText).toBe(draft); expect(ui.editor.cursorOffset).toBe(cursor);
  const updated = agentView(); updated.toolCalls[0].agentInvocation.agentName = '更新后的 Agent'; ui.setExecution(updated);
  ui.setText('/res'); await flush(); expect(captureCharFrame()).toContain('/resume'); mockInput.pressTab();
  resize(100, 24); await flush();
  expect(ui.sidebar.visible).toBe(true); expect(captureCharFrame()).toContain('更新后的 Agent'); expect(ui.editor.plainText).toBe('/resume ');
}, { width: 100, height: 24 }));

test('overflowing agents scroll independently by wheel and clear with the conversation', () => screen(async ({ ui, mockMouse, mockInput, flush, captureCharFrame }) => {
  ui.selectTaskTab('agents');
  ui.setExecution(agentView(20)); await flush();
  const chatScrollTop = ui.scroll.scrollTop;
  expect(taskColumn(captureCharFrame()).some((line) => line.includes('开发 Agent 0'))).toBe(true);
  expect(taskColumn(captureCharFrame()).some((line) => line.includes('开发 Agent 19'))).toBe(false);
  await mockMouse.scroll(ui.agentScroll.x + 2, ui.agentScroll.y + 2, 'down'); await flush();
  expect(ui.agentScroll.scrollTop).toBeGreaterThan(0);
  ui.agentScroll.scrollTo(Infinity); await flush();
  expect(taskColumn(captureCharFrame()).some((line) => line.includes('开发 Agent 19'))).toBe(true);
  expect(ui.scroll.scrollTop).toBe(chatScrollTop); expect(ui.editor.focused).toBe(true);
  await mockInput.typeText('保留输入'); ui.resetConversation(); await flush();
  expect(ui.agentRows.size).toBe(0); expect(captureCharFrame()).not.toContain('当前无 Agent 记录'); expect(ui.sidebar.visible).toBe(true); expect(ui.editor.plainText).toBe('保留输入');
}, { width: 120, height: 16 }));


test('queue receipts update in place without changing draft, cursor, menus or the agent sidebar', () => screen(async ({ ui, mockInput, flush, captureCharFrame, resize }) => {
  ui.selectTaskTab('agents');
  ui.setExecution(agentView()); ui.setBusy(true);
  await mockInput.typeText('草稿'); mockInput.pressKey('👋'); mockInput.pressArrow('left'); const cursor = ui.editor.cursorOffset;
  const rows = [{ id: 'one', text: '第一条', status: 'queued' }, { id: 'two', text: '第二条', status: 'delivered' }];
  ui.setQueue(rows); await flush();
  expect(captureCharFrame()).toContain('Queue'); expect(captureCharFrame()).not.toContain('消息队列');
  expect(captureCharFrame()).toContain('[Queued] 第一条'); expect(captureCharFrame()).toContain('> 第二条');
  expect(captureCharFrame()).not.toContain('Delivered'); expect(ui.queueRows.get('two').plainText).toBe('> 第二条');
  const waiting = ui.queueRows.get('two');
  ui.setQueue([{ ...rows[0], status: 'consumed' }, rows[1]]); await flush();
  expect(ui.queueRows.has('one')).toBe(false); expect(ui.queueRows.get('two')).toBe(waiting);
  expect(captureCharFrame()).not.toContain('第一条'); expect(captureCharFrame()).not.toContain('Consumed');
  expect(ui.editor.plainText).toBe('草稿👋'); expect(ui.editor.cursorOffset).toBe(cursor); expect(ui.editor.focused).toBe(true);
  expect(captureCharFrame()).toContain('开发 Agent 0');
  resize(38, 12); await flush();
  expect(ui.sidebar.visible).toBe(false); expect(captureCharFrame()).not.toContain('Consumed'); expect(captureCharFrame()).toContain('第二条'); expect(captureCharFrame()).toContain('─');
  expect(ui.editor.cursorOffset).toBe(cursor); expect(ui.queuePanel.height).toBeLessThanOrEqual(3);
  ui.setText('/res'); mockInput.pressTab(); expect(ui.editor.plainText).toBe('/resume ');
  ui.resetConversation(); await flush(); expect(ui.queueRows.size).toBe(0); expect(ui.queuePanel.visible).toBe(false);
}, { width: 120, height: 24 }));

test('overflowing queue scrolls independently while the composer keeps accepting multiline messages', () => screen(async ({ ui, mockInput, flush, captureCharFrame, mockMouse }) => {
  ui.setBusy(true);
  ui.setQueue(Array.from({ length: 20 }, (_, i) => ({ id: String(i), text: `queued-line-${i}`, status: 'delivered' })));
  await flush(); expect(captureCharFrame()).toContain('queued-line-19');
  await mockMouse.scroll(ui.queueScroll.x + 2, ui.queueScroll.y + 1, 'up'); await flush();
  expect(ui.queueScroll.scrollTop).toBeLessThan(19);
  ui.queueScroll.scrollTo(0); await flush(); expect(captureCharFrame()).toContain('queued-line-0');
  await mockInput.pasteBracketedText('第一行👋\n第二行'); mockInput.pressEnter();
  expect(ui.history[0].message).toBe('第一行👋\n第二行'); expect(ui.editor.plainText).toBe('');
  mockInput.pressArrow('up'); expect(ui.editor.plainText).toBe('第一行👋\n第二行');
}, { width: 38, height: 12 }));


test('command rows align with chat edges and show selection using foreground without a title or arrows', () => screen(async ({ ui, mockInput, flush, captureCharFrame, captureSpans }) => {
  ui.selectTaskTab('agents');
  ui.setExecution({ ...agentView(), status: 'running', phase: 'model' });
  await mockInput.typeText('/'); await flush();
  const frame = captureCharFrame(), row = frame.split('\n')[ui.select.y];
  expect(ui.overlayTitle.visible).toBe(false); expect(ui.select.y).toBe(ui.overlay.y);
  expect(row.slice(ui.chat.x).startsWith('/help')).toBe(true); expect(row.slice(ui.chat.x)).not.toMatch(/[▶›]/);
  expect(ui.select.x).toBe(ui.composer.x); expect(ui.select.width).toBe(ui.composer.width);
  const spans = captureSpans().lines[ui.select.y].spans;
  let column = 0;
  for (const span of spans) {
    const start = column; column += span.width;
    if (column <= ui.select.x) continue;
    if (start >= ui.select.x + ui.select.width) break;
    expect(span.bg.a).toBe(0);
  }
  const foregroundAtMenu = (y) => {
    let column = 0;
    return captureSpans().lines[y].spans.find((span) => { column += span.width; return column > ui.select.x; }).fg;
  };
  const selectedForeground = RGBA.fromHex(ui.colors.accent);
  expect(foregroundAtMenu(ui.select.y).equals(selectedForeground)).toBe(true);
  mockInput.pressArrow('down'); await flush();
  expect(foregroundAtMenu(ui.select.y).equals(selectedForeground)).toBe(false);
  expect(foregroundAtMenu(ui.select.y + 1).equals(selectedForeground)).toBe(true);
  expect(ui.agentRows.has('chat')).toBe(false);
  const agent = ui.agentRows.get('run-0').box;
  expect(agent.x).toBe(ui.sidebar.x);
  expect(agent.x + agent.width).toBe(ui.sidebar.x + ui.sidebar.width - 1);
  expect(ui.editor.x).toBe(ui.composer.x + 3);
  expect(ui.editor.width).toBe(ui.composer.width - 4);
}, { width: 120, height: 24 }));

test('empty filtered menus and Chat-only execution leave no phantom choices or Agent rows', () => screen(async ({ ui, mockInput, flush, captureCharFrame, lines }) => {
  ui.selectTaskTab('agents');
  ui.setExecution({ ...agentView(), status: 'running' }); await flush();
  ui.setExecution({ id: 'chat', status: 'running', toolCalls: [] });
  await mockInput.typeText('/zzzz'); await flush();
  expect(ui.select.options).toHaveLength(0); expect(ui.overlay.visible).toBe(false);
  mockInput.pressArrow('down'); mockInput.pressArrow('up'); mockInput.pressTab();
  expect(ui.editor.plainText).toBe('/zzzz'); expect(lines).toEqual([]);
  expect(ui.agentRows.size).toBe(0); expect(captureCharFrame()).not.toContain('当前无 Agent 记录'); expect(ui.sidebar.visible).toBe(true);
  ui.clearDraft(); await mockInput.typeText('/'); await flush();
  expect(ui.overlay.visible).toBe(true); expect(ui.select.getSelectedOption().value).toBe('/help');
  ui.showSessions({ items: [] }, { onSelect() {} }); await flush();
  expect(captureCharFrame()).not.toContain('无匹配会话'); expect(ui.select.visible).toBe(false);
}, { width: 120, height: 24 }));

test('banner uses wider full glyphs at 80 columns and compact art within narrow terminals', () => screen(async ({ ui, resize, flush, captureCharFrame, mockInput }) => {
  await flush();
  expect(ui.header.height).toBe(5); expect(ui.headerArt.x).toBe(ui.chat.x);
  const art = ui.headerArt.plainText;
  expect(art).toContain('█'); expect(ui.headerArt.width).toBe(ui.chat.width);
  for (const [width, height] of [[30, 24], [120, 12], [8, 12], [6, 12]]) {
    resize(width, height); await flush();
    expect(ui.header.height).toBe(width >= 68 ? 5 : 3);
    expect(ui.headerArt.plainText).toContain('█');
    expect(ui.editor.width).toBeGreaterThan(0);
  }
  resize(80, 24); await flush(); expect(ui.headerArt.plainText).toBe(art);
  await mockInput.typeText('/res'); await flush(); expect(captureCharFrame()).toContain('/resume');
}));


test('all settled agents leave selection and appear in the footer', () => screen(async ({ ui, mockInput, flush, captureCharFrame, resize }) => {
  ui.selectTaskTab('agents');
  const view = agentView(2);
  view.toolCalls[0].agentInvocation.currentActivity = { phase: 'tool', toolName: 'read_file src/main.ts' };
  ui.setExecution(view); await mockInput.typeText('继续输入'); await flush();
  expect(ui.agentRows.get('run-0').detail.plainText).toContain('read_file src/main.ts');
  const liveRow = ui.agentRows.get('run-1'), cursor = ui.editor.cursorOffset;
  for (const status of ['completed', 'succeeded', 'failed', 'cancelled']) {
    view.toolCalls[0].agentInvocation.status = status;
    view.toolCalls[0].agentInvocation.error = status === 'failed' ? 'HTTP 403: quota exhausted' : null;
    ui.setExecution(view); await flush();
    expect(ui.agentRows.size).toBe(1); expect(ui.agentRows.has('run-0')).toBe(false);
    expect(ui.agentRows.get('run-1')).toBe(liveRow); expect(ui.selectedAgentId).toBe('run-1');
    expect(ui.agentDetail.plainText).not.toContain('read_file src/main.ts');
    expect(ui.agentDetail.plainText).toContain('开发 Agent 1');
    const terminalRow = taskColumn(captureCharFrame()).find((line) => line.includes('开发 Agent 0'));
    expect(terminalRow).toContain(({ failed: 'HTTP 403: quota exhausted', cancelled: 'Cancelled' })[status] ?? '✓ 开发 Agent 0');
    expect(ui.editor.cursorOffset).toBe(cursor); expect(ui.editor.focused).toBe(true);
  }
  resize(38, 12); ui.setExecution(view); await flush();
  expect(ui.sidebar.visible).toBe(false); expect(ui.editor.plainText).toBe('继续输入');
  resize(120, 30); await flush(); expect(captureCharFrame()).toContain('开发 Agent 1');
  view.toolCalls[1].agentInvocation.status = 'completed'; ui.setExecution(view); await flush();
  expect(ui.agentRows.size).toBe(0); expect(ui.selectedAgentId).toBeUndefined(); expect(ui.sidebar.visible).toBe(true);
  expect(captureCharFrame()).toContain('Completed Tasks'); expect(captureCharFrame()).toContain('✓ 开发 Agent 1');
  ui.resetConversation(); await flush(); expect(ui.agentRows.size).toBe(0); expect(ui.sidebar.visible).toBe(true);
}, { width: 120, height: 30 }));


test('last consumed queue entry hides the panel while live Agents remain on the left', () => screen(async ({ ui, mockInput, flush, captureCharFrame, resize }) => {
  ui.selectTaskTab('agents');
  const view = agentView();
  ui.setExecution(view); ui.setQueue([{ id: 'done', status: 'delivered', text: '等待消费' }]);
  await mockInput.typeText('草稿'); mockInput.pressKey('👋'); const cursor = ui.editor.cursorOffset;
  ui.setQueue([{ id: 'done', status: 'consumed', text: '等待消费' }]); await flush();
  let frame = captureCharFrame();
  expect(ui.queueRows.size).toBe(0); expect(ui.queuePanel.visible).toBe(false);
  expect(frame).not.toContain('Queue'); expect(frame).not.toContain('等待消费');
  expect(frame).toContain('● 开发 Agent 0'); expect(ui.sidebar.x).toBe(0); expect(ui.chat.x).toBe(ui.sidebar.width + 1);
  expect(ui.editor.focused).toBe(true); expect(ui.editor.cursorOffset).toBe(cursor);
  expect(ui.editor.x).toBe(ui.chat.x + 3); expect(ui.editor.width).toBe(ui.chat.width - 4);
  const row = ui.agentRows.get('run-0'); ui.setExecution(view); ui.setQueue([]); await flush();
  expect(ui.agentRows.get('run-0')).toBe(row);
  expect(taskColumn(captureCharFrame()).filter((line) => line.includes('开发 Agent 0'))).toHaveLength(1);
  resize(99, 16); await flush(); expect(ui.chat.x).toBe(0); expect(ui.sidebar.visible).toBe(false);
  expect(ui.headerArt.x).toBe(ui.chat.x); expect(ui.editor.plainText).toBe('草稿👋');
  resize(100, 16); await flush(); frame = captureCharFrame();
  expect(ui.sidebar.visible).toBe(true); expect(ui.chat.x).toBe(41); expect(ui.sidebar.x).toBe(0);
  expect(ui.headerArt.x).toBe(ui.chat.x); expect(frame).toContain('● 开发 Agent 0');
  expect(frame).not.toContain('Queue'); expect(ui.editor.cursorOffset).toBe(cursor);
}, { width: 120, height: 24 }));


test('blank conversation keeps task tabs at supported widths across resize and reset', () => screen(async ({ ui, resize, flush, captureCharFrame }) => {
  ui.selectTaskTab('agents');
  for (const width of [120, 99, 100, 160]) {
    resize(width, 28); await flush();
    expect(ui.sidebar.visible).toBe(width >= 100);
    expect(ui.headerArt.x).toBe(ui.chat.x); expect(ui.headerArt.width).toBe(ui.chat.width);
    expect(captureCharFrame()).not.toContain('当前 Agent'); expect(captureCharFrame()).not.toContain('输入消息开始对话');
  }
  ui.setExecution(agentView()); await flush(); expect(ui.sidebar.visible).toBe(true);
  ui.resetConversation(); await flush(); expect(ui.chat.width).toBe(95); expect(ui.sidebar.visible).toBe(true);
}, { width: 120, height: 28 }));

test('banner paints multiple RGB foregrounds and explicit indexed colors, and uses plain text with NO_COLOR', async () => {
  for (const [env, depth] of [[{ COLORTERM: 'truecolor' }, 24], [{ TERM: 'xterm-256color' }, 8], [{ NO_COLOR: '' }, 0]]) {
    await screen(async ({ ui, flush, captureSpans }) => {
      await flush();
      expect(ui.headerArt.plainText).toContain('█');
      const chunks = ui.headerArt.chunks;
      if (depth) {
        expect(new Set(chunks.filter((chunk) => chunk.fg).map((chunk) => chunk.fg.toString())).size).toBeGreaterThan(5);
        expect(chunks[0].fg.intent).toBe(depth === 24 ? 'rgb' : 'indexed');
        const foregrounds = captureSpans().lines.slice(0, 5).flatMap((line) => line.spans.filter((span) => span.text.includes('█')).map((span) => span.fg.toString()));
        expect(new Set(foregrounds).size).toBeGreaterThan(5);
      } else expect(chunks.every((chunk) => !chunk.fg || chunk.fg.equals(ui.colors.accent))).toBe(true);
    }, {}, { env });
  }
});

test('streamed Markdown that turns a table into a list renders without throwing', () => screen(async ({ ui, flush, captureCharFrame }) => {
  ui.setBusy(true);
  ui.updateMessage({ id: 'list', content: '---\n  - c\n| ' }, { streaming: true });
  ui.updateMessage({ id: 'list', content: '---\n  - c\n| a | b |\n|---|---|\n| 1 | 2 |\n  - c\npa' }, { streaming: true });
  ui.finish(); await flush();
  expect(captureCharFrame()).toContain('pa');
}));

test('F1 opens existing local help without submitting or replacing the multiline draft', () => screen(async ({ ui, mockInput, lines }) => {
  ui.setText('保留\n草稿'); const cursor = ui.editor.cursorOffset;
  mockInput.pressKey('F1');
  expect(lines).toEqual(['/help']); expect(ui.editor.plainText).toBe('保留\n草稿'); expect(ui.editor.cursorOffset).toBe(cursor);
}));

for (const role of ['user', 'assistant', 'code']) test(`mouse selects ${role} Unicode text, Ctrl+C copies while busy and preserves draft and mouse interaction`, () => {
  const copies = [];
  return screen(async ({ ui, renderer, mockMouse, mockInput, flush, captureSpans }) => {
    if (role === 'user') ui.print('> 中文 copy 👋 tail');
    else { ui.chunk(role === 'code' ? '```ts\nconst 中文 = "👋";\n```' : '中文 **copy** 👋 tail'); ui.finish(); }
    await flush();
    const nodes = [];
    const visit = (node) => { if (node.plainText?.includes(role === 'code' ? 'const 中文' : '中文 copy')) nodes.push(node); for (const child of node.getChildren()) visit(child); };
    visit(ui.messageList);
    const body = nodes.at(-1); expect(body).toBeDefined();
    if ('highlightingDone' in body) { await body.highlightingDone; await flush(); }
    ui.setText('输入草稿👋'); mockInput.pressArrow('left'); const cursor = ui.editor.cursorOffset;
    ui.setBusy(true); let interrupts = 0; ui.onInterrupt = () => interrupts++;
    const before = JSON.stringify(captureSpans());
    await mockMouse.drag(body.x, body.y, body.x + Math.min(body.width - 1, 13), body.y); await flush();
    expect(ui.editor.focused).toBe(true);
    const selected = renderer.getSelection()?.getSelectedText();
    expect(selected).toContain('中文'); expect(JSON.stringify(captureSpans())).not.toBe(before);
    mockInput.pressKey('c', { ctrl: true }); await ui.copying;
    expect(copies).toEqual([selected]); expect(interrupts).toBe(0);
    expect(ui.editor.plainText).toBe('输入草稿👋'); expect(ui.editor.cursorOffset).toBe(cursor);
    expect(renderer.useMouse).toBe(true);
    // Enhanced terminals can report Cmd/Super+C; other terminals can use Shift selection.
    ui.keypress({ name: 'c', super: true, preventDefault() {}, stopPropagation() {} }); await ui.copying;
    expect(copies).toEqual([selected, selected]);
    renderer.clearSelection(); mockInput.pressKey('c', { ctrl: true }); expect(interrupts).toBe(1);
  }, {}, { clipboard: { async writeText(text) { copies.push(text); return { host: { status: 'written' }, terminal: { status: 'not-attempted' } }; } } });
});


test('clipboard service prefers local host, falls back to OSC52 and uses the client terminal remotely', async () => {
  for (const [remote, hostStatus] of [[false, 'written'], [false, 'unsupported'], [true, 'written']]) {
    const writes = [], text = '中文👋\nsecond line';
    const host = {
      maxWriteBytes: 1048576,
      async writeText(value) { writes.push(['host', value]); return { status: hostStatus }; },
      async dispose() {},
    };
    const clipboard = createClipboard({ host, terminal: createRendererClipboardAdapter({
      capabilities: { remote, osc52_support: 'supported' },
      copyToClipboardOSC52(value) { writes.push(['terminal', value]); return true; },
    }) });
    try {
      const result = await clipboard.writeText(text, { destination: 'best-available' });
      expect(writes).toEqual(remote ? [['terminal', text]] : hostStatus === 'written' ? [['host', text]] : [['host', text], ['terminal', text]]);
      expect(result.host.status === 'written' || result.terminal.status === 'attempted').toBe(true);
    } finally { await clipboard.dispose(); }
  }
});

test('copy failure is reported without interrupting the run or clearing the selected draft', () => screen(async ({ ui, mockInput, flush, captureCharFrame }) => {
  let interrupts = 0; ui.onInterrupt = () => interrupts++;
  ui.setText('selected draft'); ui.editor.selectAll();
  mockInput.pressKey('c', { ctrl: true }); await ui.copying; await flush();
  expect(interrupts).toBe(0); expect(ui.editor.plainText).toBe('selected draft');
  expect(captureCharFrame()).toContain('Copy failed');
}, {}, { clipboard: { async writeText() { return { host: { status: 'unsupported' }, terminal: { status: 'not-attempted' } }; } } }));

test('global coders retain progress across conversation reset and show owners in the wide detail panel', () => screen(async ({ ui, mockInput, resize, flush, captureCharFrame }) => {
  ui.selectTaskTab('agents');
  await mockInput.typeText('草稿');
  ui.setCoders([{ id: 'global', kind: 'execution', name: 'Global Coder', status: 'running', stage: 'model', progress: '正在检查', conversationTitle: '其他对话' }]);
  ui.resetConversation(); ui.setExecution(null); await flush();
  const row = ui.agentRows.get('global');
  expect(taskColumn(captureCharFrame()).slice(row.title.y, row.title.y + 2)).toEqual(['● Global Coder', '  正在检查']);
  expect(captureCharFrame()).not.toContain('其他对话');
  resize(160, 24); await flush();
  expect(ui.agentDetail.plainText).toContain('其他对话'); expect(taskColumn(captureCharFrame()).join('\n')).not.toContain('其他对话');
  expect(ui.editor.plainText).toBe('草稿'); expect(ui.editor.focused).toBe(true);
  ui.setCoders([{ id: 'global', kind: 'execution', name: 'Global Coder', status: 'completed', conversationTitle: '目标对话' }]);
  ui.resetConversation(); await flush(); expect(captureCharFrame()).not.toContain('目标对话'); expect(captureCharFrame()).toContain('Completed Tasks');
  expect(ui.agentRows.size).toBe(0); expect(ui.selectedAgentId).toBeUndefined();
}, { width: 120, height: 24 }));

test('agents tab opens by default; status boards refresh independently of the selected tab and draft', () => screen(async ({ ui, flush, resize, mockInput, mockMouse, captureCharFrame }) => {
  const monitor = {
    id: 'deploy', title: 'rex-hub-workflow-monitor', state: 'ready',
    columns: [{ field: 'workflow', label: 'Workflow' }, { field: 'status', label: 'Status' }, { field: 'sha', label: 'Commit', display: 'shortSha' }],
    items: [{ title: 'Latest run', status: 'running', fields: { workflow: 'Ship', sha: 'abcdef123456', commitMessage: 'Fix the build '.repeat(30) } }],
  };
  ui.setText('草稿'); ui.setCoders([{ id: 'worker', name: 'Build worker', status: 'running' }]);
  const pending = { id: 'second', title: 'Second monitor', state: 'pending', columns: [], items: [] };
  ui.setStatusPanels([monitor, pending]); await flush();
  expect(ui.taskTab).toBe('agents');
  expect(ui.taskTabs.get('status').content.chunks[0].text).toBe('Status'); expect(ui.taskTabs.get('agents').content.chunks[0].text).toBe('Running Task');
  expect(captureCharFrame()).toContain('Build worker'); expect(captureCharFrame()).not.toContain('rex-hub-workflow-monitor');
  const statusTab = ui.taskTabs.get('status');
  await mockMouse.click(statusTab.x + 1, statusTab.y); await flush();
  expect(captureCharFrame()).toContain('rex-hub-workflow-monitor');
  expect(captureCharFrame()).toContain('Workflow: Ship · Commit: abcdef1');
  expect(captureCharFrame()).toContain('Fix the build Fix');
  expect(captureCharFrame()).toContain('...');
  expect(ui.panelCards.get('deploy').body.getChildren()[0].getChildren()[0].fg).toEqual(RGBA.fromHex(ui.colors.warning));
  expect(captureCharFrame()).toContain('Waiting for first refresh');
  expect(captureCharFrame()).not.toContain('Build worker');
  const card = ui.panelCards.get('deploy');
  const agentTab = ui.taskTabs.get('agents');
  await mockMouse.click(agentTab.x + 1, agentTab.y); await flush();
  expect(captureCharFrame()).toContain('Build worker');
  monitor.items[0].status = 'success';
  ui.setStatusPanels([monitor]); await flush();
  expect(captureCharFrame()).not.toContain(monitor.title);
  resize(99, 24); await flush(); resize(180, 24); await flush();
  expect(captureCharFrame()).toContain('Build worker');
  mockInput.pressKey('F2'); await flush();
  expect(captureCharFrame()).toContain('Latest run');
  expect(captureCharFrame()).not.toContain(pending.title);
  expect(ui.panelCards.get('deploy')).toBe(card);
  ui.setStatusPanels(undefined); await flush();
  expect(captureCharFrame()).toContain('Status unavailable');
  expect(captureCharFrame()).toContain('Commit: abcdef1');
  ui.setStatusPanels([]); await flush();
  expect(captureCharFrame()).toContain('No status monitors.');
  expect(captureCharFrame()).not.toContain(monitor.title);
  expect(ui.editor.plainText).toBe('草稿'); expect(ui.editor.focused).toBe(true);
}, { width: 180, height: 24 }));

test('running tasks show title, latest progress and muted Worked for time on three lines', () => screen(async ({ ui, flush, captureCharFrame, captureSpans }) => {
  ui.selectTaskTab('agents');
  const started = Date.parse('2026-11-26T00:00:00Z');
  const clock = spyOn(Date, 'now').mockReturnValue(started + 59_000);
  try {
    const task = { id: 'live', kind: 'execution', name: 'Coder', task: 'Run checks', status: 'running',
      createdAt: new Date(started).toISOString(), progress: 'Checking' };
    ui.setCoders([task]); await flush();
    const row = ui.agentRows.get('live');
    expect(row.box.height).toBe(5);
    expect(taskColumn(captureCharFrame()).slice(row.title.y, row.title.y + 3)).toEqual(['● Coder: Run checks', '  Checking', '  Worked for 59s']);
    expect(captureSpans().lines[row.elapsed.y].spans.find((span) => span.text.includes('Worked for')).fg.equals(RGBA.fromHex(ui.colors.muted))).toBe(true);

    clock.mockReturnValue(started + 150_000);
    ui.setCoders([{ ...task, totalTokens: 12345, progress: 'Old\nLatest step' }]); await flush();
    expect(ui.agentRows.get('live')).toBe(row);
    expect(row.detail.plainText).toBe('Old Latest step');
    expect(row.elapsed.plainText).toBe('Worked for 2m 30s');

    ui.setCoders([{ ...task, progress: '', currentActivity: { phase: 'tool', toolName: 'exec_command' } }]); await flush();
    expect(row.detail.plainText).toBe('Running exec_command'); expect(row.box.height).toBe(5);
    ui.setCoders([{ ...task, progress: '' }]); await flush();
    expect(row.detail.visible).toBe(false); expect(row.box.height).toBe(4);
    expect(taskColumn(captureCharFrame()).slice(row.title.y, row.title.y + 2)).toEqual(['● Coder: Run checks', '  Worked for 2m 30s']);
  } finally { clock.mockRestore(); }
}, { width: 160, height: 24 }));


test('wide global panel selects on the left, places details beside chat and preserves editor through refresh and folding', () => screen(async ({ ui, mockMouse, mockInput, resize, flush, captureCharFrame }) => {
  ui.selectTaskTab('agents');
  const coders = Array.from({ length: 18 }, (_, i) => ({ id: `coder-${i}`, kind: 'execution', name: `Coder ${i}`, task: `任务 ${i}`, status: 'running', stage: 'skill', progress: '正在验证', model: `model-${i}`, totalTokens: 12345 + i, currentActivity: { phase: 'tool', toolName: 'exec_command' }, conversationTitle: '所属对话' }));
  ui.setCoders(coders); ui.setText('中文草稿👋'); mockInput.pressArrow('left'); await flush();
  const cursor = ui.editor.cursorOffset, row = ui.agentRows.get('coder-1');
  expect(ui.chat.width).toBe(107);
  expect(ui.sidebar.x).toBe(0); expect(ui.sidebar.width).toBe(72); expect(ui.agentList.x).toBe(0); expect(ui.agentList.width).toBe(32);
  expect(ui.agentList.x + ui.agentList.width).toBeLessThanOrEqual(ui.agentDetailScroll.x);
  expect(ui.agentDetailScroll.x + ui.agentDetailScroll.width).toBeLessThan(ui.chat.x);
  for (const item of ui.agentRows.values()) expect(item.box.height).toBe(4);
  expect(taskColumn(captureCharFrame())[row.detail.y]).toBe('  正在验证');
  expect(captureCharFrame()).toContain('Model model-0'); expect(captureCharFrame()).toContain('Token 12,345');
  await mockMouse.click(row.line.x + 3, row.line.y); await flush();
  expect(ui.selectedAgentId).toBe('coder-1'); expect(captureCharFrame()).toContain('Model model-1');
  expect(row.title.attributes).toBe(1); expect(row.box.backgroundColor.a).toBe(0);
  ui.setCoders([...coders].reverse()); await flush();
  expect(ui.selectedAgentId).toBe('coder-1'); expect(ui.agentRows.get('coder-1')).toBe(row);
  ui.keypress({ name: 'up', meta: true, preventDefault() {}, stopPropagation() {} }); await flush();
  expect(ui.selectedAgentId).toBe('coder-2'); expect(ui.agentScroll.scrollTop).toBeGreaterThan(0);
  resize(120, 24); await flush();
  expect(ui.agentDetailScroll.visible).toBe(false); expect(ui.agentMetrics.visible).toBe(true);
  expect(captureCharFrame()).toContain('Model model-2'); expect(captureCharFrame()).toContain('Token 12,347');
  resize(99, 12); await flush(); expect(ui.sidebar.visible).toBe(false);
  resize(180, 7); await flush(); expect(ui.sidebar.visible).toBe(false); expect(ui.editor.height).toBeGreaterThan(0);
  resize(140, 28); await flush(); expect(ui.sidebar.width).toBe(56); expect(ui.agentList.width).toBe(28);
  resize(240, 28); await flush(); expect(ui.sidebar.width).toBe(96); expect(ui.agentList.width).toBe(32);
  resize(180, 28); await flush(); expect(ui.agentDetailScroll.visible).toBe(true); expect(ui.selectedAgentId).toBe('coder-2');
  ui.resetConversation(); await flush(); expect(ui.agentRows.size).toBe(18); expect(ui.selectedAgentId).toBe('coder-2');
  expect(ui.editor.plainText).toBe('中文草稿👋'); expect(ui.editor.cursorOffset).toBe(cursor); expect(ui.editor.focused).toBe(true);
  ui.setCoders(coders.filter((coder) => coder.id !== 'coder-2')); await flush(); expect(ui.selectedAgentId).toBe('coder-0');
  ui.setCoders([]); await flush(); expect(captureCharFrame()).not.toContain('当前无 coder 记录'); expect(captureCharFrame()).toContain('◉   ◉'); expect(ui.agentRows.size).toBe(0);
}, { width: 180, height: 28 }));

test('task sidebar uses a 4:6 split and stacks up to seven recent completed tasks below running list and details', () => screen(async ({ ui, resize, mockMouse, flush, captureCharFrame, captureSpans }) => {
  ui.selectTaskTab('agents');
  const active = { id: 'live', kind: 'execution', name: 'agent-name-xxx', task: '运行任务', status: 'running', stage: 'model', progress: '你好\n正在验证', model: 'model-x' };
  const completed = Array.from({ length: 20 }, (_, index) => ({
    id: `done-${index}`, status: index % 2 ? 'completed' : 'succeeded', kind: 'execution', name: `done-${index}`,
    task: `完成\n${'长标题'.repeat(20)}尾部标记`, updatedAt: `2026-11-17T00:00:${String(index).padStart(2, '0')}Z`, conversationTitle: '历史对话',
  }));
  ui.setCoders([active, ...completed, { id: 'failed', name: '失败任务', status: 'failed' }]);
  for (const [width, height, available, completedHeight] of [[100, 8, 7, 2], [120, 12, 9, 3], [160, 16, 15, 6], [120, 20, 17, 6], [160, 31, 30, 8], [140, 11, 10, 4], [180, 16, 15, 6]]) {
    resize(width, height); await flush();
    const { runningTasks, completedTasks, agentScroll, completedTaskScroll } = ui;
    const frame = taskColumn(captureCharFrame());
    expect(ui.sidebar.width).toBe(Math.floor((width * 4) / 10));
    expect(ui.chat.width).toBe(width - ui.sidebar.width - 1);
    expect(runningTasks.x).toBe(completedTasks.x);
    expect(completedTasks.width).toBe(ui.sidebar.width - 1);
    expect(completedTasks.width).toBe(ui.agentColumns.width);
    expect(completedTaskScroll.width).toBe(completedTasks.width);
    expect(ui.agentColumns.height).toBe(available - completedHeight);
    expect(runningTasks.height).toBe(available - completedHeight);
    expect(ui.agentColumns.y + ui.agentColumns.height).toBe(completedTasks.y);
    if (ui.agentDetailScroll.visible) {
      expect(completedTasks.width).toBe(ui.agentList.width + ui.agentDetailScroll.width);
      expect(completedTasks.width).toBeGreaterThan(runningTasks.width);
      expect(ui.agentDetailScroll.height).toBe(available - completedHeight);
      expect(ui.agentDetailScroll.y + ui.agentDetailScroll.height).toBe(completedTasks.y);
    } else {
      expect(completedTasks.width).toBe(runningTasks.width);
    }
    expect(completedTasks.height).toBe(completedHeight);
    expect(completedTaskScroll.height).toBe(completedHeight - 1);
    expect(ui.completedTaskLabels.height).toBe(7);
    expect(completedTasks.y + completedTasks.height).toBe(height);
    expect(agentScroll.y).toBe(runningTasks.y);
    expect(completedTaskScroll.y).toBe(completedTasks.y + 1);
    expect(frame.slice(agentScroll.y + 1, agentScroll.y + 3)).toEqual(['● agent-name-xxx: 运行任务', '  你好 正在验证']);
    expect(frame.slice(completedTasks.y, completedTaskScroll.y)).toEqual(['Completed Tasks']);
    const firstCompletedSpans = captureSpans().lines[completedTaskScroll.y].spans;
    expect(firstCompletedSpans[0].text).toBe('✓ ');
    expect(firstCompletedSpans[0].fg.equals(RGBA.fromHex(ui.colors.success))).toBe(true);
    expect(firstCompletedSpans[1].fg.equals(RGBA.fromHex(ui.colors.muted))).toBe(true);
    for (let index = 0; index < completedTaskScroll.height; index++) {
      const line = frame[completedTaskScroll.y + index];
      expect(line).toStartWith(`✓ done-${19 - index}: 完成 长标题`);
      expect(line).toEndWith('...');
      expect(line).not.toContain('尾部标记');
      if (ui.agentDetailScroll.visible) expect(globalThis.Bun.stringWidth(line)).toBeGreaterThan(ui.agentDetailScroll.x);
    }
    expect(frame.filter((line) => line.startsWith('✓ done-'))).toHaveLength(completedHeight - 1);
    expect(frame.join('\n')).not.toContain('历史对话');
    expect(frame.join('\n')).not.toContain('失败任务');
  }
  ui.setCoders([active, ...completed, {
    id: 'recent-failure', name: '近期失败', task: '长标题'.repeat(20), status: 'failed',
    error: `HTTP 500:\n${'供应商不可用'.repeat(20)}尾部标记`, updatedAt: '2026-11-17T00:01:00Z',
  }]);
  await flush();
  expect(ui.completedTaskLabels.height).toBe(7);
  const recentFailure = taskColumn(captureCharFrame())[ui.completedTaskScroll.y];
  expect(recentFailure).toMatch(/^✗ 近期失败.*HTTP 500: 供应商.*\.\.\.$/);
  expect(recentFailure).not.toContain('尾部标记');
  const originalTop = recentFailure;
  await mockMouse.scroll(ui.completedTaskScroll.x + 2, ui.completedTaskScroll.y, 'down'); await flush();
  expect(ui.completedTaskScroll.scrollTop).toBeGreaterThan(0);
  expect(taskColumn(captureCharFrame())[ui.completedTaskScroll.y]).not.toBe(originalTop);
  expect(ui.agentScroll.scrollTop).toBe(0);
  expect(ui.selectedAgentId).toBe('live'); expect(ui.editor.focused).toBe(true);
  resize(99, 31); await flush(); expect(ui.sidebar.visible).toBe(false);
  resize(160, 7); await flush(); expect(ui.sidebar.visible).toBe(false);
}, { width: 160, height: 16 }));

test('completed task width and truncation stay stable across the full 4:6 sidebar as running details appear, grow and disappear', () => screen(async ({ ui, resize, flush, captureCharFrame }) => {
  ui.selectTaskTab('agents');
  const completed = { id: 'done', name: 'Coder', task: '已完成的任务'.repeat(20), status: 'completed' };
  const active = { id: 'live', kind: 'execution', name: 'Coder', task: '修复布局', status: 'running' };
  const completedLayout = () => ({
    width: ui.completedTasks.width,
    row: taskColumn(captureCharFrame())[ui.completedTaskScroll.y],
  });

  ui.setCoders([completed]); await flush();
  expect(ui.agentDetailScroll.visible).toBe(false);
  expect(ui.completedTaskScroll.height).toBe(1);
  const wide = completedLayout();
  expect(wide.width).toBe(63);
  expect(wide.row).toStartWith('✓ Coder: 已完成的任务');
  expect(wide.row).toEndWith('...');

  ui.setCoders([active, completed]); await flush();
  expect(ui.agentDetailScroll.visible).toBe(true);
  expect(completedLayout()).toEqual(wide);

  ui.setCoders([{ ...active, progress: '正在验证'.repeat(100) }, completed]);
  ui.setCoderDetail(active.id, { run: { activities: [{ id: 'output', kind: 'message', text: `**执行记录** ${'x'.repeat(500)}` }] } });
  await flush();
  expect(ui.coderEntryRows.has('output')).toBe(true);
  expect(completedLayout()).toEqual(wide);

  ui.setCoders([completed]); await flush();
  expect(ui.agentDetailScroll.visible).toBe(false);
  expect(completedLayout()).toEqual(wide);

  resize(120, 24); await flush();
  const compact = completedLayout();
  expect(compact.width).toBe(47);
  expect(compact.width).toBeLessThan(wide.width);

  ui.setCoders([active, completed]); await flush();
  expect(ui.agentDetailScroll.visible).toBe(false);
  expect(completedLayout()).toEqual(compact);
  resize(160, 24); await flush();
  expect(ui.agentDetailScroll.visible).toBe(true);
  expect(completedLayout()).toEqual(wide);
}, { width: 160, height: 24 }));

test('selected metrics omit unknown values and details scroll separately without changing input focus', () => screen(async ({ ui, mockInput, mockMouse, flush, captureCharFrame }) => {
  ui.selectTaskTab('agents');
  ui.setCoders([{ id: 'coder', kind: 'execution', name: 'Coder', status: 'running', task: '长任务内容'.repeat(100), model: '', totalTokens: null }]);
  ui.setText('草稿'); await flush(); const frame = captureCharFrame();
  expect(taskColumn(frame).join('\n')).not.toContain('Model '); expect(frame).not.toContain('Token ');
  await mockMouse.scroll(ui.agentDetailScroll.x + 2, ui.agentDetailScroll.y + 2, 'down'); await flush();
  expect(ui.agentDetailScroll.scrollTop).toBeGreaterThan(0); expect(ui.agentScroll.scrollTop).toBe(0);
  expect(ui.editor.focused).toBe(true); await mockInput.typeText('继续'); expect(ui.editor.plainText).toBe('草稿继续');
}, { width: 160, height: 16 }));

test('running agent detail groups tools in three rows and preserves sanitized Markdown', () => screen(async ({ ui, resize, flush, captureCharFrame }) => {
  ui.selectTaskTab('agents');
  const selected = [];
  ui.onAgentSelect = (coder) => selected.push(coder?.id);
  ui.setCoders([{ id: 'coder', agentId: 'developer', kind: 'execution', name: 'Coder', task: '修复入口', status: 'running' }]);
  ui.setText('保留草稿');
  const detail = { run: { activities: [
    { id: 'reasoning', kind: 'reasoning', text: '**先检查入口**\n内部推理长段细节不应展示' },
    { id: 'message', kind: 'message', text: '**开始检查**\u001b[2J' },
    { id: 'tool', kind: 'tool', toolName: 'Read', summary: 'hidden.txt', status: 'completed' },
    { id: 'command', kind: 'tool', toolName: 'commandExecution', input: JSON.stringify({ cmd: 'pnpm test one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen', workdir: '/project' }), output: 'first\nsecond\nthird\nfourth\nfifth\nsixth', status: 'running' },
  ] } };
  ui.setCoderDetail('coder', detail); await flush();
  const frame = captureCharFrame();
  expect(frame).toContain('Reasoning'); expect(frame).toContain('先检查入口');
  expect(frame).not.toContain('内部推理长段细节不应展示');
  expect(frame).toContain('开始检查'); expect(frame).not.toContain('**开始检查**'); expect(frame).not.toContain('\u001b');
  expect(frame).toContain('● commandExecution · Running'); expect(frame).toContain('pnpm test');
  expect(frame).not.toContain('hidden.txt');
  expect(frame).not.toContain('first'); expect(frame).not.toContain('fifth'); expect(frame).not.toContain('workdir'); expect(frame).not.toContain('点击展开');
  const rows = [...ui.coderEntryRows.values()];
  expect(rows[0].box.y).toBeLessThan(rows[1].box.y); expect(rows[1].box.y).toBeLessThan(rows[2].box.y);
  const tool = rows[2];
  expect(rows).toHaveLength(3);
  const toolFrame = () => captureCharFrame().split('\n').slice(tool.box.y, tool.box.y + 3)
    .map((line) => line.slice(tool.box.x, tool.box.x + tool.box.width).trim());
  expect(tool.box.height).toBe(3);
  expect(toolFrame()).toEqual([expect.stringMatching(/^● commandExecution · Running +2 tools$/), expect.stringMatching(/^pnpm test/), expect.stringMatching(/^\S/)]);
  expect(toolFrame()[2]).not.toContain('tools');
  resize(220, 40); await flush();
  expect(tool.box.height).toBe(3);
  expect(toolFrame()[0]).toMatch(/^● commandExecution · Running +2 tools$/);
  expect(toolFrame()[2]).toMatch(/fifteen$/);
  resize(140, 40); await flush();
  expect(toolFrame()[0]).toMatch(/^● .* · Running +2 tools$/);
  resize(200, 40); await flush();
  detail.run.activities[3].status = 'completed';
  ui.setCoders([{ id: 'coder', agentId: 'developer', kind: 'execution', name: 'Coder', task: '修复入口', status: 'running' }]);
  ui.setCoderDetail('coder', detail); await flush();
  expect(ui.coderEntryRows.get('tool')).toBe(tool); expect(tool.title.plainText).toContain('Completed');
  expect(captureCharFrame()).not.toContain('first');
  expect(selected).toEqual(['coder']); expect(ui.editor.plainText).toBe('保留草稿'); expect(ui.editor.focused).toBe(true);
  ui.setCoderDetailError('coder'); await flush(); expect(ui.coderDetailState.plainText).toContain('retrying');
  expect(ui.coderEntryRows.get('tool')).toBe(tool);
  ui.setCoders([{ id: 'other', agentId: 'developer', kind: 'execution', name: 'Other', status: 'running' }]);
  ui.setCoderDetail('coder', detail); await flush();
  expect(ui.coderEntryRows.size).toBe(0); expect(selected).toEqual(['coder', 'other']);
  ui.setCoders([]); expect(selected).toEqual(['coder', 'other', undefined]);
}, { width: 200, height: 40 }));

test('coder transcript follows new activity at the bottom and holds manual scroll across refresh and resize', () => screen(async ({ ui, mockMouse, resize, flush }) => {
  ui.selectTaskTab('agents');
  ui.setCoders([{ id: 'coder', agentId: 'developer', kind: 'execution', name: 'Coder', status: 'running' }]);
  ui.setText('草稿');
  const detail = { run: { activities: Array.from({ length: 35 }, (_, i) => ({ id: `step-${i}`, kind: 'message', text: `执行记录 ${i}` })) } };
  ui.setCoderDetail('coder', detail); await flush();
  const bottom = ui.agentDetailScroll.scrollTop; expect(bottom).toBeGreaterThan(0);
  detail.run.activities.push({ id: 'latest', kind: 'message', text: '最新一步' });
  ui.setCoderDetail('coder', detail); await flush(); expect(ui.agentDetailScroll.scrollTop).toBeGreaterThan(bottom);
  await mockMouse.scroll(ui.agentDetailScroll.x + 3, ui.agentDetailScroll.y + 3, 'up'); await flush();
  const reading = ui.agentDetailScroll.scrollTop, retained = ui.coderEntryRows.get('step-20');
  detail.run.activities.push({ id: 'newer', kind: 'message', text: '后续记录' });
  ui.setCoderDetail('coder', detail); await flush();
  expect(ui.agentDetailScroll.scrollTop).toBe(reading); expect(ui.coderEntryRows.get('step-20')).toBe(retained);
  resize(120, 24); await flush(); resize(180, 24); await flush();
  expect(ui.coderEntryRows.get('step-20')).toBe(retained); expect(ui.editor.focused).toBe(true); expect(ui.editor.plainText).toBe('草稿');
}, { width: 180, height: 24 }, { noColor: true }));


test('empty coder illustration replaces both empty notices across sidebar sizes', () => screen(async ({ ui, resize, flush, captureCharFrame }) => {
  ui.selectTaskTab('agents');
  for (const width of [100, 139, 140, 180]) {
    resize(width, 24); ui.setCoders([]); await flush();
    const frame = captureCharFrame();
    expect(frame).not.toContain('当前无 coder 记录');
    expect(frame.split('◉   ◉')).toHaveLength(2);
    expect(ui.agentScroll.visible).toBe(false); expect(ui.agentDetailScroll.visible).toBe(false);
    expect(ui.agentEmpty.x).toBe(ui.sidebar.x);
    expect(ui.agentEmpty.width).toBe(ui.sidebar.width - 1);
    ui.setCoders([{ id: 'live', status: 'running', name: 'Coder' }]); await flush();
    expect(captureCharFrame()).not.toContain('◉   ◉'); expect(ui.agentScroll.visible).toBe(true);
    expect(ui.agentDetailScroll.visible).toBe(width >= 140);
  }
}, { width: 180, height: 24 }));

const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8DA8B+MgBgAHfAD/dPQfSYAAAAASUVORK5CYII=', 'base64');

test('Ctrl+V uploads clipboard images once and waits before allowing an image-only send', () => {
  const bytes = pngBytes, uploads = [], opened = [];
  return screen(async ({ ui, mockInput, mockMouse, lines, flush, captureCharFrame }) => {
    let resolveUpload;
    ui.onPasteImage = (image) => { uploads.push(image); return new Promise((resolve) => { resolveUpload = resolve; }); };
    mockInput.pressKey('v', { ctrl: true });
    await delay(0);
    mockInput.pressKey('v', { ctrl: true }); mockInput.pressEnter();
    expect(uploads).toEqual([{ bytes, mimeType: 'image/png' }]); expect(lines).toEqual([]);
    resolveUpload({ url: '/api/chat/attachments/att_test', markdown: '![clipboard.png](/api/chat/attachments/att_test)' }); await ui.pasting;
    expect(ui.editor.plainText).toBe('[Image #1]');
    await flush();
    expect(ui.imagePreviews.visible).toBe(true);
    expect(captureCharFrame().split('\n').slice(ui.imagePreviews.y, ui.composer.y).join('')).toMatch(/[▀▄█]/);
    const [thumbnail] = ui.draftImages.values();
    await mockMouse.click(thumbnail.x + 1, thumbnail.y + 1);
    expect(opened).toEqual(['https://worklite.example/api/chat/attachments/att_test']);
    mockInput.pressEnter();
    expect(lines).toEqual(['\n![clipboard.png](/api/chat/attachments/att_test)\n']);
    expect(ui.editor.plainText).toBe(''); expect(ui.imagePreviews.visible).toBe(false);
  }, {}, { apiBase: 'https://worklite.example/api', openUrl: (url) => opened.push(url),
    clipboard: { async read() { return { status: 'read', representation: { mimeType: 'image/png', bytes } }; } } });
});

test('binary image paste uploads and text clipboard paste preserves multiline editing', () => screen(async ({ ui, renderer, mockInput, lines, flush, captureSpans }) => {
  const uploads = [];
  ui.onPasteImage = async (image) => { uploads.push(image); return { markdown: '![image](/api/chat/attachments/att_binary)' }; };
  ui.setText('前👋\t后'); mockInput.pressArrow('left');
  renderer.keyInput.processPaste(pngBytes, { kind: 'binary', mimeType: 'image/png' });
  await ui.pasting;
  expect(uploads).toHaveLength(1); expect(ui.editor.plainText).toBe('前👋\t[Image #1]后');
  await flush();
  const spans = captureSpans().lines[ui.editor.y].spans;
  const marker = spans.find(({ text }) => text === '[Image #1]');
  expect(marker?.fg).toEqual(RGBA.fromHex(ui.colors.accent));
  expect(marker?.bg).toEqual(RGBA.fromHex(ui.colors.selected));
  expect(spans.find(({ text }) => text.includes('后'))?.fg).toEqual(RGBA.fromHex(ui.colors.text));
  const end = ui.editor.cursorOffset;
  expect(end).toBe(ui.editor.editBuffer.stringIndexToCellOffset('前👋\t[Image #1]'.length));
  mockInput.pressArrow('left');
  expect(ui.editor.editBuffer.cellOffsetToStringIndex(ui.editor.cursorOffset)).toBe('前👋\t'.length);
  mockInput.pressArrow('right'); expect(ui.editor.cursorOffset).toBe(end);
  mockInput.pressBackspace();
  expect(ui.editor.plainText).toBe('前👋\t后');
  ui.editor.undo();
  ui.showModels([{ label: 'model' }], () => {}); mockInput.pressEscape(); await delay(80);
  expect(ui.editor.plainText).toBe('前👋\t[Image #1]后');
  expect(ui.imagePreviews.visible).toBe(true);
  mockInput.pressEnter();
  expect(lines).toEqual(['前👋\t\n![image](/api/chat/attachments/att_binary)\n后']);
  mockInput.pressArrow('up');
  expect(ui.editor.plainText).toBe('前👋\t[Image #1]后');
  mockInput.pressEnter(); expect(lines).toHaveLength(2); expect(lines[1]).toBe(lines[0]);
  ui.clearDraft(); mockInput.pressKey('v', { ctrl: true }); await ui.pasting;
  expect(ui.editor.plainText).toBe('第一行\n第二行'); expect(lines).toHaveLength(2);
}, {}, { clipboard: { async read() { return { status: 'read', representation: { mimeType: 'text/plain;charset=utf-8', bytes: new TextEncoder().encode('第一行\r\n第二行') } }; } } }));

test('failed and oversized image pastes preserve the draft and report errors', () => screen(async ({ ui, renderer, mockInput, flush, captureCharFrame }) => {
  let uploads = 0;
  ui.onPasteImage = async () => { uploads++; throw new Error('上传失败'); };
  ui.setText('保留草稿');
  renderer.keyInput.processPaste(pngBytes, { kind: 'binary', mimeType: 'image/png' }); await ui.pasting; await flush();
  expect(captureCharFrame()).toContain('上传失败'); expect(ui.editor.plainText).toBe('保留草稿');
  renderer.keyInput.processPaste(new Uint8Array(10 * 1024 * 1024 + 1), { kind: 'binary', mimeType: 'image/png' }); await ui.pasting; await flush();
  expect(captureCharFrame()).toContain('Image exceeds 10 MB'); expect(uploads).toBe(1);
  mockInput.pressKey('v', { ctrl: true }); await ui.pasting; await flush();
  expect(captureCharFrame()).toContain('Cannot read clipboard'); expect(ui.editor.plainText).toBe('保留草稿');
}, {}, { clipboard: { async read() { return { status: 'unsupported' }; } } }));

for (const action of ['clearDraft', 'resetConversation', 'close']) test(`image upload completing after ${action} cannot alter the new draft`, () => screen(async ({ ui, renderer }) => {
  let resolveUpload;
  ui.onPasteImage = () => new Promise((resolve) => { resolveUpload = resolve; });
  renderer.keyInput.processPaste(pngBytes, { kind: 'binary', mimeType: 'image/png' });
  await delay(0); ui[action]();
  if (action !== 'close') ui.setText('新草稿');
  resolveUpload({ markdown: '![old](/api/chat/attachments/att_old)' }); await ui.pasting;
  if (action !== 'close') expect(ui.editor.plainText).toBe('新草稿');
}));

test('bracketed file drops attach local images and the previews follow edits to the draft', async () => {
  const directory = await mkdtemp(join(import.meta.dir, '.image-drop-'));
  try {
    const first = join(directory, 'first shot.PNG');
    const second = join(directory, '截图.png');
    await Promise.all([writeFile(first, pngBytes), writeFile(second, pngBytes)]);
    await screen(async ({ ui, mockInput, lines, flush, renderer }) => {
      const uploads = [];
      ui.onPasteImage = async (image) => {
        uploads.push(image);
        return { markdown: `![${image.fileName ?? 'clipboard.png'}](/api/chat/attachments/att_${uploads.length})` };
      };
      ui.setText('看看');
      await mockInput.pasteBracketedText(first.replace(' ', '\\ ') + ' ' + pathToFileURL(second).href);
      await ui.pasting;
      await flush();
      expect(uploads).toEqual([
        { bytes: pngBytes, mimeType: 'image/png', fileName: 'first shot.PNG' },
        { bytes: pngBytes, mimeType: 'image/png', fileName: '截图.png' },
      ]);
      const previews = ui.imagePreviews.getChildren();
      expect(previews.map((preview) => preview.visible)).toEqual([true, true]);
      expect(ui.editor.plainText).toBe('看看[Image #1][Image #2]');
      mockInput.pressArrow('left'); mockInput.pressBackspace(); await flush();
      expect(ui.editor.plainText).toBe('看看[Image #2]');
      expect(previews.map((preview) => preview.visible)).toEqual([false, true]);
      ui.editor.undo(); await flush();
      expect(ui.editor.plainText).toBe('看看[Image #1][Image #2]');
      expect(previews.map((preview) => preview.visible)).toEqual([true, true]);
      ui.editor.redo(); await flush();
      expect(previews.map((preview) => preview.visible)).toEqual([false, true]);
      ui.editor.gotoBufferEnd();
      renderer.keyInput.processPaste(pngBytes, { kind: 'binary', mimeType: 'image/png' }); await ui.pasting;
      expect(ui.editor.plainText).toBe('看看[Image #2][Image #3]');
      ui.editor.undo(); await flush();
      expect(ui.editor.plainText).toBe('看看[Image #2]');
      expect(ui.imagePreviews.getChildren()[2].visible).toBe(false);
      ui.editor.redo(); await flush();
      expect(ui.imagePreviews.getChildren()[2].visible).toBe(true);
      mockInput.pressEnter();
      expect(lines).toEqual(['看看\n![截图.png](/api/chat/attachments/att_2)\n\n![clipboard.png](/api/chat/attachments/att_3)\n']);
      expect(ui.imagePreviews.visible).toBe(false);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('empty bracketed paste reads the system image clipboard and keeps markers monochrome with noColor', () => screen(async ({ ui, mockInput, flush, captureSpans, lines }) => {
  ui.onPasteImage = async () => ({ markdown: '![image](/api/chat/attachments/att_native)' });
  ui.setText('[Image #1] ');
  await mockInput.pasteBracketedText('');
  await ui.pasting;
  expect(ui.editor.plainText).toBe('[Image #1] [Image #1]');
  await flush();
  const span = captureSpans().lines[ui.editor.y].spans.find(({ text }) => text.includes('[Image #1]'));
  expect(span?.fg).toEqual(RGBA.fromHex(ui.colors.text));
  expect(span?.bg.a).toBe(0);
  mockInput.pressEnter();
  expect(lines).toEqual(['[Image #1] \n![image](/api/chat/attachments/att_native)\n']);
}, {}, { noColor: true, clipboard: { async read() {
  return { status: 'read', representation: { mimeType: 'image/png', bytes: pngBytes } };
} } }));

