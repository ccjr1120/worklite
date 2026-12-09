import { Injectable } from '@nestjs/common';
import type { ConversationStreamEvent } from '@worklite/contracts';
import { GroupTurnService } from '../chat/group-turn.service';
import { ConversationsService } from '../chat/conversations.service';
import { DbRunRecorder } from '../chat/run-recorder.service';

@Injectable()
export class MessageChannelsService {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly group: GroupTurnService,
    private readonly recorder: DbRunRecorder,
  ) {}

  messages(conversationId: string, after?: number) {
    return this.conversations.messages(conversationId, after);
  }

  latestMessage(conversationId: string) {
    return this.conversations.latestMessage(conversationId);
  }

  message(conversationId: string, messageId: string) {
    return this.conversations.message(conversationId, messageId);
  }

  runs(conversationId: string) {
    return this.recorder.listRuns(conversationId);
  }

  run(conversationId: string, runId: string) {
    return this.recorder.getRun(conversationId, runId);
  }

  queue(conversationId: string): Extract<ConversationStreamEvent, { type: 'queue' }> {
    return { type: 'queue', queuedMessages: this.group.queuedMessages(conversationId) };
  }

  subscribe(listener: (conversationId: string, event: ConversationStreamEvent) => void): () => void {
    return this.conversations.subscribe(listener);
  }
}
