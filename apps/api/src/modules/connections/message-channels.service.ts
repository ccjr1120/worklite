import { Injectable } from '@nestjs/common';
import type { ConversationStreamEvent } from '@worklite/contracts';
import { ChatService } from '../chat/chat.service';
import { ConversationsService } from '../chat/conversations.service';

@Injectable()
export class MessageChannelsService {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly chat: ChatService,
  ) {}

  messages(conversationId: string, after?: number) {
    return this.conversations.messages(conversationId, after);
  }

  message(conversationId: string, messageId: string) {
    return this.conversations.message(conversationId, messageId);
  }

  queue(conversationId: string): Extract<ConversationStreamEvent, { type: 'queue' }> {
    return { type: 'queue', queuedMessages: this.chat.queuedMessages(conversationId) };
  }

  subscribe(listener: (conversationId: string, event: ConversationStreamEvent) => void): () => void {
    return this.conversations.subscribe(listener);
  }
}
