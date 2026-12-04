import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import type { ChatChannelConfigurationView, UpdateChatChannelRequest } from '@worklite/contracts';
import { ChatChannelConfigurationService } from './chat-channel-configuration.service';
import { WechatService } from './wechat/wechat.service';

@Controller('chat/channels')
export class ChatChannelConfigurationController {
  constructor(private readonly configuration: ChatChannelConfigurationService, private readonly wechat: WechatService) {}

  @Get(':channelId')
  get(@Param('channelId') channelId: string) {
    this.requireWechat(channelId);
    return this.view();
  }

  @Patch(':channelId')
  async update(@Param('channelId') channelId: string, @Body() body: UpdateChatChannelRequest) {
    this.requireWechat(channelId);
    await this.configuration.update(channelId, body);
    await this.wechat.connect();
    return this.view();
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
    return this.view();
  }

  @Post(':channelId/disconnect')
  async disconnect(@Param('channelId') channelId: string) {
    this.requireWechat(channelId);
    await this.wechat.disconnect();
    return this.view();
  }

  private async view(): Promise<ChatChannelConfigurationView> {
    const view = await this.configuration.get('wechat');
    return { ...view, wechat: { ...view.wechat!, login: this.wechat.loginView() } };
  }

  private requireWechat(channelId: string) {
    if (channelId !== 'wechat') throw new BadRequestException('This Chat channel is not configurable.');
  }
}
