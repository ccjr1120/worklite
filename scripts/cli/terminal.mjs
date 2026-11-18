import { renderBanner } from './banner.mjs';
import { queueStatus, visibleQueueEntries } from './message-queue.mjs';
import { createInterface, emitKeypressEvents, moveCursor, cursorTo, clearScreenDown } from 'node:readline';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';

export const COMMANDS = {
  '/help': '查看命令与快捷键', '/new': '开始新会话（保留旧会话）', '/sessions': '列出历史会话；可加搜索词',
  '/coders': '查看全局 coder 列表', '/transfer': '转交 coder：/transfer <coder序号或ID> <会话ID|here>',
  '/resume': '恢复会话：/resume <ID 或列表序号>', '/more': '历史会话下一页', '/history': '查看当前对话',
  '/model': '切换 Chat 模型：/model [提供商/模型或序号]',
  '/answer': '处理恢复问题：/answer new|adopt|fail',
  '/cancel': '停止当前执行', '/retry': '重连当前对话或重试未确认的提交', '/status': '查看当前状态',
  '/clear': '清屏，保留会话', '/reload': '重新启动 CLI，保留服务端任务', '/exit': '退出 CLI，保留服务端任务',
};

// Untrusted model/user strings must never inject terminal escape sequences.
// eslint-disable-next-line no-control-regex
export const terminalText = (value) => stripVTControlCharacters(String(value ?? '').replace(/\r\n?/g, '\n')).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/\r\n?/g, '\n');

/** One display marker per reply, with a hanging indent for its Markdown body.
 * Buffer only an ambiguous opening list marker, never an entire streamed line. */
export class ReplyText {
  constructor() { this.reset(); }
  reset() { this.pending = ''; this.started = false; this.lineStart = false; }
  push(text, final = false) {
    let content = text;
    let prefix = '';
    if (!this.started) {
      this.pending += text;
      if (final && !this.pending) return '';
      const first = this.pending.trimStart();
      if (!final && (!first || /^(?:[-+*•]|\d+[.)]?)$/.test(first))) return '';
      content = this.pending; this.pending = ''; this.started = true;
      prefix = first && !/^(?:[-+*•]|\d+[.)])[ \t\n]/.test(first) ? '• ' : '  ';
    }
    let output = prefix;
    for (const char of content) {
      if (this.lineStart && char !== '\n') output += '  ';
      output += char; this.lineStart = char === '\n';
    }
    return output;
  }
  finish() { const tail = this.push('', true); this.reset(); return tail; }
}

export class ChatTerminal {
  constructor({ input = process.stdin, output = process.stdout, plain = false, noColor = false, env = process.env } = {}) {
    this.input = input; this.output = output;
    this.rich = !plain && input.isTTY && output.isTTY && env.TERM !== 'dumb';
    this.color = this.rich && !noColor && !('NO_COLOR' in env);
    this.bannerSettings = { output, env, noColor: noColor || plain };
    this.tail = ''; this.pending = ''; this.busy = false; this.active = false; this.closed = false;
    this.replyText = new ReplyText();
    this.onLine = () => {}; this.onInterrupt = () => {}; this.onClose = () => {};
  }
  paint(text, code) { return this.color ? `\x1b[${code}m${text}\x1b[0m` : text; }
  label() { return this.busy ? '… > ' : '> '; }
  erase() {
    if (!this.rich || !this.active) return;
    const { rows } = this.rl.getCursorPos();
    if (rows) moveCursor(this.output, 0, -rows);
    cursorTo(this.output, 0); clearScreenDown(this.output);
    this.active = false;
  }
  redraw() {
    if (this.closed || !this.rl) return;
    this.rl.setPrompt(`${this.tail ? `${this.tail}\n` : ''}${this.paint(this.label(), this.busy ? '2' : '36')}`);
    this.rl.prompt(true); this.active = true;
  }
  print(text = '') {
    if (this.closed) return;
    const suffix = this.replyText.finish();
    if (this.rich) this.pending += suffix;
    else if (suffix) this.output.write(suffix);
    this.flush(); this.erase();
    if (this.tail) { this.output.write(`${this.tail}\n`); this.tail = ''; }
    if (text === 'WorkLite · /help 查看命令 · /exit 退出') {
      this.output.write(`${renderBanner({ ...this.bannerSettings, width: this.output.columns || 80, height: this.output.rows || 24 })}\n`);
      this.redraw(); return;
    }
    const clean = terminalText(text);
    this.output.write(`${clean.startsWith('> ') ? clean.replaceAll('\n', '\n  ') : clean}\n`);
    this.redraw();
  }
  chunk(text) {
    if (this.closed) return;
    const content = this.replyText.push(terminalText(text));
    if (!this.rich) { this.output.write(content); return; }
    this.pending += content;
    this.timer ??= setTimeout(() => this.flush(), 32);
  }
  flush() {
    clearTimeout(this.timer); this.timer = undefined;
    if (!this.pending) return;
    this.erase();
    this.tail += this.pending; this.pending = '';
    const boundary = this.tail.lastIndexOf('\n');
    if (boundary >= 0) { this.output.write(this.tail.slice(0, boundary + 1)); this.tail = this.tail.slice(boundary + 1); }
    this.redraw();
  }
  finish() {
    const suffix = this.replyText.finish();
    if (!this.rich) { if (!this.closed) this.output.write(`${suffix}\n`); return; }
    this.pending += suffix;
    this.flush(); this.erase();
    if (this.tail) this.output.write(`${this.tail}\n`);
    this.tail = ''; this.redraw();
  }
  setQueue(entries) {
    entries = visibleQueueEntries(entries);
    this.queueRows ??= new Map();
    const ids = new Set(entries.map((entry) => entry.id));
    for (const id of this.queueRows.keys()) if (!ids.has(id)) this.queueRows.delete(id);
    for (const entry of entries) {
      const row = `[${queueStatus[entry.status]}] ${entry.text}${entry.error ? ` · ${entry.error}（/retry 重试）` : ''}`;
      if (this.queueRows.get(entry.id) !== row) { this.queueRows.set(entry.id, row); this.print(row); }
    }
  }
  setBusy(busy) { this.erase(); this.busy = busy; this.redraw(); }
  insert(text) {
    this.erase();
    const clean = terminalText(text);
    const { line, cursor } = this.rl;
    this.rl.line = line.slice(0, cursor) + clean + line.slice(cursor);
    this.rl.cursor = cursor + clean.length;
    this.redraw();
  }
  clearDraft() { this.erase(); this.rl.line = ''; this.rl.cursor = 0; this.redraw(); }
  start() {
    if (!this.rich) {
      this.rl = createInterface({ input: this.input, output: this.output, terminal: false });
      let lines = [];
      this.rl.on('line', (line) => {
        if (line.endsWith('\\')) { lines.push(line.slice(0, -1)); this.output.write('· '); return; }
        const text = [...lines, line].join('\n'); lines = []; this.active = false; this.onLine(text);
      });
      this.rl.on('close', () => this.onClose());
      this.rl.on('SIGINT', () => this.onInterrupt());
      this.redraw(); return;
    }
    // Readline owns editing/history/completion; key routing keeps paste and newlines atomic.
    this.editorInput = new PassThrough();
    this.rl = createInterface({ input: this.editorInput, output: this.output, terminal: true, historySize: 200, removeHistoryDuplicates: true,
      completer: (line) => [Object.keys(COMMANDS).filter((command) => command.startsWith(line)), line],
    });
    this.wasRaw = this.input.isRaw;
    this.input.setRawMode(true); emitKeypressEvents(this.input);
    this.pasting = false; this.paste = '';
    this.keyListener = (text, key = {}) => {
      if (this.closed) return;
      if (key.name === 'paste-start') { this.pasting = true; this.paste = ''; return; }
      if (key.name === 'paste-end') { this.pasting = false; this.insert(this.paste.replace(/\r\n?/g, '\n')); this.paste = ''; return; }
      if (this.pasting) { this.paste += text || ''; return; }
      if (key.name === 'f1') { this.onLine('/help'); return; }
      if (key.ctrl && key.name === 'c') { this.onInterrupt(); return; }
      if (key.name === 'escape' && !this.rl.line) { if (this.busy) this.onInterrupt(); return; }
      if (key.ctrl && key.name === 'd' && !this.rl.line) { this.onClose(); return; }
      if ((key.ctrl && key.name === 'j') || (['return', 'enter'].includes(key.name) && (key.shift || key.meta))) { this.insert('\n'); return; }
      if (['return', 'enter'].includes(key.name)) {
        if (this.rl.line.endsWith('\\')) { this.erase(); this.rl.line = this.rl.line.slice(0, -1); this.rl.cursor = this.rl.line.length; this.insert('\n'); return; }
        const line = this.rl.line;
        if (line.trim()) {
          this.rl.history = [line, ...this.rl.history.filter((entry) => entry !== line)].slice(0, 200);
          this.rl.historyIndex = -1;
        }
        this.clearDraft(); this.print(`> ${line}`); this.onLine(line); return;
      }
      this.rl.write(text, key);
    };
    this.input.on('keypress', this.keyListener);
    this.endListener = () => this.onClose();
    this.input.on('end', this.endListener);
    this.resizeListener = () => { this.erase(); this.redraw(); };
    this.output.on('resize', this.resizeListener);
    this.output.write('\x1b[?2004h'); // Bracketed paste: pasted lines are never independent submissions.
    this.input.resume(); this.redraw();
  }
  clear() { this.erase(); if (this.rich) this.output.write('\x1b[2J\x1b[H'); this.redraw(); }
  close() {
    if (this.closed) return;
    this.finish(); this.erase(); this.closed = true;
    clearTimeout(this.timer);
    if (this.rich) {
      this.input.off('keypress', this.keyListener); this.input.off('end', this.endListener);
      this.output.off('resize', this.resizeListener);
      this.input.setRawMode(Boolean(this.wasRaw));
      this.output.write('\x1b[?2004l');
      this.input.pause(); this.editorInput.end();
    }
    this.rl?.close();
  }
}
