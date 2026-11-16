import {
  BoxRenderable, CodeRenderable, MarkdownRenderable, RGBA, ScrollBoxRenderable, SelectRenderable,
  SyntaxStyle, TextareaRenderable, TextRenderable, createCliRenderer,
} from '@opentui/core';
import { COMMANDS, terminalText } from '../../../scripts/cli/terminal.mjs';

const palette = {
  bg: '#101318', panel: '#181d25', border: '#303946', text: '#dce3ed', muted: '#8996a8',
  accent: '#82c8bb', selected: '#253b40', error: '#ed9393', warning: '#e7c586', code: '#a7c7ef',
};

export async function createOpenTuiTerminal(settings = {}) {
  const renderer = await createCliRenderer({ stdin: settings.input, stdout: settings.output,
    exitOnCtrlC: false, consoleMode: 'disabled', screenMode: 'alternate-screen', targetFps: 30,
  });
  try { return new OpenTuiTerminal(renderer, settings); }
  catch (error) { renderer.destroy(); await renderer.closed; throw error; }
}

/** OpenTUI owns layout, editing, paste, scrolling and all terminal cell updates. */
export class OpenTuiTerminal {
  constructor(renderer, { noColor = false, env = process.env } = {}) {
    this.renderer = renderer;
    this.noColor = noColor || Boolean(env.NO_COLOR);
    this.colors = this.noColor ? { ...palette, accent: palette.text, error: palette.text, warning: palette.text, code: palette.text } : palette;
    this.closed = false; this.started = false; this.busy = false; this.serial = 0;
    this.messages = []; this.active = null; this.history = []; this.historyIndex = -1; this.historyDraft = '';
    this.onLine = () => {}; this.onInterrupt = () => {}; this.onClose = () => {};
    this.build();
  }
  get rl() { return { line: this.editor.plainText }; }
  get whenClosed() { return this.renderer.closed; }
  id(prefix) { return `worklite-${prefix}-${this.serial++}`; }
  build() {
    const r = this.renderer, c = this.colors;
    this.syntax = SyntaxStyle.fromStyles({
      default: { fg: RGBA.fromHex(c.text) },
      'markup.heading': { fg: RGBA.fromHex(c.accent), bold: true },
      'markup.heading.1': { fg: RGBA.fromHex(c.accent), bold: true },
      'markup.heading.2': { fg: RGBA.fromHex(c.accent), bold: true },
      'markup.strong': { fg: RGBA.fromHex(c.text), bold: true },
      'markup.italic': { fg: RGBA.fromHex(c.text), italic: true },
      'markup.raw': { fg: RGBA.fromHex(c.code) }, 'markup.link': { fg: RGBA.fromHex(c.accent), underline: true },
      'markup.list': { fg: RGBA.fromHex(c.accent) }, keyword: { fg: RGBA.fromHex(c.accent) },
      string: { fg: RGBA.fromHex(c.warning) }, comment: { fg: RGBA.fromHex(c.muted), italic: true },
      number: { fg: RGBA.fromHex(c.code) }, function: { fg: RGBA.fromHex(c.code) },
    }, r.nativeScene);
    this.root = new BoxRenderable(r, { id: 'worklite', width: '100%', height: '100%', flexDirection: 'column', backgroundColor: c.bg, paddingLeft: 2, paddingRight: 2 });
    r.root.add(this.root);
    this.header = new BoxRenderable(r, { height: 3, flexShrink: 0, alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' });
    this.header.add(new TextRenderable(r, { content: 'WorkLite', fg: c.text, attributes: 1 }));
    this.status = new TextRenderable(r, { content: '', fg: c.muted }); this.header.add(this.status);
    this.root.add(this.header);
    this.scroll = new ScrollBoxRenderable(r, { id: 'messages', flexGrow: 1, flexBasis: 0, minHeight: 0, width: '100%', stickyScroll: true, stickyStart: 'bottom',
      contentOptions: { flexDirection: 'column', gap: 1 }, verticalScrollbarOptions: { trackOptions: { backgroundColor: c.bg, foregroundColor: c.border } },
    });
    this.root.add(this.scroll);
    this.welcome = new TextRenderable(r, { content: '输入消息开始对话', fg: c.muted, marginTop: 1 }); this.scroll.add(this.welcome);
    this.overlay = new BoxRenderable(r, { id: 'choices', flexDirection: 'column', flexShrink: 0, visible: false, backgroundColor: c.panel, paddingLeft: 1, paddingRight: 1 });
    this.overlayTitle = new TextRenderable(r, { fg: c.muted, height: 1 }); this.overlay.add(this.overlayTitle);
    this.select = new SelectRenderable(r, { id: 'selection', height: 4, width: '100%', showDescription: false, showScrollIndicator: true,
      backgroundColor: c.panel, textColor: c.text, selectedBackgroundColor: c.selected, selectedTextColor: c.accent,
      descriptionColor: c.muted, selectedDescriptionColor: c.text, wrapSelection: true,
    });
    this.overlay.add(this.select); this.root.add(this.overlay);
    this.composer = new BoxRenderable(r, { id: 'composer', flexDirection: 'column', flexShrink: 0, border: true, borderStyle: 'rounded', borderColor: c.border,
      paddingLeft: 1, paddingRight: 1, marginTop: 1, backgroundColor: c.panel,
    });
    this.editor = new TextareaRenderable(r, { id: 'message-input', height: 2, width: '100%', textColor: c.text,
      backgroundColor: c.panel, focusedBackgroundColor: c.panel, focusedTextColor: c.text, cursorColor: c.accent,
      placeholder: '发送消息，或输入 / 查看命令', placeholderColor: c.muted, wrapMode: 'word',
      onContentChange: () => this.changed(),
    });
    this.composer.add(this.editor); this.root.add(this.composer);
    this.hint = new TextRenderable(r, { height: 2, flexShrink: 0, fg: c.muted, content: 'Enter 发送 · Ctrl+J 换行 · / 命令 · PgUp/PgDn 滚动' });
    this.root.add(this.hint);
    this.keyListener = (key) => this.keypress(key);
    this.destroyListener = () => { if (!this.closed) { this.closed = true; this.onClose(); } };
    this.resizeListener = () => this.resize();
    r.on('destroy', this.destroyListener); r.on('resize', this.resizeListener);
    this.resize();
  }
  start() {
    if (this.started || this.closed) return;
    this.started = true;
    this.renderer.keyInput.on('keypress', this.keyListener);
    this.editor.focus();
  }
  resize() {
    if (this.closed) return;
    const small = this.renderer.height < 18;
    this.header.height = small ? 1 : 3;
    this.root.paddingLeft = this.root.paddingRight = this.renderer.width < 50 ? 1 : 2;
    this.hint.height = small ? 1 : 2;
    this.hint.content = this.renderer.width < 55 ? 'Enter 发送 · Ctrl+J 换行 · / 命令' : 'Enter 发送 · Ctrl+J 换行 · / 命令 · PgUp/PgDn 滚动';
    this.resizeEditor();
    if (this.mode) this.resizeMenu();
  }
  resizeEditor() {
    const max = Math.max(1, Math.min(6, Math.floor(this.renderer.height / 4)));
    this.editor.height = Math.min(max, Math.max(this.renderer.height < 18 ? 1 : 2, this.editor.virtualLineCount || this.editor.lineCount));
  }
  changed() {
    if (!this.editor || this.closed) return;
    this.resizeEditor();
    if (this.settingText) return;
    if (this.mode === 'sessions') { this.filterSessions(); return; }
    if (this.mode === 'question') return;
    const text = this.editor.plainText;
    if (text === this.dismissedCommand) return;
    if (/^\/[^\s]*$/.test(text)) {
      const options = Object.entries(COMMANDS).filter(([command, description]) => command.startsWith(text) || description.includes(text.slice(1)))
        .map(([command, description]) => ({ name: `${command.padEnd(12)} ${description}`, description: '', value: command }));
      this.openMenu('commands', '命令 · ↑↓ 选择 · Tab 补全 · Enter 执行', options);
    } else if (this.mode === 'commands') this.dismissMenu();
  }
  openMenu(mode, title, options) {
    const previous = this.mode === mode ? this.select.getSelectedOption()?.value : undefined;
    this.mode = mode; this.overlayTitle.content = title; this.select.options = options;
    if (previous !== undefined) this.select.setSelectedIndex(Math.max(0, options.findIndex((option) => option.value === previous)));
    this.overlay.visible = true; this.resizeMenu();
  }
  resizeMenu() {
    this.select.height = Math.min(Math.max(1, this.select.options.length), Math.max(1, Math.min(6, this.renderer.height - 12)));
  }
  dismissMenu() {
    this.mode = null; this.overlay.visible = false; this.editor.placeholder = '发送消息，或输入 / 查看命令';
  }
  setText(text) {
    this.settingText = true;
    try { this.editor.setText(text); this.editor.gotoBufferEnd(); }
    finally { this.settingText = false; }
    this.resizeEditor();
  }
  clearDraft() { this.setText(''); if (this.mode === 'commands') this.dismissMenu(); }
  keypress(key) {
    if (this.closed) return;
    const stop = () => { key.preventDefault(); key.stopPropagation(); };
    // A terminal can send text, Tab and Enter in one packet, before native content callbacks run.
    if (['return', 'tab', 'up', 'down'].includes(key.name)) {
      if (this.mode === 'sessions') this.filterSessions();
      else if (!this.mode || this.mode === 'commands') this.changed();
    }
    if (key.ctrl && key.name === 'c') { stop(); this.onInterrupt(); return; }
    if (key.ctrl && key.name === 'd' && !this.editor.plainText) { stop(); this.onClose(); return; }
    if (key.name === 'escape') {
      stop();
      if (this.mode) { if (this.mode === 'commands') this.dismissedCommand = this.editor.plainText; const picker = this.mode === 'sessions'; this.dismissMenu(); if (picker) this.setText(this.pickerDraft || ''); }
      else if (this.busy && !this.editor.plainText) this.onInterrupt();
      return;
    }
    if (['pageup', 'pagedown'].includes(key.name)) { stop(); this.scroll.scrollBy(key.name === 'pageup' ? -1 : 1, 'viewport'); return; }
    if (key.ctrl && ['home', 'end'].includes(key.name)) { stop(); this.scroll.scrollTo(key.name === 'home' ? 0 : Infinity); return; }
    if ((key.ctrl && key.name === 'j') || (key.name === 'return' && (key.shift || key.meta))) { stop(); this.editor.insertText('\n'); return; }
    if (this.mode && ['up', 'down'].includes(key.name) && (this.mode !== 'question' || !this.editor.plainText)) { stop(); if (key.name === 'up') this.select.moveUp(); else this.select.moveDown(); return; }
    if (key.name === 'tab' && this.mode === 'commands') { stop(); const option = this.select.getSelectedOption(); if (option) this.setText(`${option.value} `); this.dismissMenu(); return; }
    if (key.name === 'return') {
      stop();
      if (this.mode === 'sessions') { const option = this.select.getSelectedOption(); if (option) { this.dismissMenu(); this.setText(''); this.onSessionSelect(option.value); } return; }
      if (this.mode === 'question' && !this.editor.plainText.trim()) {
        const option = this.select.getSelectedOption(); if (option) { this.dismissMenu(); this.print(`> ${option.name}`); this.onLine(option.value); } return;
      }
      if (this.mode === 'commands') { const option = this.select.getSelectedOption(); if (option) this.setText(option.value); this.dismissMenu(); }
      if (this.editor.plainText.endsWith('\\')) { this.setText(this.editor.plainText.slice(0, -1) + '\n'); return; }
      this.submit(); return;
    }
    if (['up', 'down'].includes(key.name) && !this.mode && !this.editor.plainText.includes('\n') && (!this.editor.plainText || this.historyIndex >= 0)) {
      stop();
      if (this.historyIndex < 0) this.historyDraft = this.editor.plainText;
      this.historyIndex = key.name === 'up' ? Math.min(this.history.length - 1, this.historyIndex + 1) : Math.max(-1, this.historyIndex - 1);
      this.setText(this.historyIndex < 0 ? this.historyDraft : this.history[this.historyIndex]);
    }
  }
  submit() {
    const text = this.editor.plainText;
    if (!text.trim()) return;
    if (this.busy && !text.trimStart().startsWith('/')) { this.status.content = '正在回复 · Esc 停止'; return; }
    this.history = [text, ...this.history.filter((entry) => entry !== text)].slice(0, 200); this.historyIndex = -1;
    this.dismissMenu(); this.setText('');
    if (!text.trimStart().startsWith('/')) this.print(`> ${text}`);
    this.onLine(text);
  }
  createMessage(role, content = '') {
    this.welcome.visible = false;
    const c = this.colors, r = this.renderer;
    const box = new BoxRenderable(r, { id: this.id('message'), flexDirection: 'column', flexShrink: 0, width: '100%', paddingLeft: 1,
      border: ['left'], borderColor: role === 'user' ? c.accent : c.border, paddingTop: 0, paddingBottom: 0,
    });
    box.add(new TextRenderable(r, { content: role === 'user' ? '你' : 'WorkLite', fg: role === 'user' ? c.accent : c.muted, height: 1 }));
    const body = role === 'user' ? new TextRenderable(r, { content, fg: c.text, wrapMode: 'word', width: '100%' })
      : new MarkdownRenderable(r, { content, fg: c.text, width: '100%', syntaxStyle: this.syntax, conceal: true, streaming: true,
        tableOptions: { style: 'columns', widthMode: 'full', wrapMode: 'word' },
        renderBlock: (block, context) => {
          if (block.kind !== 'code') return undefined;
          const code = context.defaultRender();
          if (!code) return undefined;
          const panel = new BoxRenderable(r, { width: '100%', flexDirection: 'column', flexShrink: 0, backgroundColor: c.panel, padding: 1 });
          panel.add(code); return panel;
        },
      });
    box.add(body); this.scroll.add(box);
    const item = { box, body, role }; this.messages.push(item); return item;
  }
  print(value = '') {
    if (this.closed) return;
    const text = terminalText(value);
    if (text.startsWith('WorkLite · /help')) return;
    this.finish();
    if (text.startsWith('> ')) { this.createMessage('user', text.slice(2)); this.scroll.scrollTo(Infinity); return; }
    this.welcome.visible = false;
    this.scroll.add(new TextRenderable(this.renderer, { id: this.id('notice'), content: text, fg: text.startsWith('错误：') || text.startsWith('失败：') ? this.colors.error : this.colors.muted, width: '100%', wrapMode: 'word', flexShrink: 0 }));
  }
  chunk(text) {
    if (this.closed || !text) return;
    this.active ??= this.createMessage('assistant');
    this.active.body.content += terminalText(text);
  }
  finish() { if (this.active) { this.active.body.streaming = false; this.active = null; } }
  setBusy(busy) {
    if (this.closed) return;
    this.busy = busy; this.status.content = busy ? '正在回复 · Esc 停止' : '';
    this.composer.borderColor = busy ? this.colors.border : this.colors.accent;
    if (busy && this.mode === 'question') this.dismissMenu();
  }
  showQuestion(question, { questionShown } = {}) {
    this.finish();
    const optionsText = (question.options || []).map((option, i) => `${i + 1}. ${option}`).join('\n');
    const last = this.messages.findLast((message) => message.role === 'assistant');
    if (optionsText && last?.body.content === `${question.question}\n${optionsText}`) last.body.content = question.question;
    if (!questionShown) this.print(question.question);
    const options = (question.options || []).map((option, i) => ({ name: option, description: '', value: String(i + 1) }));
    if (question.action === 'new_conversation') options.unshift({ name: '开始新会话', description: '', value: '/answer new' });
    if (question.recovery?.commandExecutionId) options.push({ name: '接管执行', description: '', value: '/answer adopt' });
    if (question.recovery) options.push({ name: '标记失败', description: '', value: '/answer fail' });
    if (options.length) this.openMenu('question', '等待回答 · ↑↓ 选择 · Enter 确认，也可直接输入', options);
    this.editor.placeholder = '回答问题…';
  }
  clearQuestion() { if (this.mode === 'question') this.dismissMenu(); }
  showSessions(page, { onSelect, onMore }) {
    this.finish(); this.pickerDraft = this.editor.plainText; this.setText('');
    this.sessionItems = page.items; this.onSessionSelect = (id) => id === '__more__' ? onMore?.() : onSelect(id);
    this.moreSessions = Boolean(onMore); this.filterSessions();
    this.editor.placeholder = '搜索当前页会话；Esc 返回';
  }
  filterSessions() {
    const search = this.editor.plainText.trim().toLowerCase();
    const options = this.sessionItems.filter((item) => `${item.title} ${item.id}`.toLowerCase().includes(search))
      .map((item) => ({ name: terminalText(item.title || item.id).replace(/\s+/g, ' '), description: '', value: item.id }));
    if (this.moreSessions && !search) options.push({ name: '下一页…', description: '', value: '__more__' });
    this.openMenu('sessions', options.length ? '恢复会话 · ↑↓ 选择 · Enter 恢复 · Esc 返回' : '没有匹配的会话 · Esc 返回', options);
  }
  resetConversation() {
    this.finish(); this.dismissMenu();
    for (const child of [...this.scroll.getChildren()]) { this.scroll.remove(child); child.destroyRecursively(); }
    this.messages = [];
    this.welcome = new TextRenderable(this.renderer, { content: '输入消息开始对话', fg: this.colors.muted, marginTop: 1 }); this.scroll.add(this.welcome);
    this.scroll.scrollTo(Infinity);
  }
  clear() { this.resetConversation(); }
  close() {
    if (this.closed) return;
    this.finish(); this.closed = true;
    this.renderer.keyInput.off('keypress', this.keyListener);
    this.renderer.off('resize', this.resizeListener); this.renderer.off('destroy', this.destroyListener);
    // Let in-flight syntax work finish before the native renderer tears down its worker.
    const pending = [];
    const visit = (node) => { if (node instanceof CodeRenderable) pending.push(node.highlightingDone); for (const child of node.getChildren()) visit(child); };
    visit(this.root);
    let timer;
    this.shutdown = Promise.race([Promise.allSettled(pending), new Promise((resolve) => { timer = setTimeout(resolve, 500); })])
      .finally(() => { clearTimeout(timer); this.renderer.destroy(); });
  }
}
