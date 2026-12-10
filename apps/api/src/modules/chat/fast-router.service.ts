import { BadRequestException, ConflictException, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { CODER_AGENT_IDS, GROUP_AGENTS, type GroupAgentId } from '@worklite/contracts';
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

  constructor(
    private readonly conversations: ConversationsService,
    private readonly group: GroupTurnService,
    private readonly gateway: GatewayService,
  ) {}

  /** Puts the message in the group at once, then dispatches it in the background. A failure is answered in the group by Fast Router. */
  send(conversationId: string, text: string): void {
    if (!text.trim()) throw new BadRequestException('消息不能为空。');
    this.conversations.get(conversationId);
    const recent = this.conversations.recentTexts(conversationId, FAST_ROUTER_CONTEXT);
    this.conversations.append(conversationId, 'user', 'input', { text, mentions: [] });
    const controller = new AbortController();
    this.pending.set(controller, this.dispatch(conversationId, text, recent, controller.signal).finally(() => this.pending.delete(controller)));
  }

  /** Resolves once every message sent so far has been dispatched or answered with a failure. */
  async idle(): Promise<void> {
    await Promise.all(this.pending.values());
  }

  onModuleDestroy(): void {
    for (const controller of this.pending.keys()) controller.abort();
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

  private async dispatch(conversationId: string, text: string, recent: ReturnType<ConversationsService['recentTexts']>, signal: AbortSignal): Promise<void> {
    try {
      const answers = await this.gateway.systemOne(FAST_ROUTER_MODEL, { state: routerState(recent, text), questions: FAST_ROUTER_QUESTIONS }, conversationId, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
      const decision = decide(readJudgments(answers), recent.at(-1)?.from);
      if ('action' in decision) return await this.act(conversationId, decision.action);
      if (decision.askUser) {
        this.conversations.append(conversationId, 'router', 'note', {
          text: CHOICE_REQUEST,
          options: CHOICE_AGENTS.map((agent) => ({
            label: GROUP_AGENTS[agent],
            text: `@${GROUP_AGENTS[agent]} ${text}`,
            mentions: [agent],
          })),
        });
        return;
      }
      const { target, confidence } = decision;
      const handoff = this.conversations.append(conversationId, 'router', 'handoff', { text: '', target, confidence });
      this.group.wake(conversationId, target, handoff.id, text);
    } catch (error) {
      if (error instanceof ConflictException) return;
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Fast Router failed in ${conversationId}: ${reason}`);
      this.conversations.append(conversationId, 'router', 'note', { text: `路由失败：${reason}` });
    }
  }
}
