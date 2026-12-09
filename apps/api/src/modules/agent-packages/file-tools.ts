import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import type { ToolContext } from '@worklite/agent-runtime';
import type { ToolFile } from './agent-packages';

export type ToolExecutor = (input: Record<string, unknown>, context: ToolContext) => Promise<unknown>;

export const FILE_TOOL_NAMES = ['read', 'edit', 'write', 'bash'] as const;

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[]): ToolFile {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

export const FILE_TOOL_DEFINITIONS = {
  read: tool('read', '读取项目文件或列出目录。', {
    path: { type: 'string', description: '文件或目录的绝对路径。' },
    offset: { type: 'integer', minimum: 1, description: '起始行号，从 1 开始。' },
    limit: { type: 'integer', minimum: 1, description: '最多读取的行数。' },
  }, ['path']),
  edit: tool('edit', '匹配原文，对文件做局部替换。', {
    path: { type: 'string', description: '文件的绝对路径。' },
    oldText: { type: 'string', description: '要替换的原文，必须在文件中唯一出现。' },
    newText: { type: 'string', description: '替换后的内容。' },
  }, ['path', 'oldText', 'newText']),
  write: tool('write', '写入完整文件，可新建或覆盖。', {
    path: { type: 'string', description: '文件的绝对路径。' },
    content: { type: 'string', description: '完整文件内容。' },
  }, ['path', 'content']),
  bash: tool('bash', '运行 shell 命令，取得输出和退出状态。', {
    command: { type: 'string', description: '要运行的命令。' },
    cwd: { type: 'string', description: '工作目录的绝对路径，默认为子任务工作目录。' },
    timeoutSeconds: { type: 'integer', minimum: 1, maximum: 600, description: '超时秒数，默认 120。' },
  }, ['command']),
} satisfies Record<typeof FILE_TOOL_NAMES[number], ToolFile>;


const MAX_OUTPUT = 60_000;

function requirePath(input: Record<string, unknown>): string {
  const path = input.path;
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('path 须为绝对路径。');
  return path;
}

function requireString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== 'string') throw new Error(`${key} 须为字符串。`);
  return value;
}

function clip(text: string): string {
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n…（已截断 ${text.length - MAX_OUTPUT} 字符）` : text;
}

/** Runs an unrestricted shell command; no confirmation step. */
export async function runBash(input: Record<string, unknown>, signal: AbortSignal | undefined, defaultCwd: string): Promise<unknown> {
  const command = requireString(input, 'command');
  const cwd = typeof input.cwd === 'string' && isAbsolute(input.cwd) ? input.cwd : defaultCwd;
  const timeoutSeconds = typeof input.timeoutSeconds === 'number' ? Math.min(600, Math.max(1, input.timeoutSeconds)) : 120;
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/zsh', ['-lc', command], { cwd, signal, timeout: timeoutSeconds * 1000 });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', reject);
    child.on('close', (exitCode, killSignal) => resolve({ exitCode, ...(killSignal ? { signal: killSignal } : {}), output: clip(output) }));
  });
}

export function fileTools(defaultCwd: () => string): Record<string, ToolExecutor> {
  return {
    async read(input) {
      const path = requirePath(input);
      const info = await stat(path);
      if (info.isDirectory()) {
        const entries = await readdir(path, { withFileTypes: true });
        return clip(entries.map((entry) => entry.name + (entry.isDirectory() ? '/' : '')).sort().join('\n'));
      }
      if (!info.isFile()) throw new Error('只支持读取普通文件和目录。');
      const lines = (await readFile(path, 'utf8')).split('\n');
      const offset = typeof input.offset === 'number' ? Math.max(1, Math.floor(input.offset)) : 1;
      const limit = typeof input.limit === 'number' ? Math.max(1, Math.floor(input.limit)) : 2000;
      return clip(lines.slice(offset - 1, offset - 1 + limit).map((line, index) => `${offset + index}\t${line}`).join('\n'));
    },
    async write(input) {
      const path = requirePath(input);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, requireString(input, 'content'));
      return { path, written: true };
    },
    async edit(input) {
      const path = requirePath(input);
      const oldText = requireString(input, 'oldText');
      const newText = requireString(input, 'newText');
      const content = await readFile(path, 'utf8');
      const first = content.indexOf(oldText);
      if (!oldText || first < 0) throw new Error('原文未在文件中找到。');
      if (content.indexOf(oldText, first + 1) >= 0) throw new Error('原文在文件中出现多次，请提供更长的唯一片段。');
      await writeFile(path, content.slice(0, first) + newText + content.slice(first + oldText.length));
      return { path, replaced: true };
    },
    bash: (input, { signal }) => runBash(input, signal, defaultCwd()),
  };
}
