import {
  BoxRenderable, CodeRenderable, ImageRenderable, MarkdownRenderable, RGBA, ScrollBoxRenderable, SelectRenderable,
  SyntaxStyle, StyledText, TextAttributes, TextareaRenderable, TextRenderable, createCliRenderer,
  createClipboard, createHostClipboard, createRendererClipboardAdapter, decodePasteBytes, stripAnsiSequences,
} from '@opentui/core';
import { bannerCells, bannerDepth, bannerLines } from '../../../scripts/cli/banner.mjs';
import { chatTokenText, COMMANDS, SPLIT_COMMANDS, replyDurationText, terminalText } from '../../../scripts/cli/terminal.mjs';
import { queueStatus, visibleQueueEntries } from '../../../scripts/cli/message-queue.mjs';
import { agentDetails, agentMetrics, agentStateText, agentStatusText, completedAgents, executionAgents } from '../../../scripts/cli/agents.mjs';
import { chatToolActivity, coderTranscript, groupToolCalls, toolTranscript } from '../../../scripts/cli/coder-transcript.mjs';
import { droppedImagePaths, imageThumbnail, imageTypes, maxImageBytes, readDroppedImage } from './image-paste.mjs';
import { linkPlainText, markdownLink, markdownLinks, openWebUrl, SvgPreviews } from './markdown-media.mjs';

const palette = {
  border: '#303946', text: '#dce3ed', muted: '#8996a8',
  inputBorder: '#4c817b',
  accent: '#82c8bb', success: '#91d69a', selected: '#253b40', error: '#ed9393', warning: '#e7c586', code: '#a7c7ef',
};
const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const settledStatuses = new Set(['completed', 'succeeded', 'failed', 'cancelled']);
const coderEmptyArt = ['    ╭───────╮', '  ✦ │ ◉   ◉ │', '    │  ╰─╯  │', '    ╰───┬───╯', '      ──┴──  ✧'].join('\n');
const taskHeadingRows = 1;
const completedTaskLimit = 7;
const wideTaskListWidth = 31;
const minSplitHeight = 16;
const commands = { ...COMMANDS, ...SPLIT_COMMANDS };
const segmenter = new Intl.Segmenter();
const singleLine = (value) => terminalText(value || '').replace(/\s+/g, ' ').trim();
const taskTitle = (agent) => [singleLine(agent.name), singleLine(agent.task)].filter(Boolean).join(': ') || singleLine(agent.id);
const stringWidth = (value) => globalThis.Bun.stringWidth(value);

function taskElapsedText(createdAt, now) {
  const started = Date.parse(createdAt);
  if (!Number.isFinite(started)) return '';
  const seconds = Math.max(0, Math.floor((now - started) / 1_000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function statusPanelItems(panel) {
  return panel.items.map((item) => {
    const fields = panel.columns.filter((column) => column.field !== 'title' && column.field !== 'status').map((column) => {
      let value = item[column.field] ?? item.timestamps?.[column.field] ?? item.fields?.[column.field];
      if (value == null || value === '') return '';
      if (column.display === 'shortSha') value = String(value).slice(0, 7);
      if (column.display === 'relativeTime') {
        const elapsed = taskElapsedText(value, Date.now());
        if (elapsed) value = `${elapsed} ago`;
      }
      return `${singleLine(column.label)}: ${singleLine(String(value))}`;
    }).filter(Boolean);
    return { status: singleLine(item.status) || 'unknown', title: singleLine(item.title), fields: fields.join(' · '),
      commit: singleLine(item.fields?.commitMessage), error: singleLine(item.error) };
  });
}

function takeCells(value, width) {
  let head = '', used = 0;
  for (const { segment } of segmenter.segment(value)) {
    const step = stringWidth(segment);
    if (used + step > width) break;
    head += segment; used += step;
  }
  return head;
}

function truncateEnd(value, width) {
  if (width <= 0 || !value) return '';
  if (stringWidth(value) <= width) return value;
  if (width <= 3) return '.'.repeat(width);
  return `${takeCells(value, width - 3).trimEnd()}...`;
}

const toolCountText = (count) => `${count} ${count === 1 ? 'tool' : 'tools'}`;

function toolSummaryLines(summary, width) {
  if (!summary || width <= 0) return [];
  const first = takeCells(summary, width);
  const rest = summary.slice(first.length).trimStart();
  return rest ? [first, truncateEnd(rest, width)] : [first];
}

// Select's built-in painter reserves a leading cell even with its arrow disabled.
// Keep its selection/navigation behavior, but paint single-line choices edge to edge.
class MenuSelectRenderable extends SelectRenderable {
  constructor(renderer, options, colors) {
    super(renderer, options);
    this.rowColors = Object.fromEntries(Object.entries(colors).map(([name, color]) => [name, RGBA.fromHex(color)]));
    this.firstVisible = 0;
  }
  renderSelf(buffer) {
    const [x, y] = this._paintOrigin(buffer), width = this._paintWidth, height = this._paintHeight;
    const selected = this.getSelectedIndex(), c = this.rowColors;
    this.firstVisible = Math.max(0, Math.min(this.firstVisible, this.options.length - height, selected));
    if (selected >= this.firstVisible + height) this.firstVisible = selected - height + 1;
    this.options.slice(this.firstVisible, this.firstVisible + height).forEach((option, i) => {
      const active = this.firstVisible + i === selected;
      buffer.pushScissorRect(x, y + i, width, 1);
      buffer.drawText(terminalText(option.name).replace(/[\r\n\t]/g, ' '), x, y + i, active ? c.accent : c.text, undefined, active ? 1 : 0);
      buffer.popScissorRect();
    });
  }
}

export async function createOpenTuiTerminal(settings = {}) {
  const renderer = await createCliRenderer({ stdin: settings.input, stdout: settings.output,
    exitOnCtrlC: false, consoleMode: 'disabled', screenMode: 'alternate-screen', targetFps: 30,
  });
  try { return new OpenTuiTerminal(renderer, settings); }
  catch (error) { renderer.destroy(); await renderer.closed; throw error; }
}

class ChatPane {
  constructor(renderer, { noColor = false, env = process.env, output = process.stdout, clipboard, clipboardOwner, apiBase, inputHistory = [] } = {}) {
    this.renderer = renderer;
    this.noColor = noColor || 'NO_COLOR' in env;
    this.bannerSettings = { noColor, env, output };
    this.clipboard = clipboard; this.clipboardOwner = clipboardOwner;
    this.apiBase = apiBase;
    this.colors = this.noColor ? { ...palette, accent: palette.text, success: palette.text, error: palette.text, warning: palette.text, code: palette.text } : palette;
    this.closed = false; this.busy = false; this.serial = 0;
    this.messages = []; this.messageById = new Map(); this.dispatchRows = new Map(); this.toolGroupsByCallId = new Map(); this.active = null; this.history = inputHistory.map((text) => ({ text, images: [], message: text })); this.historyIndex = -1; this.historyDraft = null;
    this.onLine = () => {}; this.onInterrupt = () => {}; this.onEscape = () => {}; this.onClose = () => {};
    this.onPasteImage = async () => { throw new Error('Image upload is not ready yet. Try again shortly.'); };
    this.draftGeneration = 0; this.draftImages = new Map(); this.nextImageNumber = 1;
    this.buildChat();
  }
  get rl() { return { line: this.editor.plainText }; }
  id(prefix) { return `${this.chat.id}-${prefix}-${this.serial++}`; }
  buildChat() {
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
    // Pair the accent with a palette background so it has the same contrast on light and dark terminals.
    this.imageMarkerStyle = this.syntax.registerStyle('draft.image', this.noColor ? {} : { fg: c.accent, bg: c.selected });
    this.chat = new BoxRenderable(r, { width: '100%', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0, minHeight: 0, overflow: 'hidden' });
    this.heading = new TextRenderable(r, { height: 1, flexShrink: 0, wrapMode: 'none', selectable: false, visible: false });
    this.chat.add(this.heading);
    this.header = new BoxRenderable(r, { height: 1, flexShrink: 0, flexDirection: 'row' });
    this.headerArt = new TextRenderable(r, { width: '100%', height: '100%', fg: c.accent, attributes: 1, wrapMode: 'none' });
    this.header.add(this.headerArt);
    this.rawInfo = 'Model unavailable';
    this.chatUsage = chatTokenText();
    this.compactChatUsage = chatTokenText(undefined, true);
    const footerOptions = { fg: c.muted, height: 1, width: '100%', paddingLeft: 1, paddingRight: 1, flexShrink: 0, wrapMode: 'none' };
    this.info = new TextRenderable(r, { ...footerOptions, content: this.rawInfo });
    this.scroll = new ScrollBoxRenderable(r, { id: this.id('messages'), flexGrow: 1, flexBasis: 0, minHeight: 0, width: '100%', stickyScroll: true, stickyStart: 'bottom',
      contentOptions: { flexDirection: 'column', gap: 1 }, scrollbarOptions: { visible: false },
    });
    this.chat.add(this.scroll);
    this.scroll.add(this.header);
    this.messageList = new BoxRenderable(r, { width: '100%', flexDirection: 'column', flexShrink: 0, gap: 1 });
    this.scroll.add(this.messageList);
    this.status = new TextRenderable(r, { id: this.id('thinking'), content: 'Thinking…', fg: c.accent, height: 1, visible: false });
    this.scroll.add(this.status);
    this.overlay = new BoxRenderable(r, { id: this.id('choices'), flexDirection: 'column', flexShrink: 0, visible: false, paddingLeft: 0, paddingRight: 0 });
    this.overlayTitle = new TextRenderable(r, { fg: c.accent, attributes: 1, height: 1 }); this.overlay.add(this.overlayTitle);
    this.select = new MenuSelectRenderable(r, { id: this.id('selection'), height: 4, width: '100%', showDescription: false, showScrollIndicator: false, showSelectionIndicator: false,
      backgroundColor: 'transparent', focusedBackgroundColor: 'transparent', selectedBackgroundColor: 'transparent', textColor: c.text, selectedTextColor: c.accent,
      descriptionColor: c.muted, selectedDescriptionColor: c.text, wrapSelection: true,
    }, c);
    this.overlay.add(this.select); this.chat.add(this.overlay);
    this.queuePanel = new BoxRenderable(r, { id: this.id('message-queue'), flexDirection: 'column', flexShrink: 0, visible: false });
    this.queueTitle = new TextRenderable(r, { content: 'Queue', fg: c.muted, height: 1, flexShrink: 0 });
    this.queuePanel.add(this.queueTitle);
    this.queueScroll = new ScrollBoxRenderable(r, { flexGrow: 1, flexBasis: 0, minHeight: 0, width: '100%', stickyScroll: true, stickyStart: 'bottom',
      contentOptions: { flexDirection: 'column' }, scrollbarOptions: { visible: false },
    });
    this.queuePanel.add(this.queueScroll); this.chat.add(this.queuePanel); this.queueRows = new Map();
    this.imagePreviews = new ScrollBoxRenderable(r, { id: this.id('draft-images'), width: '100%', flexShrink: 0, visible: false,
      scrollX: true, scrollY: false, stickyScroll: true, stickyStart: 'right',
      contentOptions: { flexDirection: 'row', gap: 1, paddingLeft: 1, paddingRight: 1 },
      verticalScrollbarOptions: { visible: false },
    });
    this.imagePreviews.focusable = false;
    this.chat.add(this.imagePreviews);
    this.composer = new BoxRenderable(r, { id: this.id('composer'), width: '100%', flexDirection: 'row', flexShrink: 0, border: ['top', 'bottom'], borderColor: c.inputBorder,
      paddingLeft: 1, paddingRight: 1, marginTop: 1,
    });
    this.prompt = new TextRenderable(r, { content: '› ', fg: c.accent, attributes: 1, width: 2, height: 1, flexShrink: 0 });
    this.editor = new TextareaRenderable(r, { id: this.id('message-input'), height: 1, flexGrow: 1, flexBasis: 0, minWidth: 1, textColor: c.text,
      backgroundColor: 'transparent', focusedBackgroundColor: 'transparent', focusedTextColor: c.text, cursorColor: c.accent,
      placeholder: 'Ask anything', placeholderColor: c.muted, wrapMode: 'word', syntaxStyle: this.syntax,
      onContentChange: () => this.changed(),
    });
    this.composer.add(this.prompt); this.composer.add(this.editor); this.chat.add(this.composer); this.chat.add(this.info);
    // Keep mouse selection and scrolling without auto-focusing the transcript or menus.
    for (const view of [this.scroll, this.queueScroll, this.select]) view.focusable = false;
  }
  setSession(id) {
    this.sessionId = id;
    this.updateHeading();
  }
  updateHeading() {
    if (!this.heading.visible) return;
    const marker = this.focused ? '› ' : '  ';
    this.heading.content = truncateEnd(marker + this.side + ' · ' + (singleLine(this.sessionId) || 'New session'), this.chatWidth);
    this.heading.fg = this.focused ? this.colors.accent : this.colors.muted;
    this.heading.attributes = this.focused ? 1 : 0;
  }
  setModelInfo(agent) {
    if (this.closed) return;
    const clean = (value) => terminalText(typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim();
    const model = clean(agent?.model), provider = clean(agent?.providerName), runtime = clean(agent?.runtime?.kind);
    const modelLabel = model ? `model ${[provider, model].filter(Boolean).join('/')}` : 'Model unconfigured';
    this.rawInfo = [modelLabel, runtime && `Runtime ${runtime}`].filter(Boolean).join(' · ');
    this.updateInfoLabel();
  }
  updateInfoLabel() {
    const width = Math.max(0, this.chatWidth - 2);
    const separator = ' · ';
    const available = width - stringWidth(separator);
    const usageTotal = this.chatUsage.split(' (', 1)[0];
    const totalWidth = stringWidth(usageTotal);
    if (available < totalWidth + 8) {
      this.info.content = truncateEnd(this.rawInfo, width);
      return;
    }
    const fullModelFits = stringWidth(this.chatUsage) + stringWidth(this.rawInfo) <= available;
    const shortUsage = stringWidth(this.compactChatUsage) <= available - 8 ? this.compactChatUsage : usageTotal;
    const usage = fullModelFits ? this.chatUsage : shortUsage;
    const model = truncateEnd(this.rawInfo, available - stringWidth(usage));
    this.info.content = `${model}${separator}${usage}`;
  }
  setChatUsage(usage) {
    const text = chatTokenText(usage);
    if (this.closed || text === this.chatUsage) return;
    this.chatUsage = text;
    this.compactChatUsage = chatTokenText(usage, true);
    this.updateInfoLabel();
  }
  layout(width, height, { split, focused }) {
    this.paneHeight = height; this.compact = split; this.focused = focused;
    this.heading.visible = split; this.header.visible = !split;
    this.composer.marginTop = split ? 0 : 1;
    this.composer.borderColor = focused ? this.colors.inputBorder : this.colors.border;
    if (width !== this.chatWidth) {
      this.chatWidth = width;
      for (const group of new Set(this.toolGroupsByCallId.values())) this.renderGroupedTool(group, width);
    }
    this.updateHeading();
    if (!split) this.resizeBanner(width);
    this.updateInfoLabel(); this.resizeControls();
  }
  resizeBanner(width) {
    const art = bannerLines(width);
    const depth = bannerDepth({ ...this.bannerSettings, capabilities: this.renderer.capabilities });
    this.header.height = art.length; this.headerArt.marginLeft = 0; this.headerArt.width = width;
    this.headerArt.content = depth ? new StyledText(bannerCells(art, depth).map(({ text, rgb, index }) => ({
      __isChunk: true, text, fg: depth === 24 ? RGBA.fromInts(...rgb) : RGBA.fromIndex(index),
    }))) : art.join('\n');
  }
  resizeControls() {
    this.resizeEditor();
    // Reserve the heading, composer borders, footer and at least one transcript row.
    let remaining = this.compact ? Math.max(0, this.paneHeight - this.editor.height - 5) : Infinity;
    remaining -= this.resizeMenu(remaining);
    remaining -= this.resizeQueue(remaining);
    this.resizeImagePreviews(remaining);
  }
  resizeEditor() {
    if (!this.editor || this.closed) return;
    const max = Math.max(1, Math.min(6, Math.floor(this.paneHeight / 4)));
    // Before the first frame and during resize the editor still has its old width.
    // Reserve the sidebar, its gap, the prompt and equal one-cell composer insets.
    const width = this.chatWidth - 4;
    const lines = this.editor.plainText ? this.editor.editorView.measureForDimensions(Math.max(1, width), max)?.lineCount ?? this.editor.lineCount : 1;
    this.editor.height = Math.min(max, Math.max(1, lines));
  }
  changed() {
    if (!this.editor || this.closed) return;
    this.updateImagePreviews();
    if (this.settingText) return;
    if (this.historyIndex >= 0) {
      if (this.editor.plainText === this.history[this.historyIndex].text) return;
      this.historyIndex = -1;
    }
    if (this.picker) { this.filterPicker(); return; }
    if (this.mode === 'question') return;
    const text = this.editor.plainText;
    if (text === this.dismissedCommand) return;
    if (/^\/[^\s]*$/.test(text)) {
      const options = Object.entries(commands).filter(([command, description]) => command.startsWith(text) || description.includes(text.slice(1)))
        .map(([command, description]) => ({ name: `${command.padEnd(12)} ${description}`, description: '', value: command }));
      this.openMenu('commands', '', options);
    } else if (this.mode === 'commands') this.dismissMenu();
  }
  openMenu(mode, title, options) {
    const previous = this.mode === mode ? this.select.getSelectedOption()?.value : undefined;
    this.mode = mode; this.overlayTitle.content = title; this.select.options = options;
    if (previous !== undefined) this.select.setSelectedIndex(Math.max(0, options.findIndex((option) => option.value === previous)));
    this.resizeControls();
  }
  resizeMenu(budget) {
    const options = this.mode ? this.select.options.length : 0;
    const titleRows = this.mode && this.overlayTitle.plainText && budget > (options ? 1 : 0) ? 1 : 0;
    const cap = Math.max(1, Math.min(6, this.paneHeight - (this.compact ? 6 : 12)));
    const optionRows = Math.min(options, cap, Math.max(0, budget - titleRows));
    this.select.height = Math.max(1, optionRows);
    this.select.visible = optionRows > 0;
    this.overlayTitle.visible = titleRows > 0;
    this.overlay.visible = optionRows + titleRows > 0;
    return optionRows + titleRows;
  }
  dismissMenu({ restoreDraft = true } = {}) {
    const picker = this.picker;
    this.picker = null;
    this.mode = null; this.overlay.visible = false; this.editor.placeholder = 'Ask anything';
    if (picker) this.setText(restoreDraft ? picker.draft.text : '', restoreDraft ? picker.draft.images : []);
    else this.resizeControls();
  }
  editorDraft() {
    return { text: this.editor.plainText, images: this.editor.extmarks.getAll() };
  }
  markImage(start, end, image) {
    this.editor.extmarks.create({ start, end, virtual: true, styleId: this.imageMarkerStyle, data: image });
  }
  setText(text, images = []) {
    this.settingText = true;
    try {
      this.editor.setText(text);
      for (const { start, end, data } of images) {
        this.markImage(start, end, data);
        this.nextImageNumber = Math.max(this.nextImageNumber, data.number + 1);
      }
      this.editor.gotoBufferEnd();
    }
    finally { this.settingText = false; }
    this.updateImagePreviews();
  }
  restoreDraft(text) {
    this.historyIndex = -1;
    const draft = this.picker?.draft ?? this.editorDraft();
    const restored = draft.text ? `${draft.text}\n${text}` : text;
    if (this.picker) this.picker.draft = { ...draft, text: restored };
    else this.setText(restored, draft.images);
  }
  clearDraft() {
    this.draftGeneration++;
    for (const preview of this.draftImages.values()) {
      this.imagePreviews.remove(preview); preview.destroy();
    }
    this.draftImages.clear();
    this.nextImageNumber = 1;
    this.imagePreviews.visible = false;
    this.setText('');
    if (this.mode === 'commands') this.dismissMenu();
  }
  resizeImagePreviews(budget) {
    const height = Math.max(1, Math.min(6, Math.floor(this.paneHeight / 4), budget - 1));
    this.imagePreviews.height = height + 1;
    this.imagePreviews.visible = this.paneHeight >= 6 && budget >= 2 && [...this.draftImages.values()].some((preview) => preview.visible);
    for (const preview of this.draftImages.values()) {
      preview.width = Math.max(1, Math.min(24, this.chatWidth - 2));
      preview.height = height;
    }
  }
  updateImagePreviews() {
    if (this.draftImages.size) {
      const attached = new Set(this.editor.extmarks.getAll().map(({ data }) => data));
      for (const [image, preview] of this.draftImages) preview.visible = !this.picker && attached.has(image);
    }
    this.resizeControls();
  }
  handleKeypress(key) {
    if (this.closed) return;
    const stop = () => { key.preventDefault(); key.stopPropagation(); };
    if (key.name === 'v' && (key.ctrl || key.meta || key.super)) {
      stop(); this.beginPaste(() => this.readClipboard()); return;
    }
    if (['left', 'right'].includes(key.name) && !key.ctrl && !key.shift && !key.meta && !key.option && !key.super && !this.editor.hasSelection()) {
      const left = key.name === 'left';
      const offset = this.editor.cursorOffset;
      const image = this.editor.extmarks.getAll().find(({ start, end }) => offset === (left ? end : start));
      if (image) {
        // Set the exact boundary so a tab next to the marker keeps its own cursor stop.
        stop(); this.editor.cursorOffset = left ? image.start : image.end; return;
      }
    }
    // A terminal can send text, Tab and Enter in one packet, before native content callbacks run.
    if (['return', 'tab', 'up', 'down'].includes(key.name)) {
      if (this.picker) this.filterPicker();
      else if (!this.mode || this.mode === 'commands') this.changed();
    }
    if (key.name === 'f1') { stop(); this.onLine('/help'); return; }
    if (key.name === 'c' && (key.ctrl || key.meta || key.super)) {
      const text = this.renderer.getSelection()?.getSelectedText() || this.editor.getSelectedText();
      if (text) { stop(); this.copying = this.copySelection(text); return; }
      if (key.ctrl && !key.shift) { stop(); this.onInterrupt(); return; }
    }
    if (key.ctrl && key.name === 'd' && !this.editor.plainText) { stop(); this.onClose(); return; }
    if (key.name === 'escape') {
      stop();
      if (this.mode) { if (this.mode === 'commands') this.dismissedCommand = this.editor.plainText; this.dismissMenu(); }
      else this.onEscape(Boolean(this.editor.plainText));
      return;
    }
    if (['pageup', 'pagedown'].includes(key.name)) { stop(); this.scroll.scrollBy(key.name === 'pageup' ? -1 : 1, 'viewport'); return; }
    if (key.ctrl && ['home', 'end'].includes(key.name)) { stop(); this.scroll.scrollTo(key.name === 'home' ? 0 : Infinity); return; }
    if ((key.ctrl && key.name === 'j') || (key.name === 'return' && (key.shift || key.meta))) { stop(); this.editor.insertText('\n'); return; }
    if (this.mode && ['up', 'down'].includes(key.name) && (this.mode !== 'question' || !this.editor.plainText)) { stop(); if (key.name === 'up') this.select.moveUp(); else this.select.moveDown(); return; }
    if (key.name === 'tab' && this.mode === 'commands') { stop(); const option = this.select.getSelectedOption(); if (option) this.setText(`${option.value} `); this.dismissMenu(); return; }
    if (key.name === 'return') {
      stop();
      if (this.picker) {
        const option = this.select.getSelectedOption();
        if (option) {
          const { onSelect } = this.picker;
          this.dismissMenu({ restoreDraft: this.mode === 'models' });
          onSelect(option.value);
        }
        return;
      }
      if (this.mode === 'question' && !this.editor.plainText.trim()) {
        const option = this.select.getSelectedOption(); if (option) { this.dismissMenu(); this.print(`> ${option.name}`); this.onLine(option.value); } return;
      }
      if (this.mode === 'commands') { const option = this.select.getSelectedOption(); if (option) this.setText(option.value); this.dismissMenu(); }
      if (this.editor.plainText.endsWith('\\')) {
        const { text, images } = this.editorDraft();
        this.setText(text.slice(0, -1) + '\n', images);
        return;
      }
      this.submit(); return;
    }
    if (['up', 'down'].includes(key.name) && !this.mode && (!this.editor.plainText || this.historyIndex >= 0)) {
      stop();
      if (this.historyIndex < 0) this.historyDraft = this.editorDraft();
      this.historyIndex = key.name === 'up' ? Math.min(this.history.length - 1, this.historyIndex + 1) : Math.max(-1, this.historyIndex - 1);
      const { text, images } = this.historyIndex < 0 ? this.historyDraft : this.history[this.historyIndex];
      this.setText(text, images);
    }
  }
  getClipboard() {
    if (this.clipboardOwner) return this.clipboardOwner.getClipboard();
    return this.clipboard ??= createClipboard({ host: createHostClipboard({ maxReadBytes: maxImageBytes }), terminal: createRendererClipboardAdapter(this.renderer) });
  }
  async readClipboard() {
    const result = await this.getClipboard().read({ preferredTypes: [...imageTypes, 'text/plain'] });
    if (result.status === 'empty') return null;
    if (result.status !== 'read') throw new Error(result.status === 'limit-exceeded' ? 'Image exceeds 10 MB.' : 'Cannot read clipboard. Use Ctrl+V in a local terminal to paste images.');
    return { bytes: result.representation.bytes, metadata: { mimeType: result.representation.mimeType } };
  }
  beginPaste(read) {
    if (this.pastePending || this.closed) return;
    const generation = this.draftGeneration, picker = this.picker;
    const isCurrent = () => !this.closed && generation === this.draftGeneration && picker === this.picker;
    const showError = (error) => {
      if (isCurrent()) this.print(`Paste failed: ${terminalText(error.message)}`);
    };
    const insertImage = async (image) => {
      const thumbnail = imageThumbnail(image);
      try {
        const { markdown, url } = await this.onPasteImage(image);
        if (!isCurrent()) return;
        const preview = new ImageRenderable(this.renderer, { source: thumbnail, flexShrink: 0 });
        preview.previewUrl = markdownLink(url, this.apiBase)?.url.href;
        this.imagePreviews.add(preview);
        const attachment = { markdown, number: this.nextImageNumber++ };
        const label = `[Image #${attachment.number}]`;
        this.editor.insertText(label);
        const end = this.editor.cursorOffset;
        this.markImage(end - label.length, end, attachment);
        this.draftImages.set(attachment, preview);
        this.updateImagePreviews();
      } finally {
        thumbnail.dispose();
      }
    };
    this.pastePending = true;
    this.pasting = (async () => {
      try {
        const paste = await read();
        if (!paste || !isCurrent()) return;
        const mimeType = paste.metadata?.mimeType?.split(';')[0];
        if (imageTypes.includes(mimeType)) {
          if (!picker) await insertImage({ bytes: paste.bytes, mimeType });
          return;
        }
        if (!paste.paths && mimeType !== 'text/plain') throw new Error('Only PNG, JPEG, GIF, and WebP images are supported.');
        const text = paste.paths ? '' : stripAnsiSequences(decodePasteBytes(paste.bytes)).replace(/\r\n?/g, '\n');
        const paths = paste.paths ?? (picker ? [] : droppedImagePaths(text));
        if (!paths.length) { this.editor.insertText(text); return; }
        for (const path of paths) {
          try {
            const image = await readDroppedImage(path);
            if (!isCurrent()) break;
            await insertImage(image);
          } catch (error) { showError(error); }
          if (!isCurrent()) break;
        }
      } catch (error) { showError(error); }
      finally { this.pastePending = false; }
    })();
  }
  async copySelection(text) {
    try {
      const result = await this.getClipboard().writeText(text, { destination: 'best-available' });
      if (result.host.status !== 'written' && result.terminal.status !== 'attempted') {
        throw new Error(result.host.status === 'failed' ? result.host.error.message : result.host.status);
      }
    } catch (error) {
      if (!this.closed) this.print(`Copy failed: ${terminalText(error.message)}`);
    }
  }
  submit() {
    if (this.pastePending) return;
    const draft = this.editorDraft();
    if (!draft.text.trim()) return;
    let text = draft.text;
    // Replace from right to left, using the buffer's cell-to-string mapping for Unicode and tabs.
    for (const { start, end, data } of [...draft.images].sort((a, b) => b.start - a.start)) {
      const from = this.editor.editBuffer.cellOffsetToStringIndex(start);
      const to = this.editor.editBuffer.cellOffsetToStringIndex(end);
      text = `${text.slice(0, from)}\n${data.markdown}\n${text.slice(to)}`;
    }
    this.history = [{ ...draft, message: text }, ...this.history.filter((entry) => entry.message !== text)].slice(0, 200);
    this.historyIndex = -1;
    this.dismissMenu(); this.clearDraft();
    this.onLine(text);
  }
  markdown(options) {
    return new MarkdownRenderable(this.renderer, {
      syntaxStyle: this.syntax, conceal: true,
      inlineHook: (spans, { source }) => {
        let explicitLinks;
        const visibleUrls = new Map();
        const rewritten = spans.flatMap((span) => {
          if (!span.link) return span.code || span.math ? span : linkPlainText(span, this.apiBase);
          const showsUrl = span.text === span.link.url;
          if (showsUrl) {
            const plain = linkPlainText({ ...span, link: undefined }, this.apiBase);
            if (plain.length > 1) {
              // The Markdown parser can include adjacent prose in an automatic link.
              explicitLinks ??= new Set(markdownLinks(source)
                .filter(({ raw }) => raw.startsWith('[') || raw.startsWith('<'))
                .map(({ href }) => href));
              if (!explicitLinks.has(span.link.url)) return plain;
            }
          }
          const href = markdownLink(span.link.url, this.apiBase)?.url.href;
          if (!href) return { ...span, link: undefined };
          visibleUrls.set(href, showsUrl || visibleUrls.get(href));
          return { ...span, link: { url: href }, text: showsUrl ? href : span.text };
        });
        if (this.renderer.capabilities?.hyperlinks === false) {
          for (const [href, visible] of visibleUrls) {
            if (!visible) rewritten.push({ text: '\n', code: false }, { text: href, link: { url: href }, code: false }, { text: '\n', code: false });
          }
        }
        return rewritten;
      },
      ...options,
    });
  }
  createMessage(role, content = '') {
    const c = this.colors, r = this.renderer;
    const box = new BoxRenderable(r, { id: this.id('message'), flexDirection: 'row', flexShrink: 0, width: '100%' });
    // A separate gutter keeps the source, Markdown nesting and wrapped lines intact.
    const marker = new TextRenderable(r, { content: role === 'user' ? '> ' : '• ', fg: c.accent, width: 2, flexShrink: 0 });
    const column = new BoxRenderable(r, { flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0 });
    const bodyOptions = { fg: c.text, selectable: true, selectionBg: c.selected, selectionFg: c.text, width: '100%', flexShrink: 0 };
    const userLinks = role === 'user' ? markdownLinks(content) : [];
    const body = role === 'user' && !userLinks.length ? new TextRenderable(r, { ...bodyOptions, content, wrapMode: 'word' })
      : this.markdown({ ...bodyOptions, content, streaming: role !== 'user',
        tableOptions: { style: 'columns', widthMode: 'full', wrapMode: 'word' },
        renderBlock: (block, context) => {
          // Native lists already have markers. This also updates when an incomplete
          // streamed paragraph becomes a list, without inserting text into Markdown.
          if (block.index === 0 && role !== 'user') marker.content = block.kind === 'list' ? '  ' : '• ';
          if (block.kind !== 'code') return undefined;
          const code = context.defaultRender();
          if (!code) return undefined;
          const panel = new BoxRenderable(r, { width: '100%', flexDirection: 'column', flexShrink: 0, padding: 1 });
          panel.add(code); return panel;
        },
      });
    const previews = new SvgPreviews(r, this.apiBase);
    column.add(body); column.add(previews); box.add(marker); box.add(column); this.messageList.add(box);
    const item = { box, marker, body, role, previews, column }; this.messages.push(item);
    if (userLinks.length) previews.update(userLinks);
    return item;
  }
  print(value = '') {
    if (this.closed) return;
    const text = terminalText(value);
    if (text.startsWith('WorkLite · /help')) return;
    this.finish();
    if (text.startsWith('> ')) { this.createMessage('user', text.slice(2)); this.scroll.scrollTo(Infinity); return; }
    const chunks = linkPlainText({ __isChunk: true, text }, this.apiBase);
    const content = chunks.some((chunk) => chunk.link) ? new StyledText(chunks) : text;
    this.messageList.add(new TextRenderable(this.renderer, { id: this.id('notice'), content, fg: /^(?:Error:|Failed:|错误：|失败：)/.test(text) ? this.colors.error : this.colors.muted, width: '100%', wrapMode: 'word', flexShrink: 0 }));
  }
  // A final snapshot can revise an earlier stream. Keep one native node per message ID,
  // including interleaved Agent updates, instead of appending the full replacement text.
  updateMessage(message, { streaming = false } = {}) {
    if (this.closed) return;
    const content = terminalText(message.content);
    let item = this.messageById.get(message.id);
    if (!item) {
      if (!content.trim()) return;
      this.finish(); item = this.createMessage('assistant');
      this.messageById.set(message.id, item);
    }
    this.active = item;
    item.body.content = content;
    if (!streaming) item.previews.update(markdownLinks(content));
    if (this.busy && streaming) this.setStatus('Replying…');
  }
  setReplyDuration(message) {
    const item = this.messageById.get(message.id);
    if (this.closed || !item) return;
    if (this.active === item) this.finish();
    if (!item.duration) {
      item.duration = new TextRenderable(this.renderer, { fg: this.colors.muted, wrapMode: 'word', flexShrink: 0 });
      item.column.add(item.duration);
    }
    item.duration.content = replyDurationText(message.replyDurationMs);
  }
  showToolCall(call) {
    if (this.closed) return;
    let group = this.toolGroupsByCallId.get(call.id);
    if (!group) {
      group = this.lastToolGroup;
      if (!group || this.messageList.getChildren().at(-1) !== group.box) {
        group = { ...this.createGroupedToolRow(), calls: new Map() };
        this.messageList.add(group.box);
        this.lastToolGroup = group;
      }
      this.toolGroupsByCallId.set(call.id, group);
    }
    group.calls.set(call.id, chatToolActivity(call));
    [group.entry] = groupToolCalls(group.calls.values());
    this.renderGroupedTool(group, this.chatWidth);
    if (call.agentInvocation) this.renderAgentDispatch(call, group.box);
  }
  renderAgentDispatch(call, parent) {
    const invocation = call.agentInvocation;
    const status = agentStatusText(invocation.status);
    const title = taskTitle({ id: invocation.agentId, name: invocation.agentName, task: invocation.task });
    let row = this.dispatchRows.get(call.id);
    if (!row) {
      row = new TextRenderable(this.renderer, { fg: this.colors.muted, width: '100%', wrapMode: 'word', flexShrink: 0 });
      parent.add(row);
      this.dispatchRows.set(call.id, row);
    }
    const detail = invocation.status === 'running' && invocation.progress;
    const content = [`@${title}`, status, detail].filter(Boolean).join(' · ');
    if (row.content !== content) row.content = content;
  }
  createGroupedToolRow() {
    const options = { width: '100%', wrapMode: 'none', flexShrink: 0 };
    const box = new BoxRenderable(this.renderer, { flexDirection: 'column', width: '100%', flexShrink: 0 });
    const title = new TextRenderable(this.renderer, { ...options, height: 1 });
    const body = new TextRenderable(this.renderer, { ...options, height: 1, paddingLeft: 2 });
    box.add(title); box.add(body);
    return { box, title, body };
  }
  renderGroupedTool(row, width, tool = toolTranscript(row.entry)) {
    const status = ` · ${singleLine(tool.status)}`;
    const heading = (room) => stringWidth(status) < room
      ? `${truncateEnd(singleLine(`● ${row.entry.toolName}`), room - stringWidth(status))}${status}`
      : truncateEnd(singleLine(tool.title), room);
    const label = toolCountText(row.entry.count), room = width - stringWidth(label) - 1;
    const titleFg = RGBA.fromHex(row.entry.status === 'failed' ? this.colors.error : this.colors.accent);
    // Keep the count on the title row; drop it only when the row cannot also fit the status.
    if (room > stringWidth(status) + 2) {
      const head = heading(room);
      row.title.content = new StyledText([
        { __isChunk: true, text: `${head}${' '.repeat(width - stringWidth(head) - stringWidth(label))}`, fg: titleFg },
        { __isChunk: true, text: label, fg: RGBA.fromHex(this.colors.muted) },
      ]);
    } else row.title.content = new StyledText([{ __isChunk: true, text: heading(width), fg: titleFg }]);
    const lines = toolSummaryLines(singleLine(tool.summary), width - 2);
    row.body.fg = this.colors.muted;
    row.body.content = lines.join('\n');
    row.body.height = lines.length;
    row.body.visible = lines.length > 0;
  }
  chunk(text) {
    if (this.closed || !text) return;
    this.active ??= this.createMessage('assistant');
    this.active.body.content += terminalText(text);
    if (this.busy) this.setStatus('Replying…');
  }
  finish() {
    if (!this.active) return;
    this.active.body.streaming = false;
    if (!this.closed) this.active.previews.update(markdownLinks(this.active.body.content));
    this.active = null;
  }
  setStatus(text) {
    this.statusText = text;
    this.status.content = `${spinnerFrames[this.spinnerFrame ?? 0]} ${text}`;
  }
  stopSpinner() {
    clearInterval(this.spinnerTimer); this.spinnerTimer = undefined;
  }
  setBusy(busy) {
    if (this.closed) return;
    const wasBusy = this.busy;
    this.busy = busy; this.status.visible = busy;
    if (busy) {
      if (!this.spinnerTimer) this.spinnerFrame = 0;
      if (!wasBusy) this.setStatus('Thinking…');
      // Mutate only the status node; OpenTUI diffs terminal cells and preserves input focus/cursor.
      this.spinnerTimer ??= setInterval(() => {
        this.spinnerFrame = (this.spinnerFrame + 1) % spinnerFrames.length;
        this.setStatus(this.statusText);
      }, 80);
      this.spinnerTimer.unref?.();
    } else this.stopSpinner();
    if (busy && this.mode === 'question') this.dismissMenu();
  }
  showQuestion(question, { questionShown } = {}) {
    if (this.picker) this.dismissMenu();
    this.finish();
    const optionsText = (question.options || []).map((option, i) => `${i + 1}. ${option}`).join('\n');
    const last = this.messages.findLast((message) => message.role === 'assistant');
    if (optionsText && last?.body.content === `${question.question}\n${optionsText}`) last.body.content = question.question;
    if (!questionShown) this.createMessage('assistant', terminalText(question.question)).body.streaming = false;
    const options = (question.options || []).map((option, i) => ({ name: option, description: '', value: String(i + 1) }));
    if (question.action === 'new_conversation') options.unshift({ name: 'Start new session', description: '', value: '/answer new' });
    if (question.recovery?.commandExecutionId) options.push({ name: 'Adopt execution', description: '', value: '/answer adopt' });
    if (question.recovery) options.push({ name: 'Mark failed', description: '', value: '/answer fail' });
    if (options.length) this.openMenu('question', 'Select Answer', options);
    this.editor.placeholder = 'Answer question…';
  }
  clearQuestion() { if (this.mode === 'question') this.dismissMenu(); }
  resizeQueue(budget) {
    const rows = Math.min(budget, this.queueRows.size + 1, Math.max(2, Math.min(6, Math.floor(this.paneHeight / 4))));
    this.queuePanel.height = rows;
    this.queueTitle.visible = rows >= 2;
    this.queuePanel.visible = this.queueRows.size > 0 && rows > 0;
    return this.queuePanel.visible ? rows : 0;
  }
  setExecution(view) {
    if (this.closed) return;
    this.execution = view;
    this.onExecution?.();
  }
  setQueue(entries) {
    entries = visibleQueueEntries(entries);
    if (this.closed) return;
    const ids = new Set(entries.map((entry) => entry.id));
    for (const [id, row] of this.queueRows) {
      if (ids.has(id)) continue;
      this.queueScroll.remove(row); row.destroyRecursively(); this.queueRows.delete(id);
    }
    for (const entry of entries) {
      let row = this.queueRows.get(entry.id);
      if (!row) {
        row = new TextRenderable(this.renderer, { width: '100%', wrapMode: 'word', flexShrink: 0, fg: this.colors.muted });
        this.queueScroll.add(row); this.queueRows.set(entry.id, row);
      }
      const marker = entry.status === 'delivered' ? '>' : `[${queueStatus[entry.status]}]`;
      row.content = terminalText(`${marker} ${entry.text}${entry.error ? ` · ${entry.error} (/retry)` : ''}`);
    }
    this.resizeControls();
  }
  showSessions(page, { onSelect, onMore }) {
    const options = page.items.map((item) => ({ name: singleLine(item.title || item.id), description: '', value: item.id, searchText: `${item.title} ${item.id}` }));
    this.showPicker('sessions', 'Sessions', 'Search sessions…', options, (id) => id === '__more__' ? onMore?.() : onSelect(id), onMore);
  }
  showModels(models, onSelect) {
    const options = models.map(({ label, current }) => ({ name: `${label}${current ? ' (current)' : ''}`, description: '', value: label, searchText: label }));
    this.showPicker('models', 'Chat Model', 'Search models…', options, onSelect);
  }
  showPicker(mode, title, placeholder, options, onSelect, onMore) {
    this.finish();
    const draft = this.picker?.draft ?? this.editorDraft();
    this.picker = { mode, title, options, onSelect, onMore, draft };
    this.setText('');
    this.editor.placeholder = placeholder;
    this.filterPicker();
  }
  filterPicker() {
    const { mode, title, options, onMore } = this.picker;
    const search = this.editor.plainText.trim().toLowerCase();
    const matches = options.filter((option) => option.searchText.toLowerCase().includes(search));
    if (onMore && !search) matches.push({ name: 'Load more…', description: '', value: '__more__' });
    this.openMenu(mode, matches.length ? title : '', matches);
  }
  resetConversation() {
    this.draftGeneration++;
    this.finish(); this.dismissMenu();
    this.setExecution(null); this.setQueue([]); this.setChatUsage();
    for (const child of [...this.messageList.getChildren()]) { this.messageList.remove(child); child.destroyRecursively(); }
    this.messages = []; this.messageById.clear(); this.dispatchRows.clear(); this.toolGroupsByCallId.clear();
    this.lastToolGroup = undefined;
    this.scroll.scrollTo(Infinity);
  }
  clear() { this.resetConversation(); }
}

/** One OpenTUI renderer owns focus, layout and the workspace task sidebar. */
export class OpenTuiTerminal extends ChatPane {
  constructor(renderer, settings) {
    super(renderer, settings);
    this.settings = settings;
    this.activePane = this;
    this.panes = [this];
    this.splitOpen = false;
    this.completedItems = [];
    this.taskTab = 'agents';
    this.buildWorkspace();
  }
  get whenClosed() { return this.renderer.closed; }
  buildWorkspace() {
    const r = this.renderer, c = this.colors;
    this.root = new BoxRenderable(r, { id: 'worklite', width: '100%', height: '100%', flexDirection: 'column', paddingLeft: 0, paddingRight: 0 });
    let pressedLink;
    const linkAt = (event) => event.target?.previewUrl ?? r.getLinkAt(event.x, event.y);
    this.root.onMouseDown = (event) => {
      pressedLink = null;
      if (event.button !== 0 || Object.values(event.modifiers).some(Boolean)) return;
      const url = linkAt(event);
      if (url) pressedLink = { url, x: event.x, y: event.y };
    };
    this.root.onMouseDrag = this.root.onMouseScroll = () => { pressedLink = null; };
    this.root.onMouseUp = async (event) => {
      const press = pressedLink;
      pressedLink = null;
      if (!press || event.button !== 0 || Object.values(event.modifiers).some(Boolean)
        || event.x !== press.x || event.y !== press.y || linkAt(event) !== press.url) return;
      const link = markdownLink(press.url);
      if (!link) return;
      try { await (this.settings.openUrl ?? openWebUrl)(link.url.href); }
      catch (error) { this.activePane.print(`Failed to open link: ${terminalText(error.message)}`); }
    };
    r.root.add(this.root);
    this.body = new BoxRenderable(r, { flexDirection: 'row', flexGrow: 1, flexBasis: 0, minHeight: 0, width: '100%' });
    this.root.add(this.body);
    this.sidebar = new BoxRenderable(r, { id: 'agents', width: 32, height: '100%', flexShrink: 0, flexDirection: 'column',
      marginRight: 1, paddingLeft: 0, paddingRight: 0, border: ['right'], borderColor: c.inputBorder,
    });
    const tabs = new BoxRenderable(r, { flexDirection: 'row', height: 1, flexShrink: 0, gap: 1 });
    this.taskTabs = new Map();
    for (const [id, label] of [['status', 'Status'], ['agents', 'Running Task']]) {
      const tab = new TextRenderable(r, { content: label, height: 1, paddingX: 1, selectable: false });
      tab.onMouseDown = (event) => { if (event.button === 0) { event.preventDefault(); this.selectTaskTab(id); } };
      tabs.add(tab); this.taskTabs.set(id, tab);
    }
    this.sidebar.add(tabs);
    this.statusScroll = new ScrollBoxRenderable(r, { width: '100%', flexGrow: 1, flexBasis: 0, minHeight: 0,
      contentOptions: { flexDirection: 'column', gap: 1 }, scrollbarOptions: { visible: false } });
    this.panelNotice = new TextRenderable(r, { content: 'Loading status monitors…', fg: c.muted, flexShrink: 0 });
    this.statusScroll.add(this.panelNotice);
    this.sidebar.add(this.statusScroll);
    this.panelCards = new Map();
    this.agentMetrics = new TextRenderable(r, { fg: c.muted, height: 2, width: '100%', wrapMode: 'none', flexShrink: 0, visible: false });
    this.sidebar.add(this.agentMetrics);
    this.agentColumns = new BoxRenderable(r, { flexDirection: 'row', flexGrow: 1, flexBasis: 0, minHeight: 0, width: '100%' });
    this.agentDetailScroll = new ScrollBoxRenderable(r, { flexGrow: 1, flexBasis: 0, minWidth: 0, height: '100%', paddingLeft: 1, paddingRight: 1,
      stickyScroll: true, stickyStart: 'bottom', contentOptions: { flexDirection: 'column', gap: 1 }, scrollbarOptions: { visible: false } });
    this.agentDetail = new TextRenderable(r, { fg: c.text, width: '100%', wrapMode: 'word', flexShrink: 0 });
    this.agentDetailScroll.add(this.agentDetail);
    this.coderEntryRows = new Map();
    this.coderDetailState = new TextRenderable(r, { fg: c.muted, width: '100%', wrapMode: 'word', flexShrink: 0 });
    this.agentDetailScroll.add(this.coderDetailState);
    this.agentList = new BoxRenderable(r, { flexDirection: 'column', height: '100%', flexShrink: 0, minWidth: 0 });
    const heading = { width: '100%', fg: c.accent, attributes: 1, height: 1, flexShrink: 0 };
    this.runningTasks = new BoxRenderable(r, { width: '100%', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minHeight: 0 });
    this.agentEmpty = new BoxRenderable(r, { flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' });
    this.agentEmpty.add(new TextRenderable(r, { content: coderEmptyArt, fg: c.accent, width: 15, height: 5, wrapMode: 'none', selectable: false }));
    this.agentScroll = new ScrollBoxRenderable(r, { flexGrow: 1, flexBasis: 0, minHeight: 0, width: '100%',
      contentOptions: { flexDirection: 'column' }, scrollbarOptions: { visible: false },
    });
    this.completedTasks = new BoxRenderable(r, { width: '100%', flexDirection: 'column', flexShrink: 0, visible: false });
    this.completedTasks.add(new TextRenderable(r, { ...heading, content: 'Completed Tasks' }));
    this.completedTaskScroll = new ScrollBoxRenderable(r, { width: '100%', flexShrink: 0,
      scrollbarOptions: { visible: false }, contentOptions: { flexDirection: 'column' },
    });
    this.completedTaskLabels = new TextRenderable(r, { width: '100%', flexShrink: 0, fg: c.muted,
      wrapMode: 'none', selectable: false,
    });
    this.completedTaskScroll.add(this.completedTaskLabels);
    this.completedTasks.add(this.completedTaskScroll);
    this.runningTasks.add(this.agentScroll); this.runningTasks.add(this.agentEmpty);
    this.agentList.add(this.runningTasks);
    this.agentColumns.add(this.agentList); this.agentColumns.add(this.agentDetailScroll);
    this.sidebar.add(this.agentColumns); this.sidebar.add(this.completedTasks); this.body.add(this.sidebar);
    this.chatColumn = new BoxRenderable(r, { flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0, height: '100%' });
    this.body.add(this.chatColumn);
    this.attachPane(this, 'Upper');
    for (const view of [this.statusScroll, this.agentScroll, this.agentDetailScroll, this.completedTaskScroll]) view.focusable = false;
    this.agentRows = new Map(); this.setExecution(null);
    this.keyListener = (key) => this.keypress(key);
    this.pasteListener = (event) => {
      const pane = this.activePane;
      const mimeType = event.metadata?.mimeType?.split(';')[0];
      const isImage = imageTypes.includes(mimeType);
      const isText = !pane.picker && !isImage && event.metadata?.kind !== 'binary';
      const paths = isText ? droppedImagePaths(stripAnsiSequences(decodePasteBytes(event.bytes))) : [];
      // Some terminals signal a native paste with an empty bracketed paste when there is only an image.
      const readClipboard = isText && event.bytes.length === 0;
      if (!isImage && !paths.length && !readClipboard) return;
      event.preventDefault(); event.stopPropagation();
      if (!pane.picker) pane.beginPaste(() => readClipboard ? pane.readClipboard() : paths.length ? { paths } : event);
    };
    this.destroyListener = () => {
      if (this.closed) return;
      for (const pane of this.panes) { pane.closed = true; pane.stopSpinner(); }
      this.onClose();
    };
    this.resizeListener = () => this.resize();
    this.capabilitiesListener = () => {
      this.resize();
      for (const { body } of [...this.panes.flatMap((pane) => pane.messages), ...this.coderEntryRows.values()]) {
        body.rerunInlineHook?.(() => true);
      }
    };
    this.focusListener = () => {
      if (this.started && !this.closed) this.activePane.editor.focus();
    };
    r.on('destroy', this.destroyListener); r.on('resize', this.resizeListener); r.on('capabilities', this.capabilitiesListener);
    r.on('focus', this.focusListener);
  }
  start() {
    if (this.started || this.closed) return;
    this.started = true;
    this.renderer.keyInput.on('keypress', this.keyListener);
    this.renderer.keyInput.on('paste', this.pasteListener);
    this.activePane.editor.focus();
  }
  attachPane(pane, side) {
    pane.side = side;
    pane.onExecution = () => {
      if (!this.globalCoders && pane === this.activePane) this.renderAgents(executionAgents(pane.execution));
    };
    const focus = (event) => { if (event.button === 0) this.focusPane(pane); };
    pane.chat.onMouseDown = focus;
    pane.editor.onMouseDown = focus;
    this.chatColumn.add(pane.chat);
  }
  split() {
    if (!this.lowerPane) {
      this.lowerPane = new ChatPane(this.renderer, { ...this.settings, clipboardOwner: this });
      this.attachPane(this.lowerPane, 'Lower');
      this.panes.push(this.lowerPane);
    }
    this.splitOpen = true;
    this.focusPane(this.lowerPane);
    return this.lowerPane;
  }
  unsplit() {
    if (!this.splitOpen) return;
    this.splitOpen = false;
    if (this.activePane === this) this.layoutChats();
    else this.focusPane(this);
  }
  focusPane(pane) {
    if (this.closed || pane === this.activePane) return;
    this.activePane = pane;
    if (this.globalCoders) this.layoutChats();
    else this.renderAgents(executionAgents(pane.execution));
    if (this.started) pane.editor.focus();
  }
  layoutChats() {
    const { width, height } = this.renderer;
    const chatWidth = width - (this.sidebar.visible ? this.sidebarWidth + 1 : 0);
    const stacked = this.splitOpen && height >= minSplitHeight;
    for (const pane of this.panes) {
      const focused = pane === this.activePane;
      pane.chat.visible = stacked || focused;
      if (!pane.chat.visible) continue;
      const paneHeight = stacked ? Math.floor(height / 2) : height;
      pane.layout(chatWidth, paneHeight, { split: this.splitOpen, focused });
    }
  }
  keypress(key) {
    if (this.closed) return;
    const stop = () => { key.preventDefault(); key.stopPropagation(); };
    if (key.name === 'f2' && this.sidebar.visible) {
      stop();
      this.selectTaskTab(this.taskTab === 'status' ? 'agents' : 'status');
      return;
    }
    if (key.name === 'f6' && this.splitOpen) {
      stop();
      this.focusPane(this.activePane === this ? this.lowerPane : this);
      return;
    }
    if ((key.meta || key.option) && ['up', 'down'].includes(key.name) && this.sidebar.visible) {
      stop();
      if (this.taskTab === 'status') {
        this.statusScroll.scrollBy(key.name === 'up' ? -1 : 1);
        return;
      }
      const index = this.agents.findIndex((agent) => agent.id === this.selectedAgentId);
      const next = this.agents[Math.max(0, Math.min(this.agents.length - 1, index + (key.name === 'up' ? -1 : 1)))];
      if (next) this.selectAgent(next.id);
      return;
    }
    this.activePane.handleKeypress(key);
  }
  selectTaskTab(tab) {
    this.taskTab = tab;
    this.resize();
  }
  statusDotColor(status) {
    const c = this.colors;
    return status === 'success' ? c.success : status === 'failed' ? c.error : status === 'running' || status === 'queued' ? c.warning : c.muted;
  }
  renderStatusBody(card, panel) {
    const width = Math.max(1, Math.floor((this.renderer.width * 4) / 10) - 5);
    const items = statusPanelItems(panel);
    const key = JSON.stringify([width, panel.state, items]);
    if (card.key === key) return;
    card.key = key;
    for (const child of card.body.getChildren()) { card.body.remove(child); child.destroyRecursively(); }
    const add = (content, fg) => card.body.add(new TextRenderable(this.renderer, { content, fg, width: '100%', flexShrink: 0 }));
    items.forEach((item, index) => {
      if (index) add('', this.colors.text);
      const row = new BoxRenderable(this.renderer, { width: '100%', flexShrink: 0, flexDirection: 'row' });
      // Text has no aria-label/title in a terminal; the status word is kept in the row label instead of a visible column.
      row.add(new TextRenderable(this.renderer, { content: '● ', fg: this.statusDotColor(item.status), width: 2, flexShrink: 0 }));
      row.add(new TextRenderable(this.renderer, { content: truncateEnd(item.title, width - 2), fg: this.colors.text, flexGrow: 1 }));
      card.body.add(row);
      if (item.fields) add(truncateEnd(item.fields, width), this.colors.text);
      if (item.commit) add(truncateEnd(item.commit, width), this.colors.muted);
      if (item.error) add(truncateEnd(item.error, width), this.colors.error);
    });
    if (!items.length) add(panel.state === 'pending' ? 'Waiting for first refresh…' : 'No status items.', this.colors.text);
  }
  setStatusPanels(panels) {
    if (this.closed) return;
    this.statusPanels = panels;
    this.panelNotice.visible = !panels?.length;
    this.panelNotice.content = panels ? 'No status monitors.' : 'Status unavailable. Retrying…';
    if (!panels) return;
    const ids = new Set(panels.map((panel) => panel.id));
    for (const [id, card] of this.panelCards) {
      if (ids.has(id)) continue;
      this.statusScroll.remove(card.box); card.box.destroyRecursively(); this.panelCards.delete(id);
    }
    panels.forEach((panel, index) => {
      let card = this.panelCards.get(panel.id);
      if (!card) {
        const box = new BoxRenderable(this.renderer, { width: '100%', flexShrink: 0, flexDirection: 'column',
          border: true, borderStyle: 'rounded', borderColor: this.colors.border, paddingX: 1 });
        const heading = new TextRenderable(this.renderer, { width: '100%', fg: this.colors.accent, attributes: 1, flexShrink: 0 });
        const body = new BoxRenderable(this.renderer, { width: '100%', flexShrink: 0, flexDirection: 'column' });
        box.add(heading); box.add(body);
        card = { box, heading, body, key: '' }; this.panelCards.set(panel.id, card);
      }
      const title = singleLine(panel.title);
      if (card.heading.plainText !== title) card.heading.content = title;
      this.renderStatusBody(card, panel);
      if (this.statusScroll.getChildren()[index + 1] !== card.box) this.statusScroll.add(card.box, index + 1);
    });
  }
  resize() {
    if (this.closed) return;
    const expanded = this.renderer.width >= 140 && this.renderer.height >= 12;
    const showingAgents = this.taskTab === 'agents';
    for (const [id, tab] of this.taskTabs) {
      const active = id === this.taskTab;
      tab.attributes = active ? TextAttributes.BOLD | TextAttributes.UNDERLINE : TextAttributes.NONE;
      tab.fg = active ? this.colors.accent : this.colors.muted;
    }
    this.statusScroll.visible = !showingAgents;
    this.agentColumns.visible = showingAgents;
    const showTaskDetails = showingAgents && expanded && !this.agentEmpty.visible;
    this.sidebarWidth = Math.floor((this.renderer.width * 4) / 10);
    const sidebarContentWidth = Math.max(0, this.sidebarWidth - 1);
    const listWidth = showTaskDetails ? Math.min(wideTaskListWidth, Math.floor(sidebarContentWidth / 2)) : sidebarContentWidth;
    this.sidebar.width = this.sidebarWidth;
    this.agentScroll.visible = !this.agentEmpty.visible;
    this.agentDetailScroll.visible = showTaskDetails;
    this.agentList.width = showTaskDetails ? listWidth + 1 : sidebarContentWidth;
    this.agentList.border = showTaskDetails ? ['right'] : []; this.agentList.borderColor = this.colors.border;
    this.completedTasks.width = sidebarContentWidth;
    if (showTaskDetails) {
      const detailWidth = sidebarContentWidth - listWidth - 3;
      if (this.coderDetailWidth !== detailWidth) {
        this.coderDetailWidth = detailWidth;
        for (const row of this.coderEntryRows.values()) {
          if (row.entry.count) this.renderCoderEntry(row);
        }
      }
    }
    this.updateTaskLabels(listWidth, sidebarContentWidth);
    this.resizeTaskPanels();
    for (const panel of this.statusPanels ?? []) { const card = this.panelCards.get(panel.id); if (card) this.renderStatusBody(card, panel); }
    this.sidebar.visible = this.renderer.width >= 100 && this.renderer.height >= 8;
    this.layoutChats();
  }
  updateTaskLabels(listWidth, completedWidth) {
    const listTextWidth = Math.max(0, listWidth - 4);
    for (const row of this.agentRows.values()) {
      const title = truncateEnd(row.rawTitle, listTextWidth);
      const detail = truncateEnd(row.rawDetail, listTextWidth);
      const elapsed = truncateEnd(row.rawElapsed, listTextWidth);
      if (row.title.plainText !== title) row.title.content = title;
      if (row.detail.plainText !== detail) row.detail.content = detail;
      if (row.elapsed.plainText !== elapsed) row.elapsed.content = elapsed;
    }
    const completedTextWidth = Math.max(0, completedWidth - 2);
    const completedLines = this.completedItems.map((agent) => {
      const title = taskTitle(agent);
      if (agent.status !== 'failed' && agent.status !== 'cancelled') return { mark: '✓ ', line: truncateEnd(title, completedTextWidth) };
      const mark = agent.status === 'failed' ? '✗ ' : '– ';
      const reason = singleLine(agent.error) || agentStatusText(agent.status);
      const fullLine = title ? `${title} · ${reason}` : reason;
      if (stringWidth(fullLine) <= completedTextWidth) return { mark, line: fullLine };
      const label = truncateEnd(title, Math.floor(completedTextWidth / 2));
      return { mark, line: truncateEnd(label ? `${label} · ${reason}` : reason, completedTextWidth) };
    });
    const completedKey = JSON.stringify(completedLines);
    if (this.completedRenderedKey !== completedKey) {
      this.completedRenderedKey = completedKey;
      const successFg = RGBA.fromHex(this.colors.success), errorFg = RGBA.fromHex(this.colors.error), textFg = RGBA.fromHex(this.colors.muted);
      const chunks = completedLines.flatMap(({ mark, line }, index) => [
        { __isChunk: true, text: mark, fg: mark === '✓ ' ? successFg : mark === '✗ ' ? errorFg : textFg },
        { __isChunk: true, text: index < completedLines.length - 1 ? `${line}\n` : line, fg: textFg },
      ]);
      this.completedTaskLabels.content = chunks.length ? new StyledText(chunks) : '';
      this.completedTaskLabels.height = completedLines.length;
    }
  }
  resizeTaskPanels() {
    this.agentMetrics.visible = this.taskTab === 'agents' && !this.agentDetailScroll.visible && Boolean(this.agentMetrics.plainText) && this.renderer.height >= 12;
    const taskRows = this.renderer.height - 1 - (this.agentMetrics.visible ? 2 : 0);
    const completedRows = Math.min(Math.floor(taskRows * 2 / 5), this.completedItems.length + taskHeadingRows);
    this.completedTasks.height = completedRows;
    this.completedTaskScroll.height = Math.max(0, completedRows - taskHeadingRows);
    this.completedTasks.visible = this.taskTab === 'agents' && completedRows > taskHeadingRows;
  }
  setCoders(items) {
    this.globalCoders = true;
    this.renderAgents(items);
  }
  renderAgents(agents) {
    if (this.closed) return;
    this.completedItems = completedAgents(agents).slice(0, completedTaskLimit);
    agents = agents.filter((agent) => !settledStatuses.has(agent.status));
    const c = this.colors;
    this.agents = agents;
    if (!agents.some((agent) => agent.id === this.selectedAgentId)) this.selectedAgentId = agents[0]?.id;
    this.agentEmpty.visible = agents.length === 0;
    const ids = new Set(agents.map((agent) => agent.id));
    for (const [id, row] of this.agentRows) {
      if (ids.has(id)) continue;
      this.agentScroll.remove(row.box); row.box.destroyRecursively(); this.agentRows.delete(id);
    }
    const now = Date.now();
    for (const agent of agents) {
      let row = this.agentRows.get(agent.id);
      if (!row) {
        const box = new BoxRenderable(this.renderer, { flexDirection: 'column', flexShrink: 0, width: '100%', border: true, borderStyle: 'rounded', borderColor: c.border });
        const line = new BoxRenderable(this.renderer, { flexDirection: 'row', width: '100%', height: 1, flexShrink: 0 });
        const dot = new TextRenderable(this.renderer, { content: '● ', width: 2, height: 1, flexShrink: 0, selectable: false });
        const title = new TextRenderable(this.renderer, { fg: c.text, wrapMode: 'none', height: 1, flexGrow: 1, flexBasis: 0, minWidth: 0, selectable: false });
        const detail = new TextRenderable(this.renderer, { fg: c.muted, wrapMode: 'none', width: '100%', height: 1, paddingLeft: 2, flexShrink: 0 });
        const elapsed = new TextRenderable(this.renderer, { fg: c.muted, wrapMode: 'none', width: '100%', height: 1, paddingLeft: 2, flexShrink: 0 });
        line.add(dot); line.add(title); box.add(line); box.add(detail); box.add(elapsed); this.agentScroll.add(box);
        row = { box, line, dot, title, detail, elapsed, rawTitle: '', rawDetail: '', rawElapsed: '' }; this.agentRows.set(agent.id, row);
        box.onMouseDown = (event) => { if (event.button === 0) { event.preventDefault(); this.selectAgent(agent.id); } };
      }
      const tool = agent.currentActivity?.phase === 'tool' && singleLine(agent.currentActivity.toolName);
      const elapsed = taskElapsedText(agent.createdAt, now);
      // Three lines: title, latest Progress message (current tool as placeholder), elapsed time.
      // A line with nothing to show is hidden rather than left blank.
      row.rawTitle = taskTitle(agent);
      row.rawDetail = singleLine(agent.progress) || (tool ? `Running ${tool}` : '');
      row.rawElapsed = elapsed ? `Worked for ${elapsed}` : '';
      row.detail.visible = Boolean(row.rawDetail); row.elapsed.visible = Boolean(row.rawElapsed);
      row.box.height = 3 + Number(row.detail.visible) + Number(row.elapsed.visible);
      const color = agent.status !== 'running' ? '#d5a9eb'
        : agent.stage === 'model' || agent.currentActivity?.phase === 'model' ? '#a7c7ef' : c.accent;
      row.dot.fg = this.noColor ? c.text : color;
      // Reorder retained nodes in the same frame; keep their identity and input focus.
      const index = agents.indexOf(agent);
      if (this.agentScroll.getChildren()[index] !== row.box) this.agentScroll.add(row.box, index);
    }
    this.updateAgentSelection(); this.resize();
  }
  selectAgent(id) {
    if (!this.agentRows.has(id)) return;
    this.selectedAgentId = id; this.updateAgentSelection(); this.resizeTaskPanels();
    const row = this.agentRows.get(id).box;
    const top = row.y - this.agentScroll.y;
    if (top < 0) this.agentScroll.scrollBy(top);
    else if (top + row.height > this.agentScroll.height) this.agentScroll.scrollBy(top + row.height - this.agentScroll.height);
  }
  updateAgentSelection() {
    for (const [id, row] of this.agentRows) {
      const selected = id === this.selectedAgentId;
      row.title.attributes = selected ? 1 : 0;
    }
    const agent = this.agents.find((agent) => agent.id === this.selectedAgentId);
    const key = agent ? `${agent.kind || 'execution'}:${agent.agentId || ''}:${agent.id}` : '';
    if (this.detailAgentKey !== key) {
      this.detailAgentKey = key; this.coderDetail = undefined; this.coderDetailError = false;
      this.clearCoderEntries();
      this.onAgentSelect?.(agent);
      this.agentDetailScroll.scrollTo(0);
    }
    const details = this.coderDetail && agent ? [
      `${agent.name} · ${agentStateText({ status: agent.status })}`, ...agentMetrics(agent), agent.task && `› ${agent.task}`,
    ].filter(Boolean) : agent ? agentDetails(agent) : [];
    this.agentMetrics.content = agentMetrics(agent).map(terminalText).join('\n');
    const content = details.join('\n\n');
    if (this.agentDetail.content !== terminalText(content)) this.agentDetail.content = terminalText(content);
    const activity = this.coderDetail?.run?.currentActivity || agent?.currentActivity;
    this.coderDetailState.content = !agent ? '' : this.coderDetailError ? 'Failed to refresh activity, retrying…'
      : this.coderDetail ? (agent.status === 'running' && activity?.phase === 'model' ? 'Thinking…' : this.coderEntryRows.size ? '' : 'No activity yet') : 'Loading activity…';
    this.coderDetailState.visible = Boolean(this.coderDetailState.content);
  }
  clearCoderEntries() {
    for (const row of this.coderEntryRows.values()) { this.agentDetailScroll.remove(row.box); row.box.destroyRecursively(); }
    this.coderEntryRows.clear();
  }
  setCoderDetailError(id) {
    if (this.closed || this.selectedAgentId !== id) return;
    this.coderDetailError = true; this.updateAgentSelection();
  }
  setCoderDetail(id, detail) {
    if (this.closed || this.selectedAgentId !== id) return;
    const first = !this.coderDetail;
    this.coderDetail = detail; this.coderDetailError = false;
    const entries = coderTranscript(detail), ids = new Set(entries.map((entry) => entry.id));
    for (const [id, row] of this.coderEntryRows) {
      if (ids.has(id)) continue;
      this.agentDetailScroll.remove(row.box); row.box.destroyRecursively(); this.coderEntryRows.delete(id);
    }
    entries.forEach((entry, index) => {
      let row = this.coderEntryRows.get(entry.id);
      if (!row && entry.count) {
        row = this.createGroupedToolRow();
        this.coderEntryRows.set(entry.id, row);
      } else if (!row) {
        const message = entry.kind === 'message';
        const box = new BoxRenderable(this.renderer, { flexDirection: message ? 'row' : 'column', width: '100%', flexShrink: 0 });
        const title = new TextRenderable(this.renderer, { width: message ? 2 : '100%', wrapMode: 'word', flexShrink: 0 });
        const body = message ? this.markdown({ width: '100%', flexShrink: 0 })
          : new TextRenderable(this.renderer, { width: '100%', wrapMode: 'word', flexShrink: 0, paddingLeft: 2 });
        const previews = message ? new SvgPreviews(this.renderer, this.apiBase) : null;
        box.add(title);
        if (previews) {
          const column = new BoxRenderable(this.renderer, { flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0 });
          column.add(body); column.add(previews); box.add(column);
        } else box.add(body);
        row = { box, title, body, previews }; this.coderEntryRows.set(entry.id, row);
      }
      row.entry = entry; this.renderCoderEntry(row);
      if (this.agentDetailScroll.getChildren()[index + 1] !== row.box) this.agentDetailScroll.add(row.box, index + 1);
    });
    this.updateAgentSelection();
    if (first) this.agentDetailScroll.scrollTo(Infinity);
  }
  renderCoderEntry(row) {
    const entry = row.entry, c = this.colors;
    const tool = entry.kind === 'tool' ? toolTranscript(entry) : null;
    const title = tool?.title || (entry.kind === 'reasoning' ? '· Reasoning' : entry.kind === 'error' ? '● Failed' : '●');
    const body = tool ? tool.summary : entry.text;
    if (tool && entry.count) {
      this.renderGroupedTool(row, this.coderDetailWidth ?? 0, tool);
      return;
    }
    row.title.content = terminalText(title);
    row.title.fg = entry.kind === 'error' || entry.status === 'failed' ? c.error : entry.kind === 'reasoning' ? c.muted : c.accent;
    row.body.fg = entry.kind === 'reasoning' || tool ? c.muted : c.text;
    const content = terminalText(body || '');
    if (row.body.content !== content) {
      row.body.content = content;
      row.previews?.update(markdownLinks(content));
    }
    row.body.visible = Boolean(content);
  }
  close() {
    if (this.closed) return;
    for (const pane of this.panes) {
      pane.stopSpinner();
      pane.closed = true; pane.finish();
    }
    this.renderer.keyInput.off('keypress', this.keyListener);
    this.renderer.keyInput.off('paste', this.pasteListener);
    this.renderer.off('capabilities', this.capabilitiesListener); this.renderer.off('resize', this.resizeListener); this.renderer.off('destroy', this.destroyListener);
    this.renderer.off('focus', this.focusListener);
    // Let in-flight syntax work finish before the native renderer tears down its worker.
    const pending = [...this.panes.flatMap((pane) => [pane.copying, pane.pasting]), this.clipboard?.dispose?.()];
    const visit = (node) => { if (node instanceof CodeRenderable) pending.push(node.highlightingDone); for (const child of node.getChildren()) visit(child); };
    visit(this.root);
    let timer;
    this.shutdown = Promise.race([Promise.allSettled(pending), new Promise((resolve) => { timer = setTimeout(resolve, 500); })])
      .finally(() => { clearTimeout(timer); this.renderer.destroy(); });
  }
}
