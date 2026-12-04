import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { ChatChannelConfigurationView, UpdateChatChannelRequest } from '@worklite/contracts';
import { chatChannels, type Database } from '@worklite/db';
import { DATABASE } from '../../infrastructure/database.module';
import { decryptSecret } from './connection-secrets';

const WECHAT_CHANNEL_ID = 'wechat' as const;

@Injectable()
export class ChatChannelConfigurationService {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async get(channelId: string): Promise<Omit<ChatChannelConfigurationView, 'wechat'> & { wechat?: Omit<NonNullable<ChatChannelConfigurationView['wechat']>, 'login'> }> {
    const row = await this.requireChannel(channelId);
    return {
      id: channelId as ChatChannelConfigurationView['id'], updatedAt: row.updatedAt.toISOString(),
      wechat: channelId === WECHAT_CHANNEL_ID ? {
        botId: row.wechatBotId, hasToken: Boolean(row.wechatBotToken), allowedUserId: row.wechatAllowedUserId,
        status: row.wechatStatus, lastError: row.wechatLastError,
      } : undefined,
    };
  }

  async update(channelId: string, input: UpdateChatChannelRequest) {
    const row = await this.requireChannel(channelId);
    const config = input?.wechat;
    if (typeof config?.allowedUserId !== 'string' || !config.allowedUserId.trim()) throw new BadRequestException('The WeChat allowed user id is required.');
    const allowedUserId = config.allowedUserId.trim();
    return this.updateWechat({
      wechatAllowedUserId: allowedUserId,
      ...(allowedUserId !== row.wechatAllowedUserId ? {
        wechatContextToken: '', wechatConversationId: '', wechatDeliveredSequence: 0, wechatDeliveredFragment: 0,
      } : {}),
    });
  }

  async wechatSecret() {
    const row = await this.requireChannel(WECHAT_CHANNEL_ID);
    return { ...row, botToken: row.wechatBotToken ? decryptSecret(row.wechatBotToken) : null };
  }

  async updateWechat(patch: Partial<typeof chatChannels.$inferInsert>) {
    await this.db.update(chatChannels).set({ ...patch, updatedAt: new Date() }).where(eq(chatChannels.id, WECHAT_CHANNEL_ID));
    return this.get(WECHAT_CHANNEL_ID);
  }

  saveDelivery(conversationId: string, sequence: number, fragment: number): void {
    this.db.update(chatChannels).set({ wechatDeliveredSequence: sequence, wechatDeliveredFragment: fragment })
      .where(and(eq(chatChannels.id, WECHAT_CHANNEL_ID), eq(chatChannels.wechatConversationId, conversationId))).run();
  }

  private async requireChannel(channelId: string) {
    if (channelId !== WECHAT_CHANNEL_ID) throw new NotFoundException('Chat channel not found.');
    const [row] = await this.db.select().from(chatChannels).where(eq(chatChannels.id, channelId)).limit(1);
    if (!row) throw new NotFoundException('Chat channel not found.');
    return row;
  }
}
