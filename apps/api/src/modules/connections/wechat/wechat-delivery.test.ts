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
    const messages = new MessageChannelsService(conversations, {} as never, {} as never);
    const service = new WechatService(configuration, conversations, {} as never, messages);
    Object.defineProperty(service, 'fetchImpl', { value: fakeFetch });
    return service;
  }
  const first = connectService();
  const revived = connectService();
  vi.useFakeTimers();
  try {
    await first.onModuleInit();
    const message = conversations.append(conversation.id, 'chat', 'note', { text: '长'.repeat(1700), runId: 'run_1' });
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

it('sends lean WeChat text for turn failures and names members other than Chat', async () => {
  const { wechatText } = await import('./wechat.service');
  const base = { id: 'm', sequence: 1, createdAt: 0, conversationId: 'c' } as never;
  const message = (author: string, kind: string, payload: object) => ({ ...(base as object), author, kind, payload }) as never;
  expect(wechatText(message('chat', 'note', { text: '本轮回复失败：AgentLoopError: The model step failed.', runId: 'r' }))).toEqual(['本轮回复失败，请稍后重试。']);
  expect(wechatText(message('coder', 'note', { text: '已修复。', runId: 'r' }))).toEqual(['【代码助手】已修复。']);
});

it('delivers only replies and artifacts, never mentions, handoffs or run steps', async () => {
  const { wechatText } = await import('./wechat.service');
  const base = { id: 'm', sequence: 1, createdAt: 0, conversationId: 'c' };
  const message = (author: string, kind: string, payload: object) => ({ ...base, author, kind, payload }) as never;
  expect(wechatText(message('user', 'input', { text: '@代码助手 修一下', mentions: ['coder'] }))).toEqual([]);
  expect(wechatText(message('chat', 'handoff', { text: '请修复', target: 'coder', runId: 'r' }))).toEqual([]);
  expect(wechatText(message('miniprogram', 'artifact', { path: '/tmp/a.zip', description: '成品', runId: 'r' }))).toEqual(['【小程序助手】成品']);
  expect(wechatText(message('coder', 'artifact', { path: '/tmp/a.zip', runId: 'r' }))).toEqual(['【代码助手】']);
  expect(wechatText(message('chat', 'artifact', { path: '/tmp/a.zip', runId: 'r' }))).toEqual([]);
});

it('sends every incoming WeChat message to Chat without parsing @', async () => {
  const db = createDb(':memory:');
  await initializeDatabase(db);
  const conversations = new ConversationsService(db);
  const conversation = conversations.create('wechat');
  const group = { send: vi.fn() };
  const service = new WechatService({} as never, conversations, group as never, {} as never);
  Object.assign(service as object, { allowedUserId: 'u', conversationId: conversation.id, contextToken: 'c' });
  await (service as unknown as { receive(raw: object): Promise<void> }).receive({
    message_type: 1, message_id: 'w1', from_user_id: 'u', context_token: 'c', item_list: [{ type: 1, text_item: { text: '@代码助手 修一下' } }],
  });
  expect(group.send).toHaveBeenCalledWith(conversation.id, '@代码助手 修一下', []);
  db.$client.close();
});
