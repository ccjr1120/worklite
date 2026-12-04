import { Module } from '@nestjs/common';
import { BgTasksModule } from '../bg-tasks/bg-tasks.module';
import { ChatModule } from '../chat/chat.module';
import { ModelProvidersModule } from '../model-providers/model-providers.module';
import { ChatChannelConfigurationController } from './chat-channel-configuration.controller';
import { ChatChannelConfigurationService } from './chat-channel-configuration.service';
import { ConversationsController } from './conversations.controller';
import { MessageChannelsController } from './message-channels.controller';
import { MessageChannelsService } from './message-channels.service';
import { WechatService } from './wechat/wechat.service';

@Module({
  imports: [ChatModule, BgTasksModule, ModelProvidersModule],
  controllers: [ChatChannelConfigurationController, ConversationsController, MessageChannelsController],
  providers: [ChatChannelConfigurationService, MessageChannelsService, WechatService],
})
export class ConnectionsModule {}
