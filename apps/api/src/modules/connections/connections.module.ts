import { Module } from '@nestjs/common';
import { BgTasksModule } from '../bg-tasks/bg-tasks.module';
import { ChatModule } from '../chat/chat.module';
import { ChatChannelConfigurationController } from './chat-channel-configuration.controller';
import { ChatChannelConfigurationService } from './chat-channel-configuration.service';
import { WechatService } from './wechat/wechat.service';

@Module({
  imports: [ChatModule, BgTasksModule],
  controllers: [ChatChannelConfigurationController],
  providers: [ChatChannelConfigurationService, WechatService],
})
export class ConnectionsModule {}
