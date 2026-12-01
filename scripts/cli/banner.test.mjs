import assert from 'node:assert/strict';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { PassThrough } from 'node:stream';
import { bannerDepth, bannerLines, renderBanner, wordmark } from './banner.mjs';
import { ChatTerminal } from './terminal.mjs';

const tty = { isTTY: true };
test('banner emits a real RGB gradient and an explicit 256-color ramp', () => {
  for (const [env, prefix, depth] of [[{ COLORTERM: 'truecolor' }, '38;2;', 24], [{ TERM: 'xterm-256color' }, '38;5;', 8]]) {
    const banner = renderBanner({ output: tty, env });
    assert.equal(bannerDepth({ output: tty, env }), depth);
    assert.ok(banner.includes(`\x1b[${prefix}`));
    assert.ok(new Set(banner.split('\x1b[').slice(1).map((part) => part.split('m')[0])).size > 5);
    assert.equal(stripVTControlCharacters(banner), bannerLines().join('\n'));
  }
});

test('redirected, dumb, unknown, NO_COLOR and explicit no-color banners are plain character art', () => {
  for (const settings of [
    { output: { isTTY: false }, env: { COLORTERM: 'truecolor', FORCE_COLOR: '3' } },
    { output: tty, env: { TERM: 'dumb', COLORTERM: 'truecolor' } },
    { output: tty, env: {} },
    { output: tty, env: { NO_COLOR: '', COLORTERM: 'truecolor' } },
    { output: tty, env: { COLORTERM: 'truecolor' }, noColor: true },
  ]) {
    assert.equal(renderBanner(settings), bannerLines().join('\n'));
    assert.ok(!renderBanner(settings).includes('\x1b'));
  }
  for (const width of [6, 8, 30, 80]) assert.ok(bannerLines(width).every((line) => line.includes('█')));
  assert.ok(bannerLines(80).every((line) => line.startsWith(' ')));
});

test('linear interactive entry uses shared art and F1 reaches help with the draft intact', () => {
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = true; input.setRawMode = () => {}; output.isTTY = true; output.columns = 80;
  let rendered = ''; output.on('data', (value) => { rendered += value; });
  const terminal = new ChatTerminal({ input, output, env: { COLORTERM: 'truecolor' } });
  const lines = []; terminal.onLine = (line) => lines.push(line);
  try {
    terminal.print('WorkLite · /help 查看命令 · /exit 退出');
    assert.ok(rendered.includes('█')); assert.ok(rendered.includes('\x1b[38;2;'));
    terminal.start(); terminal.insert('草稿');
    input.emit('keypress', '', { name: 'f1' });
    assert.deepEqual(lines, ['/help']); assert.equal(terminal.rl.line, '草稿');
  } finally { terminal.close(); }
});


test('wider individual glyphs fit an 80-column terminal and compact art fits every smaller width', () => {
  assert.equal(wordmark[0].length, 68);
  assert.equal(wordmark.length, 5);
  for (const width of [1, 6, 8, 30, 67, 68, 80, 100]) {
    const lines = bannerLines(width);
    assert.ok(lines.every((line) => line.length <= width));
    if (width >= 68) assert.deepEqual(lines.map((line) => line.trimEnd().trimStart()), wordmark.map((line) => line.trimEnd().trimStart()));
  }
});
