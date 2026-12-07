import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnApplicationBootstrap } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { and, asc, desc, eq, gte, inArray } from 'drizzle-orm';
import type { BgTaskList } from '@worklite/contracts';
import { bgTasks, type Database, type StoredBgTaskStatus } from '@worklite/db';
import { DATABASE } from '../../infrastructure/database.module';
import { agentPackageDirectory } from '../agent-packages/agent-packages';
import { CoderService } from '../coder/coder.service';

export type BgTask = typeof bgTasks.$inferSelect;
export type BgTaskStatus = StoredBgTaskStatus;
export type BgTaskCompletion = BgTask & { status: 'completed' | 'failed' };

export type DispatchInput = {
  agent: 'coder';
  mode: BgTask['mode'];
  title?: string;
  requirement: string;
  constraints?: string;
  workingDirectory?: string;
  /** Continue this task instead of creating one. */
  taskId?: string;
};

export type DispatchReceipt = { accepted: true; taskId: string; status: BgTaskStatus; continued: boolean };

export type TaskProgressView = {
  taskId: string;
  title: string;
  status: BgTaskStatus;
  progress: string;
  result: { summary: string; artifacts: string[] } | null;
  error: string | null;
};

export type TaskSummaryView = {
  taskId: string;
  title: string;
  status: BgTaskStatus;
  agent: BgTask['agent'];
  workingDirectory: string;
  createdAt: string;
  updatedAt: string;
};

export type TaskSearchInput = {
  /** Exact project directory of the task. */
  workingDirectory?: string;
  agent?: BgTask['agent'];
  /** Only tasks created at or after this ISO 8601 time. */
  since?: string;
  limit?: number;
};

const ACTIVE: BgTaskStatus[] = ['pending', 'running'];
const TERMINAL: BgTaskStatus[] = ['completed', 'failed', 'cancelled'];
const RECENT_TASK_LIMIT = 7;
const SEARCH_TASK_LIMIT = 20;

export function bgTasksRoot(): string {
  return join(agentPackageDirectory('chat-agent'), 'bg-tasks');
}

/**
 * 后台任务（BG Task）: task objects with their own ids and status, independent of any Chat turn.
 * Chat dispatches and reads them through tools; one execution may span many Chat turns.
 */
@Injectable()
export class BgTasksService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BgTasksService.name);
  private readonly continuing = new Set<string>();
  private readonly running = new Map<string, { controller: AbortController; done: Promise<void>; startedAt: number }>();
  private readonly completionListeners = new Set<(task: BgTaskCompletion) => void>();

  constructor(@Inject(DATABASE) private readonly db: Database, private readonly coder: CoderService) {}

  onApplicationBootstrap(): void {
    if (process.env.WORKLITE_PREFLIGHT === '1') return;
    // An execution cannot survive a restart; its task ends as failed and keeps its last progress.
    const interrupted = this.db.update(bgTasks).set({ status: 'failed', error: 'WorkLite 重启，执行中断。', updatedAt: new Date() })
      .where(inArray(bgTasks.status, ACTIVE)).returning().all();
    for (const task of interrupted) this.notifyCompletion(task);
  }

  async onModuleDestroy(): Promise<void> {
    const active = [...this.running.values()];
    for (const run of active) run.controller.abort(new Error('WorkLite is shutting down.'));
    await Promise.all(active.map((run) => run.done));
  }

  subscribeCompletion(listener: (task: BgTaskCompletion) => void): () => void {
    this.completionListeners.add(listener);
    return () => this.completionListeners.delete(listener);
  }

  async dispatch(conversationId: string, input: DispatchInput): Promise<DispatchReceipt> {
    if (input.agent !== 'coder') throw new BadRequestException('Agent 任务当前只支持 coder。');
    if (input.mode !== 'call_back' && input.mode !== 'silent') throw new BadRequestException('派发模式须为 call_back 或 silent。');
    const requirement = input.requirement?.trim();
    if (!requirement) throw new BadRequestException('任务要求不能为空。');
    if (input.taskId) return this.continueTask(conversationId, input.taskId, requirement, input);

    const workingDirectory = await requireDirectory(input.workingDirectory);
    const id = `bgt_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const directory = join(bgTasksRoot(), id);
    await mkdir(directory, { recursive: true });
    const fields = { id, conversationId, agent: 'coder' as const, mode: input.mode, directory, workingDirectory,
      title: input.title?.trim() || firstLine(requirement), requirement, constraints: input.constraints?.trim() ?? '' };
    await writeRequirement(fields, 1);
    const task = this.db.insert(bgTasks).values(fields).returning().get();
    this.start(task);
    return { accepted: true, taskId: id, status: 'pending', continued: false };
  }

  private async continueTask(conversationId: string, taskId: string, requirement: string, input: DispatchInput): Promise<DispatchReceipt> {
    const task = this.owned(conversationId, taskId);
    if (ACTIVE.includes(task.status) || this.running.has(taskId) || this.continuing.has(taskId)) {
      throw new ConflictException(`任务 ${taskId} 仍在执行，等它结束或取消后再续办。`);
    }
    this.continuing.add(taskId);
    try {
      const workingDirectory = input.workingDirectory ? await requireDirectory(input.workingDirectory) : task.workingDirectory;
      const fields = {
        requirement, workingDirectory, mode: input.mode,
        ...(input.constraints !== undefined ? { constraints: input.constraints.trim() } : {}),
        ...(input.title?.trim() ? { title: input.title.trim() } : {}),
      };
      await writeRequirement({ ...task, ...fields }, randomUUID());
      const updated = this.update(taskId, { ...fields, status: 'pending', progress: '', result: null, error: null });
      this.start(updated);
      return { accepted: true, taskId, status: 'pending', continued: true };
    } finally {
      this.continuing.delete(taskId);
    }
  }

  read(conversationId: string, taskId: string): TaskProgressView {
    return view(this.owned(conversationId, taskId));
  }

  get(taskId: string): BgTask | undefined {
    return this.db.select().from(bgTasks).where(eq(bgTasks.id, taskId)).get();
  }

  list(conversationId: string): BgTask[] {
    return this.db.select().from(bgTasks).where(eq(bgTasks.conversationId, conversationId)).all();
  }

  /** Read-only search of this conversation's recent tasks, newest first. */
  search(conversationId: string, input: TaskSearchInput = {}): TaskSummaryView[] {
    const since = input.since === undefined ? undefined : new Date(input.since);
    if (since && Number.isNaN(since.getTime())) throw new BadRequestException('since 须为 ISO 8601 时间。');
    const workingDirectory = input.workingDirectory?.trim();
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 10), 1), SEARCH_TASK_LIMIT);
    const filters = [eq(bgTasks.conversationId, conversationId)];
    if (workingDirectory) filters.push(eq(bgTasks.workingDirectory, workingDirectory));
    if (input.agent) filters.push(eq(bgTasks.agent, input.agent));
    if (since) filters.push(gte(bgTasks.createdAt, since));
    return this.db.select({
      id: bgTasks.id, title: bgTasks.title, status: bgTasks.status, agent: bgTasks.agent,
      workingDirectory: bgTasks.workingDirectory, createdAt: bgTasks.createdAt, updatedAt: bgTasks.updatedAt,
    }).from(bgTasks).where(and(...filters))
      .orderBy(desc(bgTasks.createdAt), desc(bgTasks.id)).limit(limit).all()
      .map(({ id, createdAt, updatedAt, ...task }) => ({
        taskId: id, ...task, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString(),
      }));
  }

  overview(): BgTaskList {
    const fields = { id: bgTasks.id, title: bgTasks.title, status: bgTasks.status };
    const now = performance.now();
    return this.db.transaction((tx) => ({
      running: tx.select({ ...fields, progress: bgTasks.progress }).from(bgTasks).where(inArray(bgTasks.status, ACTIVE))
        .orderBy(asc(bgTasks.createdAt), asc(bgTasks.id)).all().map((task) => {
          const run = task.status === 'running' ? this.running.get(task.id) : undefined;
          return run ? { ...task, elapsedMs: Math.round(now - run.startedAt) } : task;
        }),
      completed: tx.select(fields).from(bgTasks).where(inArray(bgTasks.status, TERMINAL))
        .orderBy(desc(bgTasks.updatedAt), desc(bgTasks.id)).limit(RECENT_TASK_LIMIT).all(),
    }));
  }

  hasActive(conversationId: string): boolean {
    return this.list(conversationId).some((task) => ACTIVE.includes(task.status) || this.running.has(task.id) || this.continuing.has(task.id));
  }

  cancel(conversationId: string, taskId: string): TaskProgressView {
    const task = this.owned(conversationId, taskId);
    const run = this.running.get(taskId);
    if (run) run.controller.abort(new Error('任务已取消。'));
    else if (task.status === 'pending') this.finish(taskId, { status: 'cancelled' });
    return view(this.get(taskId)!);
  }

  private owned(conversationId: string, taskId: string): BgTask {
    const task = this.db.select().from(bgTasks).where(and(eq(bgTasks.id, taskId), eq(bgTasks.conversationId, conversationId))).get();
    if (!task) throw new NotFoundException(`当前会话中没有任务 ${taskId}。`);
    return task;
  }

  private start(task: BgTask): void {
    const controller = new AbortController();
    const startedAt = performance.now();
    const done = Promise.resolve().then(() => this.execute(task, controller.signal)).finally(() => this.running.delete(task.id));
    this.running.set(task.id, { controller, done, startedAt });
  }

  // 待执行 → 执行中 → 已完成 / 失败 / 已取消
  private async execute(task: BgTask, signal: AbortSignal): Promise<void> {
    try {
      signal.throwIfAborted();
      this.update(task.id, { status: 'running' });
      await this.coder.run({
        id: task.id, conversationId: task.conversationId, directory: task.directory, title: task.title, requirement: task.requirement,
        constraints: task.constraints, workingDirectory: task.workingDirectory, engineSessionId: task.engineSessionId,
      }, {
        onEngine: async (engine) => {
          // A continuation stays on the engine whose session it resumes.
          if (task.engine && task.engine !== engine) throw new Error(`任务 ${task.id} 由 ${task.engine} 开始，续办须使用同一执行引擎。`);
          this.update(task.id, { engine });
        },
        onSession: async (id) => { this.update(task.id, { engineSessionId: id }); },
        onProgress: async (text) => { this.update(task.id, { progress: text.slice(0, 500) }); },
        onReport: async (report) => { this.finish(task.id, { status: 'completed', result: report }); },
        onQuestion: async (text) => { throw new Error(`后台任务需要确认：${text}`); },
      }, signal, task.engine ?? undefined);
    } catch (error) {
      if (signal.aborted) this.finish(task.id, { status: 'cancelled' });
      else {
        this.logger.warn(`Background task ${task.id} failed: ${error instanceof Error ? error.message : String(error)}`);
        this.finish(task.id, { status: 'failed', error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private finish(taskId: string, change: { status: 'completed' | 'failed' | 'cancelled'; result?: BgTask['result']; error?: string }): void {
    const task = this.db.update(bgTasks).set({
      status: change.status, result: change.result ?? null, error: change.error ?? null, updatedAt: new Date(),
    }).where(and(eq(bgTasks.id, taskId), inArray(bgTasks.status, ACTIVE))).returning().get();
    if (task) this.notifyCompletion(task);
  }

  private update(taskId: string, change: Partial<typeof bgTasks.$inferInsert>): BgTask {
    return this.db.update(bgTasks).set({ ...change, updatedAt: new Date() }).where(eq(bgTasks.id, taskId)).returning().get();
  }

  private notifyCompletion(task: BgTask): void {
    const { status } = task;
    if (task.mode !== 'call_back' || (status !== 'completed' && status !== 'failed')) return;
    for (const listener of this.completionListeners) {
      try { listener({ ...task, status }); }
      catch (error) { this.logger.error(`Background task listener failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }
}

export function view(task: BgTask): TaskProgressView {
  return { taskId: task.id, title: task.title, status: task.status, progress: task.progress, result: task.result ?? null, error: task.error };
}

async function requireDirectory(path: string | undefined): Promise<string> {
  if (!path?.trim() || !isAbsolute(path.trim())) throw new BadRequestException('需要任务工作目录的绝对路径。');
  const directory = path.trim();
  const info = await stat(directory).catch(() => undefined);
  if (!info?.isDirectory()) throw new BadRequestException(`工作目录 ${directory} 不存在。`);
  return directory;
}

async function writeRequirement(task: Pick<BgTask, 'directory' | 'title' | 'requirement' | 'constraints' | 'workingDirectory'>, revision: 1 | string): Promise<void> {
  const content = [`# ${task.title}`, '', task.requirement, task.constraints ? `\n## 约束\n\n${task.constraints}` : '', `\n工作目录：${task.workingDirectory}`, ''].join('\n');
  await writeFile(join(task.directory, revision === 1 ? 'task.md' : `task-${revision}.md`), content);
}

function firstLine(text: string): string {
  const line = text.split('\n').find((item) => item.trim())?.trim() ?? text;
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}
