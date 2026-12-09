import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { LoopMessage } from '@worklite/agent-runtime';
import { CODER_AGENT_IDS, type CoderAgentId } from '@worklite/contracts';
import { seedAgentPackage } from '../agent-packages/agent-packages';
import { CoderService } from '../coder/coder.service';
import { historyWindow } from './chat-history';
import { ConversationsService } from './conversations.service';
import { GroupTurnService, type MemberRunner, type MemberTurn } from './group-turn.service';

/**
 * Code assistant and Mini Program assistant as group members. Each turn they get the group messages
 * they have not seen, reply in the group, and keep only what they received and their final reply.
 */
@Injectable()
export class CoderMemberService implements OnModuleInit {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly group: GroupTurnService,
    private readonly coder: CoderService,
  ) {}

  onModuleInit(): void {
    for (const agent of CODER_AGENT_IDS) this.group.register(agent, this.runner(agent));
  }

  private runner(agent: CoderAgentId): MemberRunner {
    return {
      run: async ({ conversationId, runId, trace, input, startedAt, signal }: MemberTurn): Promise<LoopMessage[]> => {
        const cursor = this.conversations.cursor(conversationId, agent);
        // The Mini Program assistant needs no project for account and platform work; it starts in its own package.
        const workingDirectory = cursor.workingDirectory || (agent === 'miniprogram' ? await seedAgentPackage(agent) : '');
        const history = historyWindow(this.conversations.modelMessages(conversationId, agent));
        const task = { agent, conversationId, input, history, workingDirectory, trace };
        const report = await this.coder.run(task, {
          setWorkingDirectory: (directory) => this.conversations.updateCursor(conversationId, agent, { workingDirectory: directory }),
          onReport: async ({ summary, artifacts }) => {
            if (summary) {
              this.conversations.append(conversationId, agent, 'note', { text: summary, replyDurationMs: Math.round(performance.now() - startedAt), runId });
            }
            for (const path of artifacts) this.conversations.append(conversationId, agent, 'artifact', { path, runId });
          },
        }, signal);
        return [
          { role: 'user', content: input },
          { role: 'assistant', content: [{ type: 'text', text: report.summary || '（已发送产物）' }] },
        ];
      },
    };
  }
}
