import { Injectable } from '@nestjs/common';
import type { BgTaskListMessage, ChatUsageMessage, ConversationStreamEvent } from '@worklite/contracts';
import { BgTasksService } from '../bg-tasks/bg-tasks.service';
import { ConversationsService } from '../chat/conversations.service';
import { GatewayService } from '../model-providers/gateway.service';

@Injectable()
export class MessageChannelsService {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly tasks: BgTasksService,
    private readonly gateway: GatewayService,
  ) {}

  backgroundTasks(): BgTaskListMessage {
    return { type: 'bg-task-list', payload: this.tasks.overview() };
  }

  async chatUsage(conversationId: string): Promise<ChatUsageMessage> {
    const conversation = this.conversations.get(conversationId);
    const payload = await this.gateway.stats({
      conversationId, surface: 'chat', from: conversation.createdAt.toISOString(),
    });
    return { type: 'chat-usage', payload };
  }

  messages(conversationId: string, after?: number) {
    return this.conversations.messages(conversationId, after);
  }

  message(conversationId: string, messageId: string) {
    return this.conversations.message(conversationId, messageId);
  }

  questions(conversationId: string): Extract<ConversationStreamEvent, { type: 'questions' }> {
    return { type: 'questions', openQuestions: this.tasks.openQuestions(conversationId) };
  }

  subscribe(listener: (conversationId: string, event: ConversationStreamEvent) => void): () => void {
    return this.conversations.subscribe(listener);
  }
}
