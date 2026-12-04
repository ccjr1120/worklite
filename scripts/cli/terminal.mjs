import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

export const COMMANDS = {
  '/new': 'Start a conversation',
  '/sessions': 'List CLI conversations',
  '/resume ID': 'Resume a CLI conversation',
  '/cancel [TASK]': 'Stop the reply or cancel a background task',
  '/reload': 'Reload the CLI',
  '/help': 'Show available commands',
  '/exit': 'Exit WorkLite',
};

export function terminalText(value) {
  return stripVTControlCharacters(String(value ?? '').replace(/\r\n?/g, '\n'))
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

export class ChatTerminal {
  constructor({ input, output, inputHistory }) {
    this.output = output;
    this.rl = createInterface({ input, output, terminal: Boolean(input.isTTY && output.isTTY), prompt: '> ', history: inputHistory });
    this.whenClosed = new Promise((resolve) => this.rl.once('close', resolve));
  }

  start() {
    let continuation = '';
    this.rl.on('line', (line) => {
      if (line.endsWith('\\')) {
        continuation += line.slice(0, -1) + '\n';
        this.rl.prompt();
        return;
      }
      const text = continuation + line;
      continuation = '';
      void Promise.resolve(this.onLine(text)).finally(() => { if (!this.closed) this.rl.prompt(); });
    });
    this.rl.on('SIGINT', () => this.onInterrupt());
    this.rl.prompt();
  }

  print(text) { this.output.write(terminalText(text) + '\n'); }
  message(text) { this.print(text); }
  progress(_id, text) { this.print(text); }
  setBusy() {}
  setDelta() {}
  setQuestion(question) {
    if (question?.options?.length) this.print(question.options.map((option, index) => `  ${index + 1}. ${option}`).join('\n'));
  }
  reset() {}
  close() { this.closed = true; this.rl.close(); }
}
