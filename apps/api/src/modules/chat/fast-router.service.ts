import { BadRequestException, ConflictException, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { CODER_AGENT_IDS, GROUP_AGENTS, type ConversationQuote, type MentionPosition, type VoiceMetadata, type GroupAgentId } from '@worklite/contracts';
import { GatewayService } from '../model-providers/gateway.service';
import { ConversationsService } from './conversations.service';
import { ROUTER_ACTIONS, startRedeploy, type RouterAction } from './fast-router-actions';
import { CHOICE_REQUEST, decide, FAST_ROUTER_CONTEXT, FAST_ROUTER_MODEL, FAST_ROUTER_QUESTIONS, readJudgments, routerState } from './fast-router';
import { GroupTurnService } from './group-turn.service';

const CHOICE_AGENTS: readonly GroupAgentId[] = ['chat', ...CODER_AGENT_IDS];

/** Fast Router: dispatches a Web message nobody was @-mentioned in. It runs no turn; it asks Jev and @s the member. */
@Injectable()
export class FastRouterService implements OnModuleDestroy {
  private readonly logger = new Logger(FastRouterService.name);
  private readonly pending = new Map<AbortController, Promise<void>>();

  private stopping = false;
  private readonly lastDispatch = new Map<string, Promise<void>>();

  constructor(
    private readonly conversations: ConversationsService,
    private readonly group: GroupTurnService,
    private readonly gateway: GatewayService,
  ) {}

  /** Puts the message in the group at once, then dispatches it in the background. A failure is answered in the group by Fast Router. */
  send(conversationId: string, text: string, mentions: GroupAgentId[] = [], taskId?: string, stop = false, clientMessageId?: string, mentionPositions: MentionPosition[] = [], voice?: VoiceMetadata, quoteId?: string): void {
    if (this.stopping) throw new ConflictException('WorkLite 正在关闭。');
    if (!text.trim()) throw new BadRequestException('消息不能为空。');
    this.conversations.get(conversationId);
    if (!Array.isArray(mentions) || mentions.some((agent) => !Object.hasOwn(GROUP_AGENTS, agent))) throw new BadRequestException('无效的群成员。');
    if (taskId && mentions.length !== 1) throw new BadRequestException('请选择一个任务成员。');
    const messageId = clientMessageId && `msg_${clientMessageId}`;
    if (messageId) {
      const previous = this.conversations.findMessage(conversationId, messageId);
      if (previous) {
        if (previous.kind !== 'input' || previous.payload.text !== text || JSON.stringify(previous.payload.mentions) !== JSON.stringify(mentions) || JSON.stringify(previous.payload.mentionPositions) !== JSON.stringify(mentionPositions)
          || previous.payload.quote?.messageId !== quoteId || JSON.stringify(previous.payload.voice) !== JSON.stringify(voice)) {
          throw new ConflictException('该消息标识已用于其他内容。');
        }
        return;
      }
    }
    const quote = quoteId === undefined ? undefined : this.conversations.resolveQuote(conversationId, quoteId);
    const recent = this.conversations.recentTexts(conversationId, FAST_ROUTER_CONTEXT);
    if (taskId && taskId !== 'new') {
      const title = this.group.deliver(conversationId, mentions[0]!, taskId, text, stop, quote);
      this.conversations.append(conversationId, 'user', 'input', { text, mentions, mentionPositions, quote }, messageId);
      if (!stop) this.noteForward(conversationId, mentions[0]!, title);
      return;
    }
    const message = this.conversations.append(conversationId, 'user', 'input', { text, mentions, mentionPositions, voice, quote }, messageId);
    const controller = new AbortController();
    const previous = this.lastDispatch.get(conversationId) ?? Promise.resolve();
    const dispatch = previous.then(async () => {
      for (const agent of mentions.length ? new Set(mentions) : [undefined]) {
        await this.dispatch(conversationId, text, recent, controller.signal, message.id, quote, agent, taskId === 'new');
      }
    }).finally(() => {
      this.pending.delete(controller);
      if (this.lastDispatch.get(conversationId) === dispatch) this.lastDispatch.delete(conversationId);
    });
    this.pending.set(controller, dispatch);
    this.lastDispatch.set(conversationId, dispatch);
  }

  private noteForward(conversationId: string, agent: GroupAgentId, title: string): void {
    this.conversations.append(conversationId, 'router', 'note', { text: `@${GROUP_AGENTS[agent]}: ${title}` });
  }

  isDispatching(conversationId: string): boolean {
    return this.lastDispatch.has(conversationId);
  }

  /** Resolves once every message sent so far has been dispatched or answered with a failure. */
  async idle(): Promise<void> {
    await Promise.all(this.pending.values());
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    for (const controller of this.pending.keys()) controller.abort();
    await this.idle();
  }

  /** Runs a direct action. It is refused while any member is running, since a redeploy would end their turns. */
  private async act(conversationId: string, action: RouterAction): Promise<void> {
    const note = (text: string) => this.conversations.append(conversationId, 'router', 'note', { text });
    if (this.group.anyBusy()) {
      note(ROUTER_ACTIONS[action].refused);
      return;
    }
    const projectRoot = process.env.WORKLITE_PROJECT_ROOT;
    if (!projectRoot) throw new Error('未知部署目录（WORKLITE_PROJECT_ROOT）。');
    note(ROUTER_ACTIONS[action].started);
    await startRedeploy(projectRoot);
  }

  private async dispatch(conversationId: string, text: string, recent: ReturnType<ConversationsService['recentTexts']>, signal: AbortSignal, messageId: string, snapshot?: ConversationQuote, mentioned?: GroupAgentId, forceNew = false): Promise<void> {
    try {
      signal.throwIfAborted();
      const tasks = forceNew ? [] : this.group.activeTasks(conversationId).filter((task) => !mentioned || task.agent === mentioned);
      if (mentioned && !tasks.length) {
        this.group.wake(conversationId, mentioned, messageId, text, snapshot);
        return;
      }
      const questions: Record<string, unknown> = { ...FAST_ROUTER_QUESTIONS };
      for (const task of tasks) questions[task.id] = {
        type: 'noul', instructions: `Does new_message supplement, correct, answer, or request stopping active task ${task.id}? Judge by its goal and the conversation. If the reference could mean several tasks, mark each plausible task.`,
        criteria: { true: 'Same ongoing task.', false: 'Independent request.' },
      };
      if (tasks.length) questions.stop_task = { type: 'noul', instructions: 'Does the user request cancelling an ongoing task?', criteria: { true: 'Cancel the task.', false: 'Continue working.' } };
      const answers = await this.gateway.systemOne(FAST_ROUTER_MODEL, {
        state: { ...routerState(recent, text), active_tasks: tasks }, questions,
      }, conversationId, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
      const decision = decide(readJudgments(answers), recent.at(-1)?.from);
      if (!mentioned && 'action' in decision) return await this.act(conversationId, decision.action);
      const score = (name: string) => {
        const value = (answers[name] as { noul?: unknown } | undefined)?.noul;
        if (typeof value !== 'number' || !(value >= 0 && value <= 1)) throw new Error('任务判断无效。');
        return value;
      };
      const stop = tasks.length > 0 && score('stop_task') >= 0.8;
      const matches = tasks.filter((task) => score(task.id) >= 0.5);
      if (matches.length === 1 && score(matches[0]!.id) >= 0.8) {
        const task = matches[0]!;
        if (this.group.activeTasks(conversationId).some((active) => active.id === task.id)) {
          const title = this.group.deliver(conversationId, task.agent, task.id, text, stop, snapshot);
          if (!stop) this.noteForward(conversationId, task.agent, title);
        } else if (stop) {
          this.conversations.append(conversationId, 'router', 'note', { text: '该任务已经结束。' });
        } else {
          this.group.wake(conversationId, task.agent, messageId, text, snapshot);
        }
        return;
      }
      const quote = snapshot && { messageId: snapshot.messageId };
      if (matches.length || stop) {
        const newAgent: GroupAgentId = mentioned ?? ('target' in decision ? decision.target : 'chat');
        this.conversations.append(conversationId, 'router', 'note', {
          text: stop ? '要停止哪个任务？' : '这条消息属于哪个任务？',
          options: [
            ...(matches.length ? matches : tasks).map((task) => ({ label: task.title, text, quote, mentions: [task.agent], taskId: task.id, stop })),
            ...(!stop ? [{ label: '作为新任务', text, quote, mentions: [newAgent], taskId: 'new' }] : []),
          ],
        });
        return;
      }
      if (mentioned) {
        this.group.wake(conversationId, mentioned, messageId, text, snapshot);
        return;
      }
      if ('action' in decision) return;
      if (decision.askUser) {
        this.conversations.append(conversationId, 'router', 'note', {
          text: CHOICE_REQUEST,
          options: CHOICE_AGENTS.map((agent) => ({
            label: GROUP_AGENTS[agent],
            text: `@${GROUP_AGENTS[agent]} ${text}`,
            mentions: [agent], quote,
          })),
        });
        return;
      }
      const { target, confidence } = decision;
      this.conversations.append(conversationId, 'router', 'handoff', { text: '', target, confidence });
      this.group.wake(conversationId, target, messageId, text, snapshot);
    } catch (error) {
      if (signal.aborted) return;
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Fast Router failed in ${conversationId}: ${reason}`);
      this.conversations.append(conversationId, 'router', 'note', { text: `路由失败：${reason}` });
    }
  }
}
