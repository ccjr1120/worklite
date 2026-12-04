import { Module } from '@nestjs/common';
import { BgTasksModule } from '../bg-tasks/bg-tasks.module';
import { ModelProvidersModule } from '../model-providers/model-providers.module';
import { ChatService } from './chat.service';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';

@Module({
  imports: [BgTasksModule, ModelProvidersModule],
  controllers: [ConversationsController],
  providers: [ConversationsService, ChatService],
  exports: [ConversationsService, ChatService],
})
export class ChatModule {}
