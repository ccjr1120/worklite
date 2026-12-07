import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ToolFile } from './agent-packages';

/** Extensions accepted by both config tools. Only plain text configuration files are allowed. */
const CONFIG_EXTENSIONS = new Set(['.json', '.md', '.yaml', '.yml', '.toml', '.txt', '.conf', '.ini']);

/** Directories that never contain user configuration and are skipped by find_config. */
const SKIP_DIRECTORIES = new Set(['.git', 'node_modules', 'bg-tasks']);

export const CONFIG_TOOL_LIMITS = {
  writeCallsPerTurn: 1,
  findDefaultResults: 20,
  findMaxResults: 50,
  maxFileBytes: 1024 * 1024,
  findLineChars: 200,
  findMatchesPerFile: 20,
  diffMaxChars: 40_000,
} as const;

export const writeConfigTool = {
  name: 'write_config',
  description: '修改 WorkLite Agent 配置目录中的单个文本配置文件。path 为绝对路径或相对 <workliteHome>/agents 的路径；仅允许 .json/.md/.yaml/.yml/.toml/.txt/.conf/.ini。每轮最多一次，写入前自动备份为 .bak.<时间戳>，返回 path、backupPath 与行级 diff。',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '目标文件的绝对路径，或相对 <workliteHome>/agents 的路径。' },
      content: { type: 'string', description: '完整的新文件内容（覆盖写入）。' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
} as const satisfies ToolFile;

export const findConfigTool = {
  name: 'find_config',
  description: '在 WorkLite Agent 配置目录中查找配置文件，只读。可按文件名（子串或 *、? 通配）和/或内容关键字查找；返回路径及命中的行号与片段。跳过 .git、node_modules、bg-tasks 和符号链接，单文件超过 1 MiB 时跳过。',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '文件名子串或简单通配（*、?），不区分大小写。' },
      content: { type: 'string', description: '内容关键字，返回命中的行号与片段。' },
      directory: { type: 'string', description: '相对 <workliteHome>/agents 的子目录，默认为整个目录。' },
      maxResults: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回的文件数，默认 20。' },
    },
    anyOf: [{ required: ['name'] }, { required: ['content'] }],
    additionalProperties: false,
  },
} as const satisfies ToolFile;

export const CONFIG_TOOL_NAMES = [writeConfigTool.name, findConfigTool.name] as const;

export type WriteConfigResult = { path: string; backupPath: string | null; diff: string };
export type FindConfigMatch = { line: number; text: string };
export type FindConfigResult = { path: string; matches: FindConfigMatch[] };

const writing = new Set<string>();
const blockedEntry = (name: string) => name.startsWith('.') || SKIP_DIRECTORIES.has(name);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** Counts a write against the current turn; throws once the per-turn limit is used. */
export function reserveConfigWrite(turn: { fileWrites: number }): void {
  if (turn.fileWrites >= CONFIG_TOOL_LIMITS.writeCallsPerTurn) {
    throw new Error('本轮已执行过配置写入，每轮最多一次。');
  }
  turn.fileWrites++;
}

export async function writeConfigFile(input: Record<string, unknown>, configuredRoot: string, signal?: AbortSignal): Promise<WriteConfigResult> {
  const rawPath = requireString(input.path, 'path');
  const content = requireContent(input.content);
  if (!CONFIG_EXTENSIONS.has(extname(rawPath).toLowerCase())) {
    throw new Error(`只允许写入 ${[...CONFIG_EXTENSIONS].join('、')} 扩展名的文本配置。`);
  }
  if (content.includes('\0') || Buffer.byteLength(content) > CONFIG_TOOL_LIMITS.maxFileBytes) {
    throw new Error('仅支持不超过 1 MiB 的 UTF-8 文本配置。');
  }
  const root = await configRoot(configuredRoot);
  const { path, target } = await configPath(root, rawPath);
  if (writing.has(target)) throw new Error('已有会话正在修改该配置。');
  writing.add(target);
  try {
    signal?.throwIfAborted();
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    let original: Buffer | undefined;
    let identity: { ino: number; mtimeMs: number; size: number } | undefined;
    let mode = 0o600;
    if (file) {
      try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > CONFIG_TOOL_LIMITS.maxFileBytes) {
          throw new Error('仅支持不超过 1 MiB 的普通文本配置，不能使用硬链接。');
        }
        identity = info;
        mode = info.mode & 0o777;
        original = await file.readFile();
      } finally {
        await file.close();
      }
    }
    const before = original ? decodeConfig(original) : '';
    const diff = unifiedDiff(before, content);
    if (original && !diff) return { path, backupPath: null, diff };
    signal?.throwIfAborted();
    await mkdir(dirname(target), { recursive: true });
    await configPath(root, rawPath);
    const temp = join(dirname(target), `.worklite-config-${randomUUID()}.tmp`);
    await writeFile(temp, content, { flag: 'wx', mode });
    try {
      const backupPath = original ? await writeBackup(path, target, original) : null;
      signal?.throwIfAborted();
      if (identity) {
        const current = await lstat(target);
        if (!current.isFile() || current.ino !== identity.ino || current.mtimeMs !== identity.mtimeMs || current.size !== identity.size) {
          throw new Error('配置在准备写入期间发生变化，请重新读取。');
        }
        await rename(temp, target);
      } else {
        await link(temp, target);
      }
      return { path, backupPath, diff };
    } finally {
      await unlink(temp).catch((error: unknown) => { if (!missing(error)) throw error; });
    }
  } finally {
    writing.delete(target);
  }
}

export async function findConfigFile(input: Record<string, unknown>, configuredRoot: string, signal?: AbortSignal): Promise<FindConfigResult[]> {
  const name = optionalString(input.name, 'name')?.trim() || undefined;
  const content = optionalString(input.content, 'content')?.trim() || undefined;
  if (!name && !content) throw new Error('name 与 content 至少提供一个。');
  const directory = optionalString(input.directory, 'directory')?.trim() || '.';
  const maxResults = normalizeMaxResults(input.maxResults);
  const root = await configRoot(configuredRoot);
  const base = await configPath(root, directory, true);
  const results: FindConfigResult[] = [];
  await walk(base.target, async (file) => {
    const entry = await matchConfigFile(file, name, content);
    if (entry) results.push({ ...entry, path: join(base.path, relative(base.target, file)) });
    return results.length < maxResults;
  }, signal);
  return results;
}

type ConfigRoot = { path: string; real: string };

async function configRoot(configuredRoot: string): Promise<ConfigRoot> {
  const path = resolve(configuredRoot);
  const real = await realpath(path);
  if (!(await lstat(real)).isDirectory()) throw new Error('Agent 配置根目录无效。');
  for (let dir = real; ; dir = dirname(dir)) {
    if (await hasGit(dir)) throw new Error('Agent 配置根目录位于代码工程内。');
    if (dir === dirname(dir)) break;
  }
  return { path, real };
}

async function hasGit(directory: string): Promise<boolean> {
  return lstat(join(directory, '.git')).then(() => true, (error: unknown) => {
    if (!missing(error)) throw error;
    return false;
  });
}

async function configPath(root: ConfigRoot, raw: string, allowRoot = false): Promise<{ path: string; target: string }> {
  const path = resolve(root.path, raw);
  const origin = isInsideOrSame(root.path, path) ? root.path : root.real;
  if (!isInsideOrSame(origin, path) || (!allowRoot && origin === path)) {
    throw new Error('路径不在 WorkLite Agent 配置目录内。');
  }
  const parts = relative(origin, path).split(sep).filter(Boolean);
  if (parts.some(blockedEntry)) throw new Error('此目录不属于可操作的 Agent 配置目录。');
  let current = root.real;
  for (const part of parts) {
    current = join(current, part);
    const info = await lstat(current).catch((error: unknown) => { if (!missing(error)) throw error; });
    if (!info) break;
    if (info.isSymbolicLink()) throw new Error('配置目录及文件不能使用符号链接。');
    if (info.isDirectory() && await hasGit(current)) throw new Error('不能访问配置目录内的代码工程。');
  }
  return { path, target: join(root.real, ...parts) };
}

function decodeConfig(data: Buffer): string {
  try {
    const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    if (value.includes('\0')) throw new Error('包含 NUL。');
    return value;
  } catch {
    throw new Error('该文件不是 UTF-8 文本配置。');
  }
}

function requireString(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value.length) throw new Error(`${key} 须为非空字符串。`);
  return value;
}

function requireContent(value: unknown): string {
  if (typeof value !== 'string') throw new Error('content 须为字符串。');
  return value;
}

function optionalString(value: unknown, key: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${key} 须为字符串。`);
  return value;
}

function normalizeMaxResults(value: unknown): number {
  if (value === undefined) return CONFIG_TOOL_LIMITS.findDefaultResults;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('maxResults 须为整数。');
  return Math.min(CONFIG_TOOL_LIMITS.findMaxResults, Math.max(1, value));
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isInsideOrSame(root: string, target: string): boolean {
  return target === root || isInside(root, target);
}

function timestamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function writeBackup(path: string, target: string, original: Buffer): Promise<string> {
  const suffix = `.bak.${timestamp()}`;
  for (let index = 0; ; index++) {
    const extension = index ? `${suffix}-${index}` : suffix;
    try {
      await writeFile(target + extension, original, { mode: 0o600, flag: 'wx' });
      return path + extension;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

async function walk(directory: string, visit: (file: string) => Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  if (await hasGit(directory)) return true;
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (entry.isSymbolicLink() || blockedEntry(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory() && !(await walk(path, visit, signal))) return false;
    if (entry.isFile() && CONFIG_EXTENSIONS.has(extname(entry.name).toLowerCase()) && !(await visit(path))) return false;
  }
  return true;
}

async function matchConfigFile(file: string, name: string | undefined, content: string | undefined): Promise<FindConfigResult | null> {
  if (name && !nameMatches(basename(file), name)) return null;
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > CONFIG_TOOL_LIMITS.maxFileBytes) return null;
  if (!content) return { path: file, matches: [] };
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const text = decodeConfig(await handle.readFile());
    const needle = content.toLowerCase();
    const matches: FindConfigMatch[] = [];
    const lines = text.split('\n');
    for (let index = 0; index < lines.length && matches.length < CONFIG_TOOL_LIMITS.findMatchesPerFile; index++) {
      const line = lines[index];
      const offset = line.toLowerCase().indexOf(needle);
      if (offset < 0) continue;
      const start = Math.max(0, offset - 60);
      const end = start + CONFIG_TOOL_LIMITS.findLineChars;
      matches.push({ line: index + 1, text: `${start > 0 ? '…' : ''}${line.slice(start, end)}${line.length > end ? '…' : ''}` });
    }
    return matches.length ? { path: file, matches } : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

function nameMatches(fileName: string, pattern: string): boolean {
  const target = fileName.toLowerCase();
  const lower = pattern.toLowerCase();
  if (!/[*?]/.test(lower)) return target.includes(lower);
  const escaped = lower.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'u').test(target);
}

type DiffLine = { type: ' ' | '-' | '+'; line: string };

/** A small line-level unified diff. Files without changes yield an empty string. */
export function unifiedDiff(before: string, after: string, context = 3): string {
  const ops = diffOps(splitLines(before), splitLines(after));
  const changed = ops.flatMap((op, index) => (op.type === ' ' ? [] : [index]));
  if (!changed.length) return '';

  const ranges: Array<[number, number]> = [];
  let start = Math.max(0, changed[0] - context);
  let end = Math.min(ops.length - 1, changed[0] + context);
  for (const index of changed.slice(1)) {
    if (index - context <= end + 1) {
      end = Math.min(ops.length - 1, index + context);
    } else {
      ranges.push([start, end]);
      start = Math.max(0, index - context);
      end = Math.min(ops.length - 1, index + context);
    }
  }
  ranges.push([start, end]);

  const positions: Array<{ old: number; next: number }> = [];
  let oldLine = 1;
  let newLine = 1;
  for (const op of ops) {
    positions.push({ old: oldLine, next: newLine });
    if (op.type !== '+') oldLine++;
    if (op.type !== '-') newLine++;
  }

  const output: string[] = [];
  for (const [from, to] of ranges) {
    const slice = ops.slice(from, to + 1);
    const oldCount = slice.filter((op) => op.type !== '+').length;
    const newCount = slice.filter((op) => op.type !== '-').length;
    const position = positions[from];
    const oldStart = oldCount === 0 ? 0 : position.old;
    const newStart = newCount === 0 ? 0 : position.next;
    output.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) output.push(`${op.type}${op.line}`);
  }
  const diff = output.join('\n');
  return diff.length > CONFIG_TOOL_LIMITS.diffMaxChars
    ? `${diff.slice(0, CONFIG_TOOL_LIMITS.diffMaxChars)}\n…（diff 已截断）`
    : diff;
}

function splitLines(text: string): string[] {
  return text === '' ? [] : text.split('\n');
}

function diffOps(before: string[], after: string[]): DiffLine[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < before.length - head
    && tail < after.length - head
    && before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) tail++;
  const middle = lcsDiff(before.slice(head, before.length - tail), after.slice(head, after.length - tail));
  return [
    ...before.slice(0, head).map((line): DiffLine => ({ type: ' ', line })),
    ...middle,
    ...before.slice(before.length - tail).map((line): DiffLine => ({ type: ' ', line })),
  ];
}

function lcsDiff(before: string[], after: string[]): DiffLine[] {
  const rows = before.length;
  const columns = after.length;
  if (!rows) return after.map((line): DiffLine => ({ type: '+', line }));
  if (!columns) return before.map((line): DiffLine => ({ type: '-', line }));
  if (rows * columns > 4_000_000) {
    return [
      ...before.map((line): DiffLine => ({ type: '-', line })),
      ...after.map((line): DiffLine => ({ type: '+', line })),
    ];
  }
  const table: Uint32Array[] = Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1));
  for (let row = rows - 1; row >= 0; row--) {
    for (let column = columns - 1; column >= 0; column--) {
      table[row][column] = before[row] === after[column]
        ? table[row + 1][column + 1] + 1
        : Math.max(table[row + 1][column], table[row][column + 1]);
    }
  }
  const ops: DiffLine[] = [];
  let row = 0;
  let column = 0;
  while (row < rows && column < columns) {
    if (before[row] === after[column]) {
      ops.push({ type: ' ', line: before[row] });
      row++;
      column++;
    } else if (table[row + 1][column] >= table[row][column + 1]) {
      ops.push({ type: '-', line: before[row] });
      row++;
    } else {
      ops.push({ type: '+', line: after[column] });
      column++;
    }
  }
  while (row < rows) ops.push({ type: '-', line: before[row++] });
  while (column < columns) ops.push({ type: '+', line: after[column++] });
  return ops;
}
