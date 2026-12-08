import { Controller, Get, Header, Param } from '@nestjs/common';
import type { BgTaskDetailMessage, BgTaskListMessage, ChatUsageMessage } from '@worklite/contracts';
import { MessageChannelsService } from './message-channels.service';

@Controller('message-channels/messages')
export class MessageChannelsController {
  constructor(private readonly messages: MessageChannelsService) {}

  @Get('bg-tasks')
  @Header('Cache-Control', 'no-store')
  backgroundTasks(): BgTaskListMessage {
    return this.messages.backgroundTasks();
  }

  @Get('bg-tasks/:taskId')
  @Header('Cache-Control', 'no-store')
  backgroundTaskDetail(@Param('taskId') taskId: string): Promise<BgTaskDetailMessage> {
    return this.messages.backgroundTaskDetail(taskId);
  }

  @Get('chat-usage/:conversationId')
  @Header('Cache-Control', 'no-store')
  chatUsage(@Param('conversationId') conversationId: string): Promise<ChatUsageMessage> {
    return this.messages.chatUsage(conversationId);
  }
}
