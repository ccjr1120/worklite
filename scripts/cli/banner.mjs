// Each glyph has its own wider strokes/counters; spacing remains two cells.
const glyphs = [
  ['█     █', '█     █', '█  █  █', '███ ███', '█     █'],
  [' █████ ', '█     █', '█     █', '█     █', ' █████ '],
  ['██████ ', '█     █', '██████ ', '█   █  ', '█    ██'],
  ['█    ██', '█  ██  ', '███    ', '█  ██  ', '█    ██'],
  ['█      ', '█      ', '█      ', '█      ', '███████'],
  ['█████', '  █  ', '  █  ', '  █  ', '█████'],
  ['███████', '   █   ', '   █   ', '   █   ', '   █   '],
  ['███████', '█      ', '██████ ', '█      ', '███████'],
];
export const wordmark = Array.from({ length: 5 }, (_, row) => glyphs.map((glyph) => glyph[row]).join('  '));
const compactWordmark = ['█   █ █    ', '█ █ █ █    ', '██ ██ █████'];

// RGB teal → blue → violet; indexed colors use an explicit xterm-256 ramp.
export const gradient256 = [79, 80, 81, 75, 69, 63, 99, 135, 171];
export function bannerDepth({ output = process.stdout, env = process.env, noColor = false, capabilities } = {}) {
  if (!output.isTTY || noColor || 'NO_COLOR' in env || env.TERM === 'dumb') return 0;
  if (capabilities?.rgb || /truecolor|24bit/i.test(env.COLORTERM || '') || /direct/.test(env.TERM || '')) return 24;
  if (capabilities?.ansi256 || /256color/.test(env.TERM || '')) return 8;
  return 0;
}
export function bannerLines(width = 80) {
  const art = width >= wordmark[0].length ? wordmark : compactWordmark.map((line) => line.slice(0, Math.max(1, width)));
  const artWidth = Math.max(...art.map((line) => line.length));
  const pad = Math.max(0, Math.floor((width - artWidth) / 2));
  return pad ? art.map((line) => ' '.repeat(pad) + line) : art;
}
export function bannerCells(lines, depth) {
  const width = Math.max(...lines.map((line) => line.length), 1);
  return lines.flatMap((line, y) => [...line + (y < lines.length - 1 ? '\n' : '')].map((text, x) => {
    const t = Math.min(1, (x / Math.max(1, width - 1) + y / Math.max(1, lines.length - 1)) / 2);
    const rgb = [Math.round(80 + 110 * t), Math.round(215 - 70 * t), Math.round(180 + 65 * t)];
    return { text, rgb, index: gradient256[Math.round(t * (gradient256.length - 1))], depth };
  }));
}
export function renderBanner(settings = {}) {
  const depth = bannerDepth(settings), lines = bannerLines(settings.width);
  if (!depth) return lines.join('\n');
  return bannerCells(lines, depth).map(({ text, rgb, index }) => text === '\n' ? text
    : `\x1b[${depth === 24 ? `38;2;${rgb.join(';')}` : `38;5;${index}`}m${text}`).join('') + '\x1b[0m';
}
