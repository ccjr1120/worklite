import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ChatTerminal } from './terminal.mjs';

function terminal(t, columns = 40) {
  const previousTerm = process.env.TERM; process.env.TERM = 'xterm';
  t.after(() => { if (previousTerm === undefined) delete process.env.TERM; else process.env.TERM = previousTerm; });
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = true; input.isRaw = false; input.setRawMode = (value) => { input.isRaw = value; };
  output.isTTY = true; output.columns = columns;
  let rendered = '';
  output.on('data', (chunk) => { rendered += chunk; });
  const terminal = new ChatTerminal({ input, output, env: { TERM: 'xterm', NO_COLOR: '1' } });
  const lines = [];
  terminal.onLine = (line) => lines.push(line);
  terminal.start();
  t.after(() => terminal.close());
  const key = (text, name, extra = {}) => input.emit('keypress', text, { sequence: text, name, ...extra });
  return { terminal, input, output, lines, key, rendered: () => rendered };
}

test('bracketed multiline paste waits for Enter and submits exactly once', (t) => {
  const f = terminal(t);
  f.key('\x1b[200~', 'paste-start'); f.key('第一行', ''); f.key('\r', 'return'); f.key('第二行', ''); f.key('\x1b[201~', 'paste-end');
  assert.deepEqual(f.lines, []); assert.equal(f.terminal.rl.line, '第一行\n第二行');
  f.key('\r', 'return'); assert.deepEqual(f.lines, ['第一行\n第二行']);
});

test('Ctrl+J and backslash+Enter insert editable newlines', (t) => {
  const f = terminal(t);
  f.key('one', ''); f.key('\n', 'j', { ctrl: true }); f.key('two\\', ''); f.key('\r', 'return'); f.key('three', '');
  assert.deepEqual(f.lines, []); f.key('\r', 'return'); assert.deepEqual(f.lines, ['one\ntwo\nthree']);
});

test('stream redraw preserves draft, cursor and wrapped CJK content', (t) => {
  const f = terminal(t, 12);
  f.key('中文草稿👋 very long', ''); f.key('', 'left');
  const { line, cursor } = f.terminal.rl;
  f.terminal.chunk('你好'); f.terminal.flush(); f.terminal.chunk('，世界\n下一行'); f.terminal.flush();
  f.terminal.print('连接中断，重连中…');
  assert.equal(f.terminal.rl.line, line); assert.equal(f.terminal.rl.cursor, cursor);
  f.terminal.finish(); assert.equal(f.terminal.rl.line, line); assert.equal(f.input.isRaw, true);
});

test('busy Enter submits messages and local commands still work', (t) => {
  const f = terminal(t); f.terminal.setBusy(true); f.key('draft', ''); f.key('\r', 'return');
  assert.deepEqual(f.lines, ['draft']); assert.equal(f.terminal.rl.line, '');
  f.terminal.clearDraft(); f.key('/cancel', ''); f.key('\r', 'return'); assert.deepEqual(f.lines, ['draft', '/cancel']);
});

test('slash completion, history, EOF and interrupt use readline and restore raw mode', async (t) => {
  const f = terminal(t); let interrupted = 0, closed = 0;
  f.terminal.onInterrupt = () => interrupted++; f.terminal.onClose = () => closed++;
  f.key('/hel', ''); f.key('\t', 'tab'); await delay(1); assert.equal(f.terminal.rl.line, '/help');
  f.key('\r', 'return'); f.key('', 'up'); assert.equal(f.terminal.rl.line, '/help');
  f.terminal.clearDraft(); f.key('\x03', 'c', { ctrl: true }); assert.equal(interrupted, 1);
  f.key('\x04', 'd', { ctrl: true }); assert.equal(closed, 1);
  f.terminal.close(); assert.equal(f.input.isRaw, false); assert.equal(f.rendered().includes('\x1b[?2004l'), true);
});

test('plain mode avoids escape codes and accepts backslash continuation', (t) => {
  const input = new PassThrough(), output = new PassThrough(); input.isTTY = true; output.isTTY = true;
  let rendered = ''; output.on('data', (chunk) => { rendered += chunk; });
  const terminal = new ChatTerminal({ input, output, plain: true }); const lines = [];
  terminal.onLine = (line) => lines.push(line); terminal.start(); t.after(() => terminal.close());
  input.write('one\\\ntwo\n'); terminal.chunk('hello'); terminal.finish();
  assert.deepEqual(lines, ['one\ntwo']); assert.equal(rendered.includes('\x1b'), false);
});

test('plain replies keep one marker across split chunks and preserve Markdown interiors', (t) => {
  const input = new PassThrough(), output = new PassThrough();
  let rendered = ''; output.on('data', (chunk) => { rendered += chunk; });
  const ui = new ChatTerminal({ input, output, plain: true });
  t.after(() => ui.close());
  ui.print('> 用户第一行\n第二行');
  for (const chunk of ['回', '复\n', '\n```js\nconst x = 1;\n```\n', '| A | B |\n| - | - |\n| 1 | 2 |\n', '- 原有列表\n  - 嵌套']) ui.chunk(chunk);
  ui.finish();
  assert.equal(rendered, '> 用户第一行\n  第二行\n• 回复\n\n  ```js\n  const x = 1;\n  ```\n  | A | B |\n  | - | - |\n  | 1 | 2 |\n  - 原有列表\n    - 嵌套\n');
  assert.equal(rendered.includes('\x1b'), false);
});

test('plain opening lists wait for a split marker and do not gain a second bullet', (t) => {
  const input = new PassThrough(), output = new PassThrough();
  let rendered = ''; output.on('data', (chunk) => { rendered += chunk; });
  const ui = new ChatTerminal({ input, output, plain: true }); t.after(() => ui.close());
  ui.chunk('-'); assert.equal(rendered, '');
  ui.chunk(' 项目\n  - 子项'); ui.finish();
  ui.chunk('1'); ui.chunk('.'); ui.chunk(' 数字列表'); ui.finish();
  ui.chunk('-'); ui.finish();
  ui.chunk('新回复'); ui.finish();
  assert.equal(rendered, '  - 项目\n    - 子项\n  1. 数字列表\n• -\n• 新回复\n');
});


test('queue renderers remove consumed receipts and retain delivered messages without duplicate output', (t) => {
  const f = terminal(t);
  const waiting = { id: 'wait', status: 'delivered', text: '等待处理' };
  f.terminal.setQueue([waiting, { id: 'done', status: 'queued', text: '旧消息' }]);
  const rendered = f.rendered();
  f.terminal.setQueue([waiting, { id: 'done', status: 'consumed', text: '旧消息' }]);
  assert.deepEqual([...f.terminal.queueRows.keys()], ['wait']);
  assert.equal(f.rendered(), rendered);
  assert.doesNotMatch(f.rendered(), /Consumed/);
});

test('plain dispatch updates print each observed change once and drop progress after completion', (t) => {
  const output = new PassThrough();
  let rendered = '';
  output.on('data', (chunk) => { rendered += chunk; });
  const ui = new ChatTerminal({ input: new PassThrough(), output, plain: true });
  t.after(() => ui.close());
  const run = { agentName: 'Coder', task: '检查接口', status: 'running' };
  const call = { id: 'call', status: 'completed', mcpToolName: 'run_bg_task', agentInvocation: run };
  ui.showToolCall(call);
  ui.showToolCall(call);
  ui.showToolCall({ ...call, agentInvocation: { ...run, progress: '验证中' } });
  ui.showToolCall({ ...call, agentInvocation: { ...run, status: 'completed', progress: '验证中' } });
  assert.deepEqual(rendered.split('\n').filter((line) => line.startsWith('@')), [
    '@Coder: 检查接口 · Running', '@Coder: 检查接口 · Running · 验证中', '@Coder: 检查接口 · Completed',
  ]);
});
