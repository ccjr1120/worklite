/* @vitest-environment node */
import { createDb, initializeDatabase } from '@worklite/db';
import { expect, it, vi } from 'vitest';
import { ConversationsService } from '../../chat/conversations.service';
import { ChatChannelConfigurationService } from '../chat-channel-configuration.service';
import { MessageChannelsService } from '../message-channels.service';
import type { FetchLike } from './ilink';
import { WechatService } from './wechat.service';

it('continues from the last acknowledged text fragment after a reconnect', async () => {
  const db = createDb(':memory:');
  await initializeDatabase(db);
  const conversations = new ConversationsService(db);
  const conversation = conversations.create('wechat');
  const configuration = new ChatChannelConfigurationService(db);
  await configuration.updateWechat({
    wechatEnabled: true, wechatAllowedUserId: 'test-user', wechatContextToken: 'test-context',
    wechatConversationId: conversation.id,
  });
  const load = configuration.wechatSecret.bind(configuration);
  vi.spyOn(configuration, 'wechatSecret').mockImplementation(async () => ({ ...await load(), botToken: 'test-token' }));
  const sent: Array<{ id: string; text: string }> = [];
  // The second fragment's first send fails. The retry must reuse its client id.
  const fakeFetch: FetchLike = async (input, init) => {
    if (String(input).endsWith('/getupdates')) {
      await new Promise<void>((resolve) => init?.signal?.addEventListener('abort', () => resolve(), { once: true }));
      return new Response('{}');
    }
    const body = JSON.parse(String(init?.body));
    sent.push({ id: body.msg.client_id, text: body.msg.item_list[0].text_item.text });
    return new Response(JSON.stringify(sent.length === 2 ? { ret: -1 } : { ret: 0 }));
  };
  function connectService() {
    const messages = new MessageChannelsService(conversations, {} as never, {} as never, {} as never);
    const service = new WechatService(configuration, conversations, {} as never, messages);
    Object.defineProperty(service, 'fetchImpl', { value: fakeFetch });
    return service;
  }
  const first = connectService();
  const revived = connectService();
  vi.useFakeTimers();
  try {
    await first.onModuleInit();
    const message = conversations.append(conversation.id, 'note', { text: '长'.repeat(1700) });
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toHaveLength(2);
    expect((await load()).wechatDeliveredFragment).toBe(1);
    first.onModuleDestroy();
    await revived.onModuleInit();
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual(sent[1]);
    expect(sent.slice(0, 2).every((part) => Buffer.byteLength(part.text) <= 3500)).toBe(true);
    expect(await load()).toMatchObject({ wechatDeliveredSequence: message.sequence, wechatDeliveredFragment: 0 });
  } finally {
    first.onModuleDestroy();
    revived.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    db.$client.close();
  }
});

it('sends lean WeChat text for results and turn failures', async () => {
  const { wechatText } = await import('./wechat.service');
  const base = { id: 'm', sequence: 1, createdAt: 0 } as never;
  const message = (kind: string, payload: object) => ({ ...(base as object), kind, payload }) as never;
  const result = { taskId: 't', agent: '代码助手', title: '修复登录', attachments: [] };
  expect(wechatText(message('result', { ...result, status: 'completed', text: '已修复。' }))).toEqual(['修复登录\n\n已修复。']);
  expect(wechatText(message('result', { ...result, status: 'failed', text: '任务失败：超时' }))).toEqual(['【失败】修复登录\n\n任务失败：超时']);
  expect(wechatText(message('note', { text: '本轮回复失败：AgentLoopError: The model step failed.' }))).toEqual(['本轮回复失败，请稍后重试。']);
  expect(wechatText(message('tool', {}))).toEqual([]);
});
