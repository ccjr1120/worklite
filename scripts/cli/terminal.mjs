import { agentStatusText } from './agents.mjs';
import { renderBanner } from './banner.mjs';
import { chatToolActivity, groupToolCalls, toolTranscript } from './coder-transcript.mjs';
import { queueStatus, visibleQueueEntries } from './message-queue.mjs';
import { createInterface, emitKeypressEvents, moveCursor, cursorTo, clearScreenDown } from 'node:readline';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';

export const COMMANDS = {
  '/help': 'Show commands and shortcuts', '/new': 'Start a new session (keeps history)', '/sessions': 'List or search sessions',
  '/coders': 'List workspace coders', '/transfer': 'Transfer coder: /transfer <index|id> <sessionId|here>',
  '/resume': 'Resume session: /resume <id|index>', '/more': 'Next page of sessions', '/history': 'Reload current conversation',
  '/model': 'Switch Chat model: /model [provider/model|index]',
  '/answer': 'Answer recovery prompt: /answer new|adopt|fail',
  '/cancel': 'Stop active run', '/retry': 'Reconnect or retry pending delivery', '/status': 'Show session status',
  '/clear': 'Start a new session (alias of /new)', '/reload': 'Reload CLI (keeps server tasks)', '/exit': 'Exit CLI (keeps server tasks)',
};

export const SPLIT_COMMANDS = {
  '/split': 'Open the lower chat pane',
  '/unsplit': 'Hide the lower chat pane',
};

// Untrusted model/user strings must never inject terminal escape sequences.
// eslint-disable-next-line no-control-regex
export const terminalText = (value) => stripVTControlCharacters(String(value ?? '').replace(/\r\n?/g, '\n')).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/\r\n?/g, '\n');

const tokenCount = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
export const formatTokens = (count) => count < 1_000 ? tokenCount.format(count) : `${tokenCount.format(count / 1_000)}k`;

export function chatTokenText(usage, compact = false) {
  const input = usage?.inputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  const hit = Math.min(input, usage?.cacheReadTokens ?? 0);
  const total = `Chat tokens ${formatTokens(input + output)}`;
  if (compact) return hit ? `${total} · hit ${formatTokens(hit)}` : total;
  return `${total} (miss ${formatTokens(input - hit)} · cache hit ${formatTokens(hit)} · out ${formatTokens(output)})`;
}

export function replyDurationText(ms) {
  if (!Number.isFinite(ms)) return 'Took —';
  if (ms < 1_000) return `Took ${ms} ms`;
  if (ms < 60_000) return `Took ${(ms / 1_000).toFixed(1)} s`;
  const seconds = Math.floor(ms / 1_000);
  return `Took ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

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
  constructor({ input = process.stdin, output = process.stdout, plain = false, noColor = false, env = process.env, inputHistory = [] } = {}) {
    this.input = input; this.output = output; this.inputHistory = inputHistory;
    this.rich = !plain && input.isTTY && output.isTTY && env.TERM !== 'dumb';
    this.color = this.rich && !noColor && !('NO_COLOR' in env);
    this.bannerSettings = { output, env, noColor: noColor || plain };
    this.tail = ''; this.pending = ''; this.busy = false; this.active = false; this.closed = false;
    this.replyText = new ReplyText();
    this.pendingTools = new Map();
    this.displayedTools = new Set(); this.dispatchLines = new Map();
    this.onLine = () => {}; this.onInterrupt = () => {}; this.onEscape = () => {}; this.onClose = () => {};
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
    this.flushTools();
    const suffix = this.replyText.finish();
    if (this.rich) this.pending += suffix;
    else if (suffix) this.output.write(suffix);
    this.flush(); this.erase();
    if (this.tail) { this.output.write(`${this.tail}\n`); this.tail = ''; }
    if (text.startsWith('WorkLite · /help')) {
      this.output.write(`${renderBanner({ ...this.bannerSettings, width: this.output.columns || 80, height: this.output.rows || 24 })}\n`);
      this.redraw(); return;
    }
    const clean = terminalText(text);
    this.output.write(`${clean.startsWith('> ') ? clean.replaceAll('\n', '\n  ') : clean}\n`);
    this.redraw();
  }
  chunk(text) {
    if (this.closed) return;
    this.flushTools();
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
    this.flushTools();
    const suffix = this.replyText.finish();
    if (!this.rich) { if (!this.closed) this.output.write(`${suffix}\n`); return; }
    this.pending += suffix;
    this.flush(); this.erase();
    if (this.tail) this.output.write(`${this.tail}\n`);
    this.tail = ''; this.redraw();
  }
  showToolCall(call) {
    if (this.closed) return;
    if (!this.displayedTools.has(call.id)) {
      if (this.replyText.started || this.replyText.pending) this.finish();
      this.pendingTools.set(call.id, chatToolActivity(call));
    }
    const run = call.agentInvocation;
    if (!run) return;
    const title = [run.agentName, run.task].filter(Boolean).join(': ').replace(/\s+/g, ' ').trim();
    const line = [`@${title}`, agentStatusText(run.status), run.status === 'running' && run.progress].filter(Boolean).join(' · ');
    if (line === this.dispatchLines.get(call.id)) return;
    this.dispatchLines.set(call.id, line);
    this.print(line);
  }
  flushTools() {
    if (this.closed || !this.pendingTools.size) return;
    // Linear output cannot update a printed group when replay or a late completion arrives.
    const [entry] = groupToolCalls(this.pendingTools.values());
    for (const id of this.pendingTools.keys()) this.displayedTools.add(id);
    this.pendingTools.clear();
    const { title, summary } = toolTranscript(entry);
    const cleanTitle = terminalText(title).replace(/\s+/g, ' ').trim();
    const count = `${entry.count} ${entry.count === 1 ? 'tool' : 'tools'}`;
    this.print([`${cleanTitle} · ${count}`, summary && `  ${summary}`].filter(Boolean).join('\n'));
  }
  setExecution(view) {
    if (view?.status !== 'running') this.flushTools();
  }
  resetConversation() {
    this.flushTools();
    this.displayedTools.clear(); this.dispatchLines.clear();
  }
  setReplyDuration(message) {
    this.finish();
    this.print(replyDurationText(message.replyDurationMs));
  }
  setChatUsage(usage) {
    const text = chatTokenText(usage);
    if (text === this.chatUsage) return;
    this.chatUsage = text;
    this.print(text);
  }
  setQueue(entries) {
    entries = visibleQueueEntries(entries);
    this.queueRows ??= new Map();
    const ids = new Set(entries.map((entry) => entry.id));
    for (const id of this.queueRows.keys()) if (!ids.has(id)) this.queueRows.delete(id);
    for (const entry of entries) {
      const row = `[${queueStatus[entry.status]}] ${entry.text}${entry.error ? ` · ${entry.error} (/retry)` : ''}`;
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
  restoreDraft(text) {
    this.erase();
    this.rl.historyIndex = -1;
    this.rl.line += (this.rl.line ? '\n' : '') + terminalText(text);
    this.rl.cursor = this.rl.line.length;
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
    this.rl = createInterface({ input: this.editorInput, output: this.output, terminal: true, history: [...this.inputHistory], historySize: 200, removeHistoryDuplicates: true,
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
      if (key.name === 'escape') { this.onEscape(Boolean(this.rl.line)); return; }
      if (key.ctrl && key.name === 'd' && !this.rl.line) { this.onClose(); return; }
      if ((key.ctrl && key.name === 'j') || (['return', 'enter'].includes(key.name) && (key.shift || key.meta))) { this.insert('\n'); return; }
      if (['return', 'enter'].includes(key.name)) {
        if (this.rl.line.endsWith('\\')) { this.erase(); this.rl.line = this.rl.line.slice(0, -1); this.rl.cursor = this.rl.line.length; this.insert('\n'); return; }
        const line = this.rl.line;
        if (line.trim()) {
          this.rl.history = [line, ...this.rl.history.filter((entry) => entry !== line)].slice(0, 200);
          this.rl.historyIndex = -1;
        }
        this.clearDraft(); this.onLine(line); return;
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
