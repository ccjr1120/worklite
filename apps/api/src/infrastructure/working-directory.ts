import { lstatSync, realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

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

/** A project directory a member is told to work in: an existing absolute path. */
export async function requireDirectory(path: string | undefined): Promise<string> {
  const directory = path?.trim();
  if (!directory || !isAbsolute(directory)) throw new Error('需要工作目录的绝对路径。');
  if (!(await stat(directory).catch(() => undefined))?.isDirectory()) throw new Error(`工作目录 ${directory} 不存在。`);
  return directory;
}
