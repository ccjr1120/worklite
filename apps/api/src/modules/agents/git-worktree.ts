import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function git(directory: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', directory, ...args], { maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

// Serializes merge-back per original checkout and base branch so parallel tasks and Coder
// developer lanes of one repository never merge concurrently. Entries clean up once settled.
const mergeQueues = new Map<string, Promise<unknown>>();

export function enqueueTaskMerge<T>(projectDirectory: string, baseBranch: string, run: () => Promise<T>): Promise<T> {
  const key = `${projectDirectory}#${baseBranch}`;
  const queued = (mergeQueues.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
  mergeQueues.set(key, queued);
  void queued.finally(() => { if (mergeQueues.get(key) === queued) mergeQueues.delete(key); });
  return queued;
}

type TaskMergeOutcome =
  | { status: 'merged'; cleanupPending: boolean }
  | { status: 'conflict'; error: string };

// Merges the task branch back into the base branch on the original checkout. Callers serialize
// merges per repository and branch. A conflict (or a checkout that moved off the base branch)
// aborts the merge and retains the worktree and branch for manual resolution.
export async function mergeTaskWorktree(task: { projectDirectory: string; worktreePath: string; worktreeBranch: string; baseBranch: string }): Promise<TaskMergeOutcome> {
  const currentBranch = await git(task.projectDirectory, ['branch', '--show-current']);
  if (currentBranch !== task.baseBranch) {
    return { status: 'conflict', error: `原工作区当前在分支 ${currentBranch || '(detached HEAD)'}，已不在任务捕获时的分支 ${task.baseBranch}，未执行自动合并；任务分支 ${task.worktreeBranch} 与 worktree ${task.worktreePath} 已保留，请手动合并。` };
  }
  // Merge only integrates committed work, so commit whatever the Coder left uncommitted in
  // its worktree first; the worktree is the task's own workspace, so this touches nothing else.
  const dirty = await git(task.worktreePath, ['status', '--porcelain']);
  if (dirty) {
    await git(task.worktreePath, ['add', '-A']);
    await git(task.worktreePath, ['commit', '-m', `chore(worklite): commit remaining task changes on ${task.worktreeBranch}`]);
  }
  try {
    await git(task.projectDirectory, ['merge', '--no-ff', task.worktreeBranch]);
  } catch (error) {
    const conflicting = await git(task.projectDirectory, ['diff', '--name-only', '--diff-filter=U']).catch(() => '');
    await git(task.projectDirectory, ['merge', '--abort']).catch(() => undefined);
    const detail = conflicting ? `冲突文件：${conflicting.split('\n').join('、')}` : `合并输出：${errorMessage(error)}`;
    return { status: 'conflict', error: `自动合并任务分支 ${task.worktreeBranch} 到 ${task.baseBranch} 失败（${detail}）；worktree ${task.worktreePath} 与分支已保留，请手动合并后清理。` };
  }
  let cleanupPending = false;
  try {
    await git(task.projectDirectory, ['worktree', 'remove', task.worktreePath]);
  } catch {
    try { await git(task.projectDirectory, ['worktree', 'remove', '--force', task.worktreePath]); }
    catch { cleanupPending = true; }
  }
  if (!cleanupPending) await git(task.projectDirectory, ['branch', '-d', task.worktreeBranch]).catch(() => { cleanupPending = true; });
  return { status: 'merged', cleanupPending };
}

// A merge interrupted by an API restart can leave MERGE_HEAD behind; abort it so the original
// checkout is usable and the task reports the interrupted merge as a conflict.
export async function reconcileInterruptedMerge(task: { projectDirectory: string }): Promise<boolean> {
  const merging = await git(task.projectDirectory, ['rev-parse', '--verify', 'MERGE_HEAD']).then(() => true).catch(() => false);
  if (merging) await git(task.projectDirectory, ['merge', '--abort']).catch(() => undefined);
  return merging;
}

function errorMessage(error: unknown): string {
  const stderr = (error as { stderr?: unknown })?.stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr.trim() : error instanceof Error ? error.message : String(error);
  return text.length > 500 ? `${text.slice(0, 497)}…` : text;
}

