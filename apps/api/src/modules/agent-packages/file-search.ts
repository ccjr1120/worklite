import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ToolFile } from './agent-packages';

const SEARCH_EXCLUDES = ['.git', 'Library', 'node_modules', 'vendor', 'dist', 'build', 'target', '.cache', 'coverage'];
const outputLimit = 60;
const maxRecordBytes = 1024 * 1024;

const commonProperties = {
  pattern: { type: 'string', minLength: 1 },
  path: { type: 'string', description: '搜索起点，默认用户主目录，可在其范围内指定绝对路径。' },
  limit: { type: 'integer', minimum: 1, maximum: outputLimit, description: `最多返回的结果数，默认 ${outputLimit}。` },
};

export const findTool = {
  name: 'find',
  description: '按 glob 查找文件或目录，返回绝对路径。使用 * 或 ? 进行通配。查找项目目录时使用 type: directory。',
  inputSchema: {
    type: 'object',
    properties: { ...commonProperties, type: { enum: ['file', 'directory'] } },
    required: ['pattern'],
    additionalProperties: false,
  },
} as const satisfies ToolFile;

export const grepTool = {
  name: 'grep',
  description: '在文件或目录中搜索文本，返回文件绝对路径、行号和匹配行。pattern 默认是正则表达式，literal 为 true 时按原文查找。',
  inputSchema: {
    type: 'object',
    properties: {
      ...commonProperties,
      glob: { type: 'string', description: '只搜索与此 glob 匹配的文件，例如 *.md。' },
      literal: { type: 'boolean' },
      ignoreCase: { type: 'boolean' },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
} as const satisfies ToolFile;

export async function findFiles(input: Record<string, unknown>, signal?: AbortSignal, home = homedir()) {
  const pattern = searchPattern(input.pattern);
  const path = await searchPath(input.path, home);
  if (!(await stat(path)).isDirectory()) throw new Error('find 的 path 须为目录。');
  const limit = searchLimit(input.limit);
  const type = input.type;
  if (type !== undefined && type !== 'file' && type !== 'directory') throw new Error('type 须为 file 或 directory。');
  const args = [
    '--glob', '--absolute-path', '--print0', '--color=never', '--no-require-git',
    '--max-results', String(limit + 1),
    ...SEARCH_EXCLUDES.flatMap((name) => ['--exclude', name]),
    ...(type ? ['--type', type] : []),
    '--', pattern, path,
  ];
  const result = await search('fd', args, '\0', (entry) => entry ? resolve(entry) : undefined, limit, signal);
  return { paths: result.matches, truncated: result.truncated };
}

export async function grepFiles(input: Record<string, unknown>, signal?: AbortSignal, home = homedir()) {
  const pattern = searchPattern(input.pattern);
  const path = await searchPath(input.path, home);
  const info = await stat(path);
  if (!info.isDirectory() && !info.isFile()) throw new Error('grep 的 path 须为目录或普通文件。');
  const limit = searchLimit(input.limit);
  const args = [
    '--json', '--no-config', '--no-messages', '--max-filesize', '2M',
    ...(typeof input.glob === 'string' && input.glob ? [`--glob=${input.glob}`] : []),
    ...SEARCH_EXCLUDES.flatMap((name) => ['--glob', `!${name}/`]),
    ...(input.literal === true ? ['--fixed-strings'] : []),
    ...(input.ignoreCase === true ? ['--ignore-case'] : []),
    `--regexp=${pattern}`, '--', path,
  ];
  return search('rg', args, '\n', parseGrepMatch, limit, signal);
}

function searchPattern(pattern: unknown): string {
  if (typeof pattern !== 'string' || !pattern.trim()) throw new Error('pattern 须为非空字符串。');
  return pattern;
}

function searchLimit(limit: unknown): number {
  if (limit === undefined) return outputLimit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > outputLimit) {
    throw new Error(`limit 须为 1 至 ${outputLimit} 的整数。`);
  }
  return limit;
}

async function searchPath(input: unknown, home: string): Promise<string> {
  if (input !== undefined && typeof input !== 'string') throw new Error('path 须为字符串。');
  const root = await realpath(home);
  const requested = typeof input === 'string' ? input.trim() : '';
  const path = await realpath(
    requested === '~' ? root : resolve(home, requested.startsWith('~/') ? requested.slice(2) : requested),
  );
  const offset = relative(root, path);
  if (isAbsolute(offset) || offset === '..' || offset.startsWith(`..${sep}`)) {
    throw new Error('搜索路径须位于 WorkLite 用户的主目录内。');
  }
  if (offset.split(sep).some((part) => SEARCH_EXCLUDES.includes(part))) throw new Error('此路径不在搜索范围内。');
  return path;
}

type GrepMatch = { path: string; line: number; text: string };
function parseGrepMatch(record: string): GrepMatch | undefined {
  if (!record) return undefined;
  const event = JSON.parse(record) as {
    type: string;
    data: { path?: { text?: string }; lines?: { text?: string }; line_number?: number; submatches?: Array<{ start: number }> };
  };
  const { path, lines, line_number, submatches } = event.data;
  if (event.type !== 'match' || !path?.text || !lines?.text || line_number === undefined) return undefined;
  const text = lines.text.replace(/\r?\n$/, '');
  const matchStart = submatches?.[0]?.start ?? 0;
  const offset = matchStart > 60 ? Buffer.from(text).subarray(0, matchStart).toString().length : matchStart;
  const start = Math.max(0, offset - 60);
  const end = start + 300;
  return { path: path.text, line: line_number, text: `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}` };
}

function searchBinary(tool: 'fd' | 'rg'): string {
  const cwd = process.cwd();
  const fromApi = basename(cwd) === 'api' && basename(dirname(cwd)) === 'apps';
  const root = process.env.WORKLITE_RELEASE_ROOT || (fromApi ? resolve(cwd, '../..') : cwd);
  return join(root, '.data', 'search-tools', process.platform === 'win32' ? `${tool}.exe` : tool);
}

function search<T>(
  tool: 'fd' | 'rg', args: string[], delimiter: string, parse: (record: string) => T | undefined, limit: number, signal?: AbortSignal,
): Promise<{ matches: T[]; truncated: boolean }> {
  const timeout = AbortSignal.timeout(15_000);
  const scopedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return new Promise((resolveResult, reject) => {
    const child = spawn(searchBinary(tool), args, { stdio: ['ignore', 'pipe', 'pipe'], signal: scopedSignal });
    const matches: T[] = [];
    let pending = '';
    let stderr = '';
    let truncated = false;
    child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(0, 2000); });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (truncated) return;
      try {
        const records = (pending + chunk).split(delimiter);
        pending = records.pop() ?? '';
        for (const record of records) {
          const match = parse(record);
          if (match !== undefined) matches.push(match);
          if (matches.length > limit) break;
        }
        if (matches.length > limit || Buffer.byteLength(pending) > maxRecordBytes) {
          truncated = true;
          child.kill();
        }
      } catch (error) {
        child.kill();
        reject(error);
      }
    });
    child.once('error', (error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') reject(new Error(`应用还未安装搜索工具 ${tool}，请执行 pnpm search:prepare。`));
      else reject(scopedSignal.aborted ? scopedSignal.reason : error);
    });
    child.once('close', (code) => {
      if (truncated || code === 0 || (tool === 'rg' && code === 1)) {
        resolveResult({ matches: matches.slice(0, limit), truncated });
      } else {
        reject(new Error(stderr.trim() || `${tool} 搜索失败。`));
      }
    });
  });
}
