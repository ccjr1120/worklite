import { isAbsolute, relative, resolve } from 'node:path';
import type { EngineToolUse } from '../engines/engine.types';

export function insideDirectory(root: string, path: string): boolean {
  const target = resolve(root, path);
  const offset = relative(resolve(root), target);
  return offset === '' || (!offset.startsWith('..') && !isAbsolute(offset));
}

/** A native engine tool use is checked against the task's working directory. */
export function checkWorkingDirectory(use: EngineToolUse, workingDirectory: string): string | undefined {
  if (use.cwd && !insideDirectory(workingDirectory, use.cwd)) return `命令的工作目录 ${use.cwd} 不在任务工作目录 ${workingDirectory} 内。`;
  const outside = use.paths.find((path) => !insideDirectory(workingDirectory, path));
  if (outside) return `文件 ${outside} 不在任务工作目录 ${workingDirectory} 内。`;
  if (use.tool === 'permissions') return '任务只能在工作目录内运行，不授予额外权限。';
  return undefined;
}

/** Engine-native tool names grouped into the categories a sub-Agent can be assigned. */
const CATEGORIES: Record<string, string> = {
  Read: 'read', Grep: 'read', Glob: 'read', LS: 'read', NotebookRead: 'read', WebFetch: 'read', WebSearch: 'read', TodoWrite: 'read',
  Edit: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit', fileChange: 'edit',
  Write: 'write',
  Bash: 'bash', BashOutput: 'bash', KillShell: 'bash', commandExecution: 'bash',
};

export function toolCategory(tool: string): string | undefined {
  return CATEGORIES[tool];
}
