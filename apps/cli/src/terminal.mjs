import {
  BoxRenderable, MarkdownRenderable, RGBA, ScrollBoxRenderable, SelectRenderable, SyntaxStyle,
  TextareaRenderable, TextRenderable, createCliRenderer,
} from '@opentui/core';
import { terminalText } from '../../../scripts/cli/terminal.mjs';

export async function createOpenTuiTerminal(settings) {
  const renderer = await createCliRenderer({
    stdin: settings.input, stdout: settings.output, exitOnCtrlC: false,
    consoleMode: 'disabled', screenMode: 'alternate-screen',
  });
  try { return new OpenTuiTerminal(renderer, settings); }
  catch (error) { renderer.destroy(); await renderer.closed; throw error; }
}

export class OpenTuiTerminal {
  constructor(renderer, { noColor = false, inputHistory = [] } = {}) {
    this.renderer = renderer;
    this.history = inputHistory;
    this.historyIndex = -1;
    this.rows = new Map();
    const text = noColor || 'NO_COLOR' in process.env ? '#dce3ed' : '#82c8bb';
    this.syntax = SyntaxStyle.fromStyles({
      'markup.heading': { bold: true },
      'markup.strong': { bold: true },
      'markup.italic': { italic: true },
      'markup.link': { fg: RGBA.fromHex(text), underline: true },
    }, renderer.nativeScene);

    this.layout = new BoxRenderable(renderer, { flexDirection: 'column', width: '100%', height: '100%' });
    this.scroll = new ScrollBoxRenderable(renderer, {
      flexGrow: 1, flexBasis: 0, minHeight: 0, width: '100%', stickyScroll: true, stickyStart: 'bottom',
      contentOptions: { flexDirection: 'column', gap: 1 }, scrollbarOptions: { visible: false },
    });
    this.transcript = new BoxRenderable(renderer, { width: '100%', flexDirection: 'column', gap: 1, flexShrink: 0 });
    this.delta = this.markdown('');
    this.delta.visible = false;
    this.status = new TextRenderable(renderer, { content: 'Thinking…', height: 1, visible: false });
    this.tasks = new BoxRenderable(renderer, { width: '100%', flexDirection: 'column', flexShrink: 0 });
    this.scroll.add(this.transcript);
    this.scroll.add(this.delta);
    this.scroll.add(this.status);

    this.menu = new SelectRenderable(renderer, {
      width: '100%', height: 1, visible: false, showDescription: false,
      showScrollIndicator: false, wrapSelection: true,
    });
    this.editor = new TextareaRenderable(renderer, {
      width: '100%', height: 3, flexShrink: 0, placeholder: 'Message', wrapMode: 'word',
    });
    this.layout.add(this.scroll);
    this.layout.add(this.tasks);
    this.layout.add(this.menu);
    this.layout.add(this.editor);
    renderer.root.add(this.layout);
    this.keyListener = (key) => this.keypress(key);
  }

  get whenClosed() { return this.renderer.closed; }

  start() {
    this.renderer.keyInput.on('keypress', this.keyListener);
    this.editor.focus();
  }

  keypress(key) {
    const stop = () => { key.preventDefault(); key.stopPropagation(); };
    if (key.ctrl && key.name === 'c') { stop(); this.onInterrupt(); return; }
    if (key.ctrl && key.name === 'd' && !this.editor.plainText) { stop(); this.close(); return; }
    if (key.name === 'f1') { stop(); void this.onLine('/help'); return; }
    if (key.name === 'pageup' || key.name === 'pagedown') {
      stop();
      this.scroll.scrollBy(key.name === 'pageup' ? -1 : 1, 'viewport');
      return;
    }
    if ((key.ctrl && key.name === 'j') || (key.shift && key.name === 'return')) {
      stop(); this.editor.insertText('\n'); return;
    }
    if (key.name === 'return') {
      stop();
      const draft = this.editor.plainText;
      if (draft.endsWith('\\')) {
        this.editor.setText(draft.slice(0, -1) + '\n');
        return;
      }
      const choice = this.menu.visible ? this.menu.getSelectedOption() : undefined;
      const line = draft.trim() ? draft : choice?.value;
      if (!line) return;
      this.editor.setText('');
      this.historyIndex = -1;
      if (draft && !draft.startsWith('/')) this.history = [draft, ...this.history.filter((item) => item !== draft)].slice(0, 200);
      void this.onLine(line);
      return;
    }
    if ((key.name === 'up' || key.name === 'down') && (!this.editor.plainText || this.historyIndex >= 0)) {
      stop();
      if (this.menu.visible) {
        if (key.name === 'up') this.menu.moveUp();
        else this.menu.moveDown();
      } else {
        this.historyIndex = key.name === 'up' ? Math.min(this.history.length - 1, this.historyIndex + 1) : Math.max(-1, this.historyIndex - 1);
        this.editor.setText(this.history[this.historyIndex] ?? '');
      }
    }
  }

  markdown(text) {
    return new MarkdownRenderable(this.renderer, { content: text, syntaxStyle: this.syntax, conceal: true, width: '100%', flexShrink: 0 });
  }

  print(text) {
    this.transcript.add(new TextRenderable(this.renderer, { content: terminalText(text), width: '100%', wrapMode: 'word', flexShrink: 0 }));
  }

  message(text, kind) {
    if (!text) return;
    if (kind === 'input') this.print(text);
    else this.transcript.add(this.markdown(terminalText(text)));
  }

  progress(id, text) {
    let row = this.rows.get(id);
    if (!text) {
      if (row) { this.tasks.remove(row); row.destroyRecursively(); }
      this.rows.delete(id);
      return;
    }
    if (!row) {
      row = new TextRenderable(this.renderer, { content: '', width: '100%', height: 1, wrapMode: 'none' });
      this.rows.set(id, row);
      this.tasks.add(row);
    }
    row.content = terminalText(text);
  }

  setBusy(busy) { this.status.visible = busy && !this.delta.visible; }

  setDelta(text) {
    this.delta.content = terminalText(text);
    this.delta.visible = Boolean(text);
    if (text) this.status.visible = false;
  }

  setQuestion(question) {
    const options = (question?.options ?? []).map((name, index) => ({ name: terminalText(name), description: '', value: String(index + 1) }));
    this.menu.options = options;
    this.menu.height = Math.max(1, Math.min(6, options.length));
    this.menu.visible = options.length > 0;
    this.editor.placeholder = question ? 'Answer' : 'Message';
  }

  restoreDraft(text) { this.editor.setText(text); }

  reset() {
    for (const child of this.transcript.getChildren()) {
      this.transcript.remove(child);
      child.destroyRecursively();
    }
    for (const id of this.rows.keys()) this.progress(id, '');
    this.setDelta('');
    this.setQuestion(undefined);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.renderer.keyInput.off('keypress', this.keyListener);
    this.renderer.destroy();
  }
}
