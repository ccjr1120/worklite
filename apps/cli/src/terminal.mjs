import {
  BoxRenderable, MarkdownRenderable, RGBA, ScrollBoxRenderable, SelectRenderable, SyntaxStyle, TextAttributes,
  TextareaRenderable, TextRenderable, bold, createCliRenderer, fg, t,
} from '@opentui/core';
import { commandOptions, durationText, terminalText, toolGroupText } from '../../../scripts/cli/terminal.mjs';

const palette = {
  text: '#dce3ed', muted: '#8996a8', accent: '#82c8bb', border: '#4c817b',
  selection: '#253b40', error: '#ed9393', code: '#a7c7ef',
  success: '#9fd49b', running: '#e8c482', userBackground: '#1a2429',
};
const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const minSplitHeight = 16;
const tokenCount = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const graphemes = new Intl.Segmenter();
const cellWidth = (value) => globalThis.Bun.stringWidth(value);
const tokens = (value) => tokenCount.format(value).toLowerCase();
const taskMarkers = { pending: '○', running: '●', completed: '✓', failed: '×', cancelled: '–' };
const taskLabels = { pending: 'Pending', failed: 'Failed', cancelled: 'Cancelled' };
const singleLine = (text) => terminalText(text).split('\n').find((line) => line.trim())?.trim() ?? '';

function activityText(value) {
  const text = terminalText(value).replace(/\s+/g, ' ').trim();
  return text.length > 240 ? text.slice(0, 239).replace(/[\uD800-\uDBFF]$/u, '') + '…' : text;
}

function fit(text, width) {
  if (width <= 0) return '';
  if (cellWidth(text) <= width) return text;
  let clipped = '';
  let remaining = width - 1;
  for (const { segment } of graphemes.segment(text)) {
    remaining -= cellWidth(segment);
    if (remaining < 0) break;
    clipped += segment;
  }
  return clipped + '…';
}

function usageLabel(stats, width) {
  const summary = stats?.summary;
  if (!summary) return fit('Chat tokens —', width);
  const hit = summary.cacheReadTokens ?? 0;
  const miss = (summary.promptTokens ?? 0) + (summary.cacheCreationTokens ?? 0);
  const output = summary.completionTokens ?? 0;
  const count = summary.totalTokens ?? (miss + hit + output);
  const total = `Chat tokens ${summary.usageRequests || !summary.requests ? tokens(count) : '—'}`;
  const compact = `${total} · hit ${tokens(hit)}`;
  const detailed = `${total} (miss ${tokens(miss)} · cache hit ${tokens(hit)} · out ${tokens(output)})`;
  const breakdown = stats.breakdown ?? [];
  const model = breakdown[0]?.model;
  const label = model
    ? terminalText([breakdown[0].provider, model].filter(Boolean).join('/')).replace(/\s+/g, ' ')
    : '';
  const models = breakdown.length > 1 ? `${label} +${breakdown.length - 1}` : label;
  const separator = ' · ';
  const reserve = models ? Math.min(12, cellWidth(models)) + cellWidth(separator) : 0;
  const usage = summary.usageRequests
    ? [detailed, compact, total].find((part) => cellWidth(part) + reserve <= width) ?? total
    : total;
  const room = width - cellWidth(usage) - cellWidth(separator);
  return models && room >= 6 ? `${fit(models, room)}${separator}${usage}` : fit(usage, width);
}

export async function createOpenTuiTerminal(settings) {
  const renderer = await createCliRenderer({
    stdin: settings.input, stdout: settings.output, exitOnCtrlC: false,
    consoleMode: 'disabled', screenMode: 'alternate-screen',
  });
  try { return new OpenTuiTerminal(renderer, settings); }
  catch (error) { renderer.destroy(); await renderer.closed; throw error; }
}

class ChatPane {
  constructor(renderer, { noColor = false, inputHistory = [] } = {}) {
    this.renderer = renderer;
    this.history = inputHistory;
    this.historyIndex = -1;
    this.toolGroups = new Set();
    this.chatWidth = renderer.width;
    this.paneHeight = renderer.height;
    this.colors = noColor || 'NO_COLOR' in process.env
      ? {
        ...palette, accent: palette.text, border: palette.muted, error: palette.text, code: palette.text,
        success: palette.text, running: palette.text, userBackground: 'transparent',
      }
      : palette;
    const c = this.colors;
    this.syntax = SyntaxStyle.fromStyles({
      default: { fg: RGBA.fromHex(c.text) },
      'markup.heading': { fg: RGBA.fromHex(c.accent), bold: true },
      'markup.strong': { bold: true },
      'markup.italic': { italic: true },
      'markup.link': { fg: RGBA.fromHex(c.accent), underline: true },
      'markup.raw': { fg: RGBA.fromHex(c.code) },
    }, renderer.nativeScene);

    const chat = new BoxRenderable(renderer, {
      width: '100%', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0, minHeight: 0, paddingX: 1,
    });
    this.chat = chat;
    this.scroll = new ScrollBoxRenderable(renderer, {
      flexGrow: 1, flexBasis: 0, minHeight: 0, width: '100%', stickyScroll: true, stickyStart: 'bottom',
      contentOptions: { flexDirection: 'column', gap: 1 }, scrollbarOptions: { visible: false },
    });
    this.transcript = new BoxRenderable(renderer, { width: '100%', flexDirection: 'column', gap: 1, flexShrink: 0 });
    this.stream = this.messageRow('', 'note', true);
    this.stream.box.visible = false;
    this.status = new TextRenderable(renderer, { content: `${spinnerFrames[0]} Thinking…`, fg: c.muted, height: 1, visible: false });
    this.spinnerFrame = 0;
    this.title = new TextRenderable(renderer, {
      content: t`${bold(fg(c.accent)('◆ WorkLite'))}`, height: 1, flexShrink: 0, selectable: false,
    });
    this.scroll.add(this.title);
    this.scroll.add(this.transcript);
    this.scroll.add(this.stream.box);
    this.scroll.add(this.status);

    const queue = new BoxRenderable(renderer, { flexDirection: 'column', flexShrink: 0, visible: false });
    queue.add(new TextRenderable(renderer, { content: 'Queue', fg: c.muted, height: 1, flexShrink: 0 }));
    const queueScroll = new ScrollBoxRenderable(renderer, {
      width: '100%', stickyScroll: true, stickyStart: 'bottom', scrollX: false,
      scrollbarOptions: { visible: false },
    });
    const queueText = new TextRenderable(renderer, { width: '100%', fg: c.muted, wrapMode: 'none', flexShrink: 0 });
    queueScroll.focusable = false;
    queueScroll.add(queueText);
    queue.add(queueScroll);
    this.queue = { box: queue, scroll: queueScroll, text: queueText, entries: [] };

    this.menu = new SelectRenderable(renderer, {
      width: '100%', height: 1, visible: false, showDescription: false,
      showScrollIndicator: false, showSelectionIndicator: false, wrapSelection: true,
      backgroundColor: 'transparent', selectedBackgroundColor: c.selection, textColor: c.text, selectedTextColor: c.accent,
    });
    const composer = new BoxRenderable(renderer, {
      width: '100%', flexDirection: 'row', flexShrink: 0, border: true, borderStyle: 'rounded',
      borderColor: c.border, paddingX: 1,
    });
    this.composer = composer;
    composer.add(new TextRenderable(renderer, { content: t`${bold('❯')} `, fg: c.accent, width: 2, height: 1, flexShrink: 0, selectable: false }));
    this.editor = new TextareaRenderable(renderer, {
      height: 1, flexGrow: 1, flexBasis: 0, minWidth: 1, placeholder: 'Ask anything', wrapMode: 'word',
      textColor: c.text, focusedTextColor: c.text, cursorColor: c.accent, placeholderColor: c.muted,
      backgroundColor: 'transparent', focusedBackgroundColor: 'transparent',
    });
    this.editor.onContentChange = () => {
      this.resizeEditor();
      if (this.dismissedCommand !== this.editor.plainText) this.dismissedCommand = undefined;
      this.updateMenu();
    };
    composer.add(this.editor);
    this.info = new TextRenderable(renderer, {
      content: '', fg: c.muted, width: '100%', height: 1, flexShrink: 0, paddingX: 1, wrapMode: 'none', selectable: false,
    });
    chat.add(this.scroll);
    chat.add(queue);
    chat.add(this.menu);
    chat.add(composer);
    chat.add(this.info);
    this.scroll.focusable = false;
    this.menu.focusable = false;
  }

  relayout() {
    for (const group of this.toolGroups) this.renderToolGroup(group);
    this.resizeEditor();
    this.renderQueue();
    this.renderMenu();
    this.updateFooter();
  }

  setFocused(focused) {
    this.composer.borderColor = focused ? this.colors.accent : this.colors.border;
    if (focused) this.editor.focus();
    else this.editor.blur();
  }

  resizeEditor() {
    const maximum = Math.max(1, Math.min(5, Math.floor(this.paneHeight / 3)));
    const width = Math.max(1, this.chatWidth - 8);
    const lines = this.editor.editorView.measureForDimensions(width, maximum)?.lineCount ?? this.editor.lineCount;
    this.editor.height = Math.max(1, Math.min(maximum, lines));
  }

  updateFooter() {
    this.info.content = usageLabel(this.usage, Math.max(0, this.chatWidth - 4));
  }

  setChatUsage(stats) {
    this.usage = stats;
    this.updateFooter();
  }

  keypress(key) {
    const stop = () => { key.preventDefault(); key.stopPropagation(); };
    this.updateMenu();
    if (key.name === 'escape') {
      stop();
      if (this.menu.visible) {
        this.dismissedCommand = this.editor.plainText;
        this.updateMenu();
      } else {
        void this.onEscape(Boolean(this.editor.plainText));
      }
      return;
    }
    if (key.name === 'tab' && this.menu.visible) {
      stop();
      const choice = this.menu.getSelectedOption();
      if (choice) {
        this.editor.setText(`${choice.value} `);
        this.editor.gotoBufferEnd();
      }
      this.updateMenu();
      return;
    }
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
      const line = choice?.value ?? draft;
      if (!line.trim()) return;
      this.editor.setText('');
      this.historyIndex = -1;
      if (draft && !line.startsWith('/')) this.history = [draft, ...this.history.filter((item) => item !== draft)].slice(0, 200);
      void this.onLine(line);
      return;
    }
    if (key.name === 'up' || key.name === 'down') {
      if (this.menu.visible) {
        stop();
        if (key.name === 'up') this.menu.moveUp();
        else this.menu.moveDown();
      } else if (!this.editor.plainText || this.historyIndex >= 0) {
        stop();
        this.historyIndex = key.name === 'up' ? Math.min(this.history.length - 1, this.historyIndex + 1) : Math.max(-1, this.historyIndex - 1);
        this.editor.setText(this.history[this.historyIndex] ?? '');
      }
    }
  }

  messageRow(text, kind, streaming = false) {
    const r = this.renderer, c = this.colors;
    const user = kind === 'input';
    const box = new BoxRenderable(r, {
      flexDirection: 'row', width: '100%', flexShrink: 0,
      ...(user ? { backgroundColor: c.userBackground, paddingRight: 1 } : {}),
    });
    const marker = new TextRenderable(r, { content: user ? '❯ ' : '• ', fg: c.accent, width: 2, height: 1, flexShrink: 0, attributes: user ? TextAttributes.BOLD : 0 });
    const column = new BoxRenderable(r, { flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0 });
    const options = { content: terminalText(text), fg: c.text, width: '100%', flexShrink: 0, selectionBg: c.selection };
    const body = user
      ? new TextRenderable(r, { ...options, wrapMode: 'word' })
      : new MarkdownRenderable(r, {
        ...options, syntaxStyle: this.syntax, conceal: true, streaming,
        tableOptions: { style: 'columns', widthMode: 'full', wrapMode: 'word' },
        renderBlock: (block) => {
          if (block.index === 0) marker.content = block.kind === 'list' ? '  ' : '• ';
        },
      });
    column.add(body);
    box.add(marker);
    box.add(column);
    return { box, body, column };
  }

  appendTranscript(row) {
    // Keep the live tool after any message that arrived before its saved outcome.
    const active = this.activeTool;
    this.clearTool();
    this.toolGroup = undefined;
    this.transcript.add(row);
    if (active) this.tool(active);
  }

  print(text) {
    const clean = terminalText(text);
    this.appendTranscript(new TextRenderable(this.renderer, {
      content: clean, fg: clean.startsWith('Error:') ? this.colors.error : this.colors.muted,
      width: '100%', wrapMode: 'word', flexShrink: 0,
    }));
  }

  message(text, kind, replyDurationMs) {
    if (!text) return;
    const body = kind === 'input' && text.startsWith('> ') ? text.slice(2) : text;
    const row = this.messageRow(body, kind);
    if (Number.isFinite(replyDurationMs)) row.column.add(new TextRenderable(this.renderer, {
      content: `Took ${durationText(replyDurationMs)}`, fg: this.colors.muted, attributes: TextAttributes.DIM, height: 1, flexShrink: 0,
    }));
    this.appendTranscript(row.box);
  }

  /** A bordered card whose top border carries the title as "─── title ───". */
  card({ title, body }) {
    const r = this.renderer, c = this.colors;
    const frame = new BoxRenderable(r, {
      flexDirection: 'column', width: '100%', flexShrink: 0, border: true, borderStyle: 'rounded', borderColor: c.border, paddingX: 1,
      title: fit(`─── ${singleLine(title)} ───`, Math.max(1, this.chatWidth - 6)), titleAlignment: 'left',
    });
    frame.add(new MarkdownRenderable(r, {
      content: terminalText(body), fg: c.text, width: '100%', flexShrink: 0, selectionBg: c.selection,
      syntaxStyle: this.syntax, conceal: true,
      tableOptions: { style: 'columns', widthMode: 'full', wrapMode: 'word' },
    }));
    this.appendTranscript(frame);
  }

  tool(call) {
    if (!this.toolGroup) {
      const row = new TextRenderable(this.renderer, { fg: this.colors.muted, width: '100%', flexShrink: 0, wrapMode: 'none' });
      this.toolGroup = { row, calls: new Map() };
      this.toolGroups.add(this.toolGroup);
      this.transcript.add(row);
    }
    if (call.status === 'running') this.activeTool = call;
    else {
      this.toolGroup.calls.set(call.id, call);
      if (this.activeTool?.id === call.id) this.activeTool = undefined;
    }
    this.renderToolGroup(this.toolGroup);
    this.updateStatus();
  }

  renderToolGroup(group) {
    const calls = [...group.calls.values()];
    if (group === this.toolGroup && this.activeTool) calls.push(this.activeTool);
    const { heading, details, summary } = toolGroupText(calls);
    const width = this.chatWidth - 2;
    const reserve = cellWidth(details) + 3;
    const title = width > reserve + 2 ? `${fit(heading, width - reserve)} · ${details}` : fit(`${heading} · ${details}`, width);
    const c = this.colors;
    const status = calls.at(-1).status;
    const markerColor = { running: c.running, completed: c.success, failed: c.error }[status] ?? c.muted;
    // Only the leading status marker is coloured; the text stays as toolGroupText rendered it.
    const [marker, rest] = [title.slice(0, 1), title.slice(1)];
    const head = [fg(markerColor)(marker), fg(c.muted)(rest)];
    group.row.content = summary
      ? t`${head[0]}${head[1]}${fg(c.muted)(`\n  ${fit(summary, width - 2)}`)}`
      : t`${head[0]}${head[1]}`;
    group.row.height = summary ? 2 : 1;
  }

  clearTool() {
    if (!this.activeTool) return;
    this.activeTool = undefined;
    const group = this.toolGroup;
    if (group.calls.size) this.renderToolGroup(group);
    else {
      this.transcript.remove(group.row);
      group.row.destroyRecursively();
      this.toolGroups.delete(group);
      this.toolGroup = undefined;
    }
    this.updateStatus();
  }

  setQueue(entries) {
    this.queue.entries = entries;
    this.renderQueue();
  }

  renderQueue() {
    const { entries, box, scroll, text } = this.queue;
    box.visible = entries.length > 0;
    scroll.height = Math.max(1, Math.min(entries.length, 4, Math.floor(this.paneHeight / 5)));
    text.content = entries.map((entry) => `› ${fit(singleLine(entry.text), this.chatWidth - 4)}`).join('\n');
  }

  setBusy(busy) {
    this.busy = busy;
    if (!busy) this.clearTool();
    this.updateStatus();
  }

  setDelta(text) {
    this.stream.body.content = terminalText(text);
    this.stream.box.visible = Boolean(text);
    this.updateStatus();
  }

  stopSpinner() {
    clearInterval(this.spinner);
    this.spinner = undefined;
  }

  updateStatus() {
    const visible = Boolean(this.busy && !this.stream.box.visible && !this.activeTool);
    this.status.visible = visible;
    if (visible && !this.spinner) {
      this.spinner = setInterval(() => {
        this.spinnerFrame = (this.spinnerFrame + 1) % spinnerFrames.length;
        this.status.content = `${spinnerFrames[this.spinnerFrame]} Thinking…`;
      }, 80);
      this.spinner.unref?.();
    } else if (!visible && this.spinner) {
      this.stopSpinner();
    }
  }

  updateMenu() {
    const draft = this.editor.plainText;
    const prefix = /^\/\S*$/.test(draft) && draft !== this.dismissedCommand ? draft : undefined;
    if (prefix === this.menuKey) return;
    this.menuKey = prefix;
    this.menu.options = prefix ? commandOptions(prefix).map(([name, [description, args]]) => ({
      name: [name, args].filter(Boolean).join(' '), description, value: name,
    })) : [];
    this.renderMenu();
  }

  renderMenu() {
    this.menu.height = Math.max(1, Math.min(this.menu.options.length, 6, Math.floor(this.paneHeight / 4)));
    this.menu.visible = this.menu.options.length > 0;
  }

  restoreDraft(text) {
    const draft = this.editor.plainText;
    this.editor.setText(draft ? `${text}\n${draft}` : text);
    this.editor.gotoBufferEnd();
    this.historyIndex = -1;
    this.resizeEditor();
    this.updateMenu();
  }

  reset() {
    for (const child of this.transcript.getChildren()) {
      this.transcript.remove(child);
      child.destroyRecursively();
    }
    this.toolGroups.clear();
    this.toolGroup = undefined;
    this.activeTool = undefined;
    this.setDelta('');
    this.setChatUsage(undefined);
  }
}

export class OpenTuiTerminal extends ChatPane {
  constructor(renderer, settings = {}) {
    super(renderer, settings);
    this.settings = settings;
    this.activePane = this;
    this.lowerPane = undefined;
    const c = this.colors;
    this.layout = new BoxRenderable(renderer, { flexDirection: 'row', width: '100%', height: '100%' });
    this.sidebar = new BoxRenderable(renderer, {
      height: '100%', flexDirection: 'column', flexShrink: 0, padding: 1, gap: 1,
      border: ['right'], borderColor: c.border, overflow: 'hidden',
    });
    this.activeTasks = new BoxRenderable(renderer, { flexDirection: 'row', flexGrow: 1, flexBasis: 0, minHeight: 2 });
    this.sidebar.add(this.activeTasks);
    this.runningTasks = new BoxRenderable(renderer, { flexDirection: 'column', flexShrink: 0 });
    this.activeTasks.add(this.runningTasks);
    this.runningTaskList = this.createTaskList(this.runningTasks, 'Running Tasks', { flexGrow: 1, flexBasis: 0, minHeight: 1 });
    this.taskDetails = new BoxRenderable(renderer, {
      flexDirection: 'column', flexShrink: 0, border: ['left'], borderColor: c.border, paddingLeft: 1,
    });
    this.activeTasks.add(this.taskDetails);
    this.taskActivityList = this.createTaskList(this.taskDetails, 'Execution Records', { flexGrow: 1, flexBasis: 0, minHeight: 1, stickyScroll: true, stickyStart: 'bottom' }, 'word');
    this.completedTaskList = this.createTaskList(this.sidebar, 'Completed Tasks', { flexShrink: 0 });
    for (const list of [this.runningTaskList, this.completedTaskList]) {
      list.text.onMouseDown = (event) => {
        if (event.button !== 0) return;
        const taskId = list.taskIdsByRow?.[event.y - list.text.screenY];
        if (!taskId) return;
        event.preventDefault();
        event.stopPropagation();
        this.clickedTaskId = taskId;
        this.selectBackgroundTask(taskId);
      };
    }
    this.chatColumn = new BoxRenderable(renderer, {
      height: '100%', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0,
    });
    this.chatColumn.add(this.chat);
    this.focusOnClick(this);
    this.layout.add(this.sidebar);
    this.layout.add(this.chatColumn);
    renderer.root.add(this.layout);
    this.keyListener = (key) => this.keypress(key);
    this.resizeListener = () => this.applyLayout();
    this.applyLayout();
  }

  get whenClosed() { return this.renderer.closed; }

  start() {
    this.renderer.keyInput.on('keypress', this.keyListener);
    this.renderer.on('resize', this.resizeListener);
    this.editor.focus();
  }

  get panes() { return this.lowerPane ? [this, this.lowerPane] : [this]; }

  focusOnClick(pane) {
    const focus = (event) => { if (event.button === 0) this.focusPane(pane); };
    pane.chat.onMouseDown = focus;
    pane.editor.onMouseDown = focus;
  }

  focusPane(pane) {
    this.activePane = pane;
    for (const item of this.panes) item.setFocused(item === pane);
  }

  split() {
    if (!this.lowerPane) {
      if (this.renderer.height < minSplitHeight) throw new Error(`Terminal needs at least ${minSplitHeight} rows to split.`);
      this.lowerPane = new ChatPane(this.renderer, this.settings);
      this.lowerPane.title.visible = false;
      this.chatColumn.add(this.lowerPane.chat);
      this.focusOnClick(this.lowerPane);
      this.applyLayout();
    }
    this.focusPane(this.lowerPane);
    return this.lowerPane;
  }

  unsplit() {
    const pane = this.lowerPane;
    if (!pane) return;
    this.lowerPane = undefined;
    this.chatColumn.remove(pane.chat);
    pane.stopSpinner();
    pane.chat.destroyRecursively();
    this.focusPane(this);
    this.applyLayout();
  }

  applyLayout() {
    this.layoutTaskPanel();
    const height = Math.floor(this.renderer.height / this.panes.length);
    for (const pane of this.panes) {
      pane.chatWidth = this.chatWidth;
      pane.paneHeight = height;
      pane.relayout();
    }
  }

  createTaskList(parent, title, scrollOptions, wrapMode = 'none') {
    const r = this.renderer;
    const heading = new TextRenderable(r, {
      content: title, fg: this.colors.accent, height: 1, flexShrink: 0, attributes: TextAttributes.BOLD, selectable: false,
    });
    parent.add(heading);
    const scroll = new ScrollBoxRenderable(r, {
      width: '100%', scrollX: false, scrollbarOptions: { visible: false }, ...scrollOptions,
    });
    const text = new TextRenderable(r, { width: '100%', fg: this.colors.text, wrapMode, flexShrink: 0 });
    scroll.add(text);
    scroll.focusable = false;
    parent.add(scroll);
    return { heading, scroll, text };
  }

  layoutTaskPanel() {
    const { width, height } = this.renderer;
    const visible = width >= 72 && height >= 10;
    const sidebarWidth = visible ? Math.max(this.selectedTaskId ? 44 : 0, Math.floor(width * 0.3)) : 0;
    this.sidebar.width = sidebarWidth;
    this.sidebar.visible = visible;
    this.chatWidth = width - sidebarWidth;
    this.renderTaskLists();
  }

  setBackgroundTasks(snapshot) {
    this.backgroundTasks = snapshot;
    if (snapshot) {
      const clicked = this.clickedTaskId;
      if (clicked && !snapshot.running.some((task) => task.id === clicked)
        && !snapshot.completed.some((task) => task.id === clicked && task.status !== 'cancelled')) {
        this.clickedTaskId = undefined;
      }
      const taskId = this.clickedTaskId ?? snapshot.running[0]?.id;
      if (taskId !== this.selectedTaskId) {
        this.selectBackgroundTask(taskId);
        return;
      }
    }
    this.renderTaskLists();
  }

  selectBackgroundTask(taskId) {
    if (taskId === this.selectedTaskId) return;
    this.selectedTaskId = taskId;
    this.taskDetail = undefined;
    this.layoutTaskPanel();
  }

  setBackgroundTaskDetail(detail) {
    if (detail.id !== this.selectedTaskId) return;
    this.taskDetail = detail;
    this.renderTaskLists();
  }

  renderTaskLists() {
    const view = this.backgroundTasks;
    if (!this.sidebar.visible) return;
    const { width, height } = this.renderer;
    const selected = Boolean(this.selectedTaskId);
    const contentWidth = Math.max(1, width - this.chatWidth - 3);
    const runningWidth = selected ? Math.floor(contentWidth * 0.45) : contentWidth;
    this.runningTasks.width = runningWidth;
    this.activeTasks.gap = selected ? 1 : 0;
    this.taskDetails.width = contentWidth - runningWidth - this.activeTasks.gap;
    this.sidebar.gap = selected && height < 16 ? 0 : 1;
    this.taskDetails.visible = selected;

    const lines = (list, tasks, empty) => {
      const listWidth = list === this.runningTaskList ? runningWidth : contentWidth;
      const rows = [];
      const ids = [];
      for (const task of tasks ?? []) {
        const detail = taskLabels[task.status] || (Number.isFinite(task.elapsedMs) ? durationText(task.elapsedMs) : '');
        const label = detail ? ` · ${detail}` : '';
        const running = list === this.runningTaskList;
        const marker = taskMarkers[task.status];
        const prefix = `${!running && task.id === this.selectedTaskId ? '› ' : ''}${marker} `;
        const title = fit(singleLine(task.title), listWidth - cellWidth(prefix) - cellWidth(label));
        const taskId = task.status === 'cancelled' ? undefined : task.id;
        rows.push(`${prefix}${title}${label}`);
        ids.push(taskId);
        const progress = singleLine(task.progress);
        if (progress) {
          rows.push(`  ${fit(progress, listWidth - 2)}`);
          ids.push(taskId);
        }
      }
      list.taskIdsByRow = ids;
      return rows.length ? rows : [fit(empty, listWidth)];
    };
    const running = lines(this.runningTaskList, view?.running, view === undefined ? 'Loading tasks…' : view === null ? 'Tasks unavailable' : 'No running tasks');
    const completed = lines(this.completedTaskList, view?.completed, view ? 'No completed tasks' : '—');
    // Keep room for the first active task and its progress on short terminals.
    const available = this.renderer.height - 7 - Math.min(2, running.length);
    this.completedTaskList.scroll.height = Math.max(1, Math.min(3, available, completed.length));
    if (selected) {
      const detail = this.taskDetail;
      const steps = detail?.activity.map((entry) => {
        if (entry.kind === 'message') return activityText(entry.text);
        const tool = activityText(entry.tool);
        const heading = {
          running: `● ${tool} · Running`, interrupted: `○ ${tool} · Interrupted`,
          completed: `✓ ${tool}`, failed: `✗ ${tool}`,
        }[entry.status];
        return [heading, entry.input && `  Input: ${activityText(entry.input)}`,
          entry.output && `  Output: ${activityText(entry.output)}`].filter(Boolean).join('\n');
      }) ?? [];
      if (detail?.result) {
        if (detail.activity.at(-1)?.kind === 'message' && steps.at(-1) === activityText(detail.result)) steps.pop();
        steps.push(`Result\n${terminalText(detail.result)}`);
      }
      if (detail?.error) steps.push(`Error\n${terminalText(detail.error)}`);
      const activity = steps.length ? steps.join('\n') : detail ? 'No execution records' : 'Loading execution records…';
      if (activity !== this.taskActivityList.text.plainText) this.taskActivityList.text.content = activity;
    }
    const text = running.join('\n');
    const history = completed.join('\n');
    const list = this.runningTaskList;
    const selectedRow = selected ? list.taskIdsByRow.indexOf(this.selectedTaskId) : -1;
    if (text !== list.text.plainText || selectedRow !== list.selectedRow) {
      list.selectedRow = selectedRow;
      if (selectedRow < 0) list.text.content = text;
      else {
        const before = running.slice(0, selectedRow).map((row) => row + '\n').join('');
        const after = running.slice(selectedRow + 1).map((row) => '\n' + row).join('');
        list.text.content = t`${before}${bold(running[selectedRow])}${after}`;
      }
    }
    if (history !== this.completedTaskList.text.plainText) this.completedTaskList.text.content = history;
  }

  keypress(key) {
    const stop = () => { key.preventDefault(); key.stopPropagation(); };
    const pane = this.activePane;
    if (key.ctrl && key.name === 'c') { stop(); pane.onInterrupt(); return; }
    if (key.ctrl && key.name === 'd' && !pane.editor.plainText) { stop(); this.close(); return; }
    if (key.name === 'f2' && this.lowerPane) { stop(); this.focusPane(pane === this ? this.lowerPane : this); return; }
    ChatPane.prototype.keypress.call(pane, key);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopSpinner();
    this.lowerPane?.stopSpinner();
    this.renderer.keyInput.off('keypress', this.keyListener);
    this.renderer.off('resize', this.resizeListener);
    this.renderer.destroy();
  }
}
