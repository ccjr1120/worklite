import { insideDirectory } from '../../infrastructure/working-directory';
import type { EngineToolUse } from '../engines/engine.types';

/** A native engine tool use is checked against the task's working directory. */
export function checkWorkingDirectory(use: EngineToolUse, workingDirectory: string): string | undefined {
  if (use.cwd && !insideDirectory(workingDirectory, use.cwd)) return `命令的工作目录 ${use.cwd} 不在任务工作目录 ${workingDirectory} 内。`;
  const outside = use.paths.find((path) => !insideDirectory(workingDirectory, path));
  if (outside) return `文件 ${outside} 不在任务工作目录 ${workingDirectory} 内。`;
  if (use.tool === 'permissions') return '任务只能在工作目录内运行，不授予额外权限。';
  return undefined;
}
