import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { EngineToolUse } from '../engines/engine.types';

export function insideDirectory(root: string, path: string): boolean {
  try {
    const target = resolve(root, path);
    const canonicalRoot = realpathSync(root);
    let parent = target;
    // A write can create the path. Resolve its nearest existing ancestor first.
    for (;;) {
      try {
        return contains(canonicalRoot, resolve(realpathSync(parent), relative(parent, target)));
      } catch (error) {
        const ancestor = dirname(parent);
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || ancestor === parent || lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
        parent = ancestor;
      }
    }
  } catch {
    return false;
  }
}

function contains(root: string, target: string): boolean {
  const offset = relative(root, target);
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

/** A native engine tool use is checked against the task's working directory. */
export function checkWorkingDirectory(use: EngineToolUse, workingDirectory: string): string | undefined {
  if (use.cwd && !insideDirectory(workingDirectory, use.cwd)) return `命令的工作目录 ${use.cwd} 不在任务工作目录 ${workingDirectory} 内。`;
  const outside = use.paths.find((path) => !insideDirectory(workingDirectory, path));
  if (outside) return `文件 ${outside} 不在任务工作目录 ${workingDirectory} 内。`;
  if (use.tool === 'permissions') return '任务只能在工作目录内运行，不授予额外权限。';
  return undefined;
}
