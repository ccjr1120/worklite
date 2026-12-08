import { Module } from '@nestjs/common';
import { BgTasksModule } from '../bg-tasks/bg-tasks.module';
import { EnginesModule } from '../engines/engines.module';
import { ModelProvidersModule } from '../model-providers/model-providers.module';
import { ChatService } from './chat.service';
import { ConversationsService } from './conversations.service';

@Module({
  imports: [BgTasksModule, EnginesModule, ModelProvidersModule],
  providers: [ConversationsService, ChatService],
  exports: [ConversationsService, ChatService],
})
export class ChatModule {}
