import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { eq } from 'drizzle-orm';
import type { ChatChannelConfigurationView, UpdateChatChannelRequest } from '@worklite/contracts';
import { chatChannels, type Database } from '@worklite/db';
import { DATABASE } from '../../infrastructure/database.module';
import { decryptSecret } from './connection-secrets';
import type { WechatService } from './wechat/wechat.service';

export const WECHAT_CHANNEL_ID = 'wechat' as const;

@Injectable()
export class ChatChannelConfigurationService {
  constructor(@Inject(DATABASE) private readonly db: Database, private readonly modules: ModuleRef) {}

  async get(channelId: string): Promise<ChatChannelConfigurationView> {
    const row = await this.requireChannel(channelId);
    return {
      id: channelId as ChatChannelConfigurationView['id'], updatedAt: row.updatedAt.toISOString(),
      wechat: channelId === WECHAT_CHANNEL_ID ? {
        botId: row.wechatBotId, hasToken: Boolean(row.wechatBotToken), allowedUserId: row.wechatAllowedUserId,
        status: row.wechatStatus, lastError: row.wechatLastError,
        login: this.modules.get<WechatService | undefined>('WECHAT_UPGRADE_TRANSPORT', { strict: false })?.loginView() ?? null,
      } : undefined,
    };
  }

  async update(channelId: string, input: UpdateChatChannelRequest): Promise<ChatChannelConfigurationView> {
    await this.requireChannel(channelId);
    const config = input?.wechat;
    if (!config?.allowedUserId?.trim()) throw new BadRequestException('The WeChat allowed user id is required.');
    return this.updateWechat({ wechatAllowedUserId: config.allowedUserId.trim() });
  }

  async wechatSecret() {
    const row = await this.requireChannel(WECHAT_CHANNEL_ID);
    return { ...row, botToken: row.wechatBotToken ? decryptSecret(row.wechatBotToken) : null };
  }

  async updateWechat(patch: Partial<typeof chatChannels.$inferInsert>): Promise<ChatChannelConfigurationView> {
    await this.db.update(chatChannels).set({ ...patch, updatedAt: new Date() }).where(eq(chatChannels.id, WECHAT_CHANNEL_ID));
    return this.get(WECHAT_CHANNEL_ID);
  }

  private async requireChannel(channelId: string) {
    if (channelId !== WECHAT_CHANNEL_ID) throw new NotFoundException('Chat channel not found.');
    const [row] = await this.db.select().from(chatChannels).where(eq(chatChannels.id, channelId)).limit(1);
    if (!row) throw new NotFoundException('Chat channel not found.');
    return row;
  }
}
