import { BadRequestException, ConflictException, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { LoopMessage } from '@worklite/agent-runtime';
import { GROUP_AGENTS, type GroupAgentId, type QueuedConversationMessage } from '@worklite/contracts';
import { RunTrace, type FinalRunStatus } from '../../infrastructure/run-recorder';
import { ConversationsService } from './conversations.service';
import { DbRunRecorder } from './run-recorder.service';

/** One member turn: the group messages the member has not seen, as a single user message. */
export type MemberTurn = {
  conversationId: string;
  agent: GroupAgentId;
  runId: string;
  /** Records the run's steps; hand it to everything the member launches. */
  trace: RunTrace;
  input: string;
  startedAt: number;
  signal: AbortSignal;
};

/** What a member does in its turn. It appends its own group messages and returns the model messages to keep. */
export type MemberRunner = { run(turn: MemberTurn): Promise<LoopMessage[]> };

/** A user message addressed to one or more members; it enters the group once, when the first of them starts. */
type Delivery = { appended: boolean; messageId?: string; text: string; mentions: GroupAgentId[] };
type Entry = QueuedConversationMessage & { delivery: Delivery };
type Queue = { conversationId: string; agent: GroupAgentId; pending: Entry[]; controller: AbortController; finished?: Promise<void> };

export const INTERRUPTED_NOTE = 'WorkLite 重启，本轮运行已中断。';

export function newRunId(): string {
  return `run_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
}

const key = (conversationId: string, agent: GroupAgentId) => `${conversationId}\u0000${agent}`;

/** Turn queues keyed by (conversation, member): serial per member, parallel across members. */
@Injectable()
export class GroupTurnService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(GroupTurnService.name);
  private readonly queues = new Map<string, Queue>();
  private readonly runners = new Map<GroupAgentId, MemberRunner>();
  private stopping = false;

  constructor(private readonly conversations: ConversationsService, private readonly runs: DbRunRecorder) {}

  register(agent: GroupAgentId, runner: MemberRunner): void {
    this.runners.set(agent, runner);
  }

  onApplicationBootstrap(): void {
    if (process.env.WORKLITE_PREFLIGHT === '1') return;
    for (const { id, conversationId, agent } of this.runs.interruptRunning()) {
      this.conversations.append(conversationId, agent, 'note', { text: INTERRUPTED_NOTE, runId: id });
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    for (const queue of this.queues.values()) queue.controller.abort(new Error('WorkLite is shutting down.'));
    await Promise.allSettled([...this.queues.values()].map((queue) => queue.finished));
  }

  isBusy(conversationId: string): boolean {
    return this.busyAgents(conversationId).length > 0;
  }

  /** Whether any member of any group is running or has a queued message. */
  anyBusy(): boolean {
    return this.queues.size > 0;
  }

  busyAgents(conversationId: string): GroupAgentId[] {
    return (Object.keys(GROUP_AGENTS) as GroupAgentId[]).filter((agent) => this.queues.has(key(conversationId, agent)));
  }

  queuedMessages(conversationId: string): QueuedConversationMessage[] {
    return [...this.queues.values()].filter((queue) => queue.conversationId === conversationId)
      .flatMap((queue) => queue.pending.map(({ id, agent, text }) => ({ id, agent, text })));
  }

  /** The user's message: each mentioned member receives it once; without mentions it goes to Chat. */
  send(conversationId: string, text: string, mentions: readonly GroupAgentId[]): void {
    if (this.stopping) throw new ConflictException('WorkLite 正在关闭。');
    if (!text.trim()) throw new BadRequestException('消息不能为空。');
    if (!Array.isArray(mentions) || mentions.some((id) => typeof id !== 'string' || !Object.hasOwn(GROUP_AGENTS, id))) {
      throw new BadRequestException('mentions 须为群成员 ID 数组。');
    }
    this.conversations.get(conversationId);
    const unique = [...new Set(mentions)];
    const delivery: Delivery = { appended: false, text, mentions: unique };
    for (const agent of unique.length ? unique : ['chat' as const]) this.enqueue(conversationId, agent, delivery);
  }

  /** Wakes a member for a message already in the group, such as a handoff. */
  wake(conversationId: string, agent: GroupAgentId, messageId: string, text: string): void {
    if (this.stopping) throw new ConflictException('WorkLite 正在关闭。');
    this.enqueue(conversationId, agent, { appended: true, messageId, text, mentions: [] });
  }

  /** Withdraws the member's newest queued message; with none queued, cancels its running turn. */
  interrupt(conversationId: string, agent: GroupAgentId, queuedMessageId?: string): QueuedConversationMessage | undefined {
    this.conversations.get(conversationId);
    const pending = this.queues.get(key(conversationId, agent))?.pending;
    const last = pending?.at(-1);
    if (queuedMessageId && last?.id !== queuedMessageId) throw new ConflictException('队列已更新，请重试。');
    if (last) {
      if (last.delivery.appended) throw new ConflictException('消息已发给群里，无法撤回。');
      pending!.pop();
      this.publishQueue(conversationId);
      return { id: last.id, agent: last.agent, text: last.text };
    }
    this.cancel(conversationId, agent);
  }

  cancel(conversationId: string, agent: GroupAgentId, clearQueue = false): void {
    const queue = this.queues.get(key(conversationId, agent));
    if (!queue) return;
    if (clearQueue && queue.pending.length) {
      queue.pending.length = 0;
      this.publishQueue(conversationId);
    }
    queue.controller.abort(new Error('已取消本轮回复。'));
  }

  private enqueue(conversationId: string, agent: GroupAgentId, delivery: Delivery): void {
    const entry: Entry = { id: randomUUID(), agent, text: delivery.text, delivery };
    const existing = this.queues.get(key(conversationId, agent));
    if (existing) {
      existing.pending.push(entry);
      this.publishQueue(conversationId);
      return;
    }
    const queue: Queue = { conversationId, agent, pending: [], controller: new AbortController() };
    this.queues.set(key(conversationId, agent), queue);
    queue.finished = this.drain(queue, entry);
  }

  private publishQueue(conversationId: string): void {
    this.conversations.publish(conversationId, { type: 'queue', queuedMessages: this.queuedMessages(conversationId) });
  }

  private async drain(queue: Queue, first: Entry): Promise<void> {
    const { conversationId, agent } = queue;
    let entry: Entry | undefined = first;
    try {
      while (entry && !this.stopping) {
        this.conversations.publish(conversationId, { type: 'busy', agent, busy: true });
        await this.turn(queue, entry);
        entry = this.stopping ? undefined : queue.pending.shift();
        if (entry) {
          queue.controller = new AbortController();
          this.publishQueue(conversationId);
        }
      }
    } catch (error) {
      this.logger.error(error);
    } finally {
      this.queues.delete(key(conversationId, agent));
      if (queue.pending.length) this.publishQueue(conversationId);
      this.conversations.publish(conversationId, { type: 'busy', agent, busy: false });
    }
  }

  private async turn(queue: Queue, { delivery }: Entry): Promise<void> {
    const { conversationId, agent } = queue;
    const { signal } = queue.controller;
    const startedAt = performance.now();
    const runId = newRunId();
    if (!delivery.appended) {
      delivery.appended = true;
      delivery.messageId = this.conversations.append(conversationId, 'user', 'input', { text: delivery.text, mentions: delivery.mentions }).id;
    }
    const input = this.conversations.takeUnread(conversationId, agent);
    this.runs.startRun({ id: runId, conversationId, agent, triggerMessageId: delivery.messageId! });
    let status: FinalRunStatus = 'completed';
    let failure: string | undefined;
    try {
      const runner = this.runners.get(agent);
      if (!runner) throw new Error(`${GROUP_AGENTS[agent]} 未就绪。`);
      const trace = new RunTrace(this.runs, runId);
      this.conversations.appendModelMessages(conversationId, agent, await runner.run({ conversationId, agent, runId, trace, input, startedAt, signal }));
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      // Shutting down aborts every turn; those are left interrupted, not cancelled by the user.
      status = signal.aborted ? (this.stopping ? 'interrupted' : 'cancelled') : 'failed';
      failure = cause instanceof Error ? cause.message : String(cause);
      const reason = signal.aborted ? '本轮回复已取消。' : `本轮回复失败：${cause instanceof Error ? cause.message : String(cause)}`;
      if (!signal.aborted) this.logger.warn(`${agent} turn in ${conversationId} failed: ${error instanceof Error ? error.stack : String(error)}`);
      // The member still keeps what it was told, so the next turn does not lose the group's messages.
      if (input) this.conversations.appendModelMessages(conversationId, agent, [{ role: 'user', content: input }, { role: 'assistant', content: [{ type: 'text', text: reason }] }]);
      this.conversations.append(conversationId, agent, 'note', { text: reason, runId });
    } finally {
      this.runs.finishRun(runId, status, status === 'failed' ? failure : undefined);
    }
  }
}
