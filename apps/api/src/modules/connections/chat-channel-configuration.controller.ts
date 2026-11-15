import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import type { ChatChannelView, UpdateChatChannelRequest } from '@worklite/contracts';
import { ChatChannelConfigurationService } from './chat-channel-configuration.service';
import { WechatService } from './wechat/wechat.service';

@Controller('chat/channels')
export class ChatChannelConfigurationController {
  constructor(private readonly configuration: ChatChannelConfigurationService, private readonly wechat: WechatService) {}

  @Get()
  list(): ChatChannelView[] {
    return [
      { id: 'web', name: 'Web', builtIn: true, presentation: ['streaming', 'markdown', 'questions', 'execution records'] },
      { id: 'wechat', name: '微信', builtIn: false, presentation: ['text messages', 'QR images'] },
    ];
  }

  @Get(':channelId')
  get(@Param('channelId') channelId: string) {
    this.requireWechat(channelId);
    return this.configuration.get(channelId);
  }

  @Patch(':channelId')
  async update(@Param('channelId') channelId: string, @Body() body: UpdateChatChannelRequest) {
    this.requireWechat(channelId);
    await this.configuration.update(channelId, body);
    await this.wechat.connect();
    return this.configuration.get(channelId);
  }

  @Post(':channelId/login')
  startLogin(@Param('channelId') channelId: string) {
    this.requireWechat(channelId);
    return this.wechat.startLogin();
  }

  @Delete(':channelId/login')
  async cancelLogin(@Param('channelId') channelId: string) {
    this.requireWechat(channelId);
    await this.wechat.cancelLogin();
    return this.configuration.get(channelId);
  }

  @Post(':channelId/disconnect')
  disconnect(@Param('channelId') channelId: string) {
    this.requireWechat(channelId);
    return this.wechat.disconnect();
  }

  private requireWechat(channelId: string) {
    if (channelId !== 'wechat') throw new BadRequestException('This Chat channel is not configurable.');
  }
}
