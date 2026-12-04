import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

export const COMMANDS = {
  '/new': ['Start a conversation'],
  '/sessions': ['List CLI conversations', '[SEARCH]'],
  '/resume': ['Resume a CLI conversation', 'ID'],
  '/history': ['Reload the current transcript'],
  '/status': ['Show conversation status'],
  '/answer': ['Answer the current question', 'TEXT'],
  '/cancel': ['Stop the reply and clear its queue, or cancel a background task', '[TASK]'],
  '/reload': ['Reload the CLI'],
  '/help': ['Show available commands and shortcuts'],
  '/exit': ['Exit WorkLite'],
};

export function commandOptions(input) {
  return Object.entries(COMMANDS).filter(([name]) => name.startsWith(input));
}

const toolMarkers = { running: '●', completed: '✓', failed: '×', cancelled: '–' };

export function durationText(ms) {
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  const seconds = Math.floor(ms / 1_000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function toolGroupText(calls) {
  const last = calls.at(-1);
  const name = terminalText(last.name).replace(/\s+/g, ' ');
  const failed = calls.filter((call) => call.status === 'failed').length;
  const timings = calls.flatMap((call) => Number.isFinite(call.durationMs) ? [call.durationMs] : []);
  const details = [
    last.status, `${calls.length} ${calls.length === 1 ? 'call' : 'calls'}`,
    failed && (last.status !== 'failed' || failed > 1) ? `${failed} failed` : '',
    timings.length ? durationText(timings.reduce((sum, ms) => sum + ms, 0)) : '',
  ].filter(Boolean).join(' · ');
  const summary = terminalText(last.summary).replace(/\s+/g, ' ').trim();
  return { heading: `${toolMarkers[last.status]} ${name}`, details, summary };
}

export function terminalText(value) {
  return stripVTControlCharacters(String(value ?? '').replace(/\r\n?/g, '\n'))
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

export class ChatTerminal {
  constructor({ input, output, inputHistory }) {
    this.input = input;
    this.output = output;
    this.continuation = '';
    this.pendingTools = new Map();
    this.rl = createInterface({
      input, output, terminal: Boolean(input.isTTY && output.isTTY), prompt: '> ', history: inputHistory,
      completer: (line) => [line.startsWith('/') ? commandOptions(line).map(([name]) => `${name} `) : [], line],
    });
    this.onKeypress = (_text, key) => { if (key?.name === 'escape') this.onEscape(Boolean(this.rl.line || this.continuation)); };
    this.whenClosed = new Promise((resolve) => this.rl.once('close', () => {
      this.closed = true;
      this.input.off('keypress', this.onKeypress);
      resolve();
    }));
  }

  start() {
    this.rl.on('line', (line) => {
      if (line.endsWith('\\')) {
        this.continuation += line.slice(0, -1) + '\n';
        this.rl.prompt();
        return;
      }
      const text = this.continuation + line;
      this.continuation = '';
      void Promise.resolve(this.onLine(text)).finally(() => { if (!this.closed) this.rl.prompt(); });
    });
    this.rl.on('SIGINT', () => this.onInterrupt());
    this.input.on('keypress', this.onKeypress);
    this.rl.prompt();
  }

  flushTools() {
    if (!this.pendingTools.size) return;
    const { heading, details, summary } = toolGroupText([...this.pendingTools.values()]);
    this.output.write(`${heading} · ${details}${summary ? `\n  ${summary}` : ''}\n`);
    this.pendingTools.clear();
  }
  print(text) { this.flushTools(); this.output.write(terminalText(text) + '\n'); }
  message(text, _kind, replyDurationMs) {
    this.print(Number.isFinite(replyDurationMs) ? `${text}\nTook ${durationText(replyDurationMs)}` : text);
  }
  progress(_id, text) { if (text) this.output.write(terminalText(text) + '\n'); }
  tool(call) { if (call.status !== 'running') this.pendingTools.set(call.id, call); }
  setQueue(entries) {
    if (!entries.length) return;
    const lines = entries.map(({ text }) => `  ${text.split('\n')[0]}`);
    this.output.write(terminalText([`Queue (${entries.length})`, ...lines].join('\n')) + '\n');
  }
  restoreDraft(text) {
    const existing = this.continuation + (this.rl.line ?? '');
    const lines = (existing ? `${text}\n${existing}` : text).split('\n');
    const last = lines.pop();
    this.continuation = lines.length ? lines.join('\n') + '\n' : '';
    if (this.continuation) this.print(this.continuation.trimEnd());
    this.rl.write(null, { ctrl: true, name: 'u' });
    this.rl.write(last);
  }
  setBusy(busy) { if (!busy) this.flushTools(); }
  setDelta() {}
  setQuestion(question) {
    if (question?.options?.length) this.print(question.options.map((option, index) => `  ${index + 1}. ${option}`).join('\n'));
  }
  reset() { this.flushTools(); }
  close() { this.closed = true; this.rl.close(); }
}
