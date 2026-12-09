import { Injectable } from '@nestjs/common';
import type { ConversationStreamEvent } from '@worklite/contracts';
import { GroupTurnService } from '../chat/group-turn.service';
import { ConversationsService } from '../chat/conversations.service';

@Injectable()
export class MessageChannelsService {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly group: GroupTurnService,
  ) {}

  messages(conversationId: string, after?: number) {
    return this.conversations.messages(conversationId, after);
  }

  message(conversationId: string, messageId: string) {
    return this.conversations.message(conversationId, messageId);
  }

  queue(conversationId: string): Extract<ConversationStreamEvent, { type: 'queue' }> {
    return { type: 'queue', queuedMessages: this.group.queuedMessages(conversationId) };
  }

  subscribe(listener: (conversationId: string, event: ConversationStreamEvent) => void): () => void {
    return this.conversations.subscribe(listener);
  }
}
