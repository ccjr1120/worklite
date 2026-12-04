/* @vitest-environment node */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bgTasks, createDb, initializeDatabase } from '@worklite/db';
import type { ModelAdapter, ModelStep } from '@worklite/agent-runtime';
import type { ConversationStreamEvent, ConversationToolCall, GatewayStats } from '@worklite/contracts';
import { expect, it, vi } from 'vitest';
import { BgTasksService } from '../bg-tasks/bg-tasks.service';
import { CoderService } from '../coder/coder.service';
import { ConversationsController } from '../connections/conversations.controller';
import { MessageChannelsController } from '../connections/message-channels.controller';
import { MessageChannelsService } from '../connections/message-channels.service';
import { EnginesService } from '../engines/engines.service';
import { GatewayService } from '../model-providers/gateway.service';
import { SubAgentsService } from '../sub-agents/sub-agents.service';
import { ChatService } from './chat.service';
import { ConversationsService } from './conversations.service';

const { step } = vi.hoisted(() => ({ step: vi.fn<ModelAdapter['step']>() }));
vi.mock('../model-providers/gateway-model', () => ({ gatewayModel: () => ({ step }) }));

function reply(text: string): ModelStep {
  return { message: { role: 'assistant', content: [{ type: 'text', text }] }, toolCalls: [] };
}

function toolCall(name: string, input: Record<string, unknown>): ModelStep {
  const id = crypto.randomUUID();
  return {
    message: { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: name, input }] },
    toolCalls: [{ id, name, input }],
  };
}

it('dispatches, delegates, answers and continues through the same conversation and engine session', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-flow-'));
  const db = createDb(':memory:');
  const previous = process.env.WORKLITE_AGENTS_DIR;
  const agents = join(directory, 'agents');
  process.env.WORKLITE_AGENTS_DIR = agents;
  try {
    await initializeDatabase(db);
    const file = join(directory, 'report.txt');
    await writeFile(file, 'fixture report');
    await mkdir(join(agents, 'coder/subagents/scout'), { recursive: true });
    await writeFile(join(agents, 'coder/subagents/scout/AGENT.md'), '---\ndescription: 只读调查夹具\nengine: native\ntools: [read]\n---\n读取夹具文件并回报内容。');
    const engines = new EnginesService({} as never, {} as never);
    const gateway = new GatewayService();
    const tasks = new BgTasksService(db, new CoderService(engines, new SubAgentsService(gateway, engines)));
    const conversations = new ConversationsService(db);
    const chat = new ChatService(conversations, tasks, gateway);
    chat.onModuleInit();
    const messages = new MessageChannelsService(conversations, tasks, gateway, chat);
    const taskList = new MessageChannelsController(messages);
    const api = new ConversationsController(conversations, chat, tasks, messages);
    const { id } = api.create({ channel: 'cli' });
    const resumeIds: Array<string | undefined> = [];
    vi.spyOn(engines, 'run').mockImplementation(async (request) => {
      resumeIds.push(request.resumeId);
      await request.onSession('coder-thread');
      if (request.resumeId) return 'Continued in the same thread.';
      const server = request.mcpServers[0];
      const client = new Client({ name: 'test-engine', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(server.endpoint), {
        requestInit: { headers: { Authorization: `Bearer ${server.authToken}` } },
      }));
      try {
        const { content } = await client.callTool({
          name: 'run_sub_agent',
          arguments: { agent: 'scout', goal: 'Read the fixture report', workingDirectory: directory },
        }) as { content: Array<{ text: string }> };
        expect(content[0].text).toBe('Sub-agent read the fixture.');
      } finally {
        await client.close();
      }
      const answer = await request.onQuestion?.('Include the report?', ['Yes', 'No']);
      return `${answer}\n产物：${file}`;
    });
    step.mockImplementation(async (request) => {
      const last = request.messages.at(-1)!;
      if (!request.tools.some((tool) => tool.name === 'run_bg_task')) {
        expect(request.tools.map((tool) => tool.name)).toEqual(['read']);
        if (last.role === 'tool') {
          expect(last.isError).toBe(false);
          expect(last.content).toContain('fixture report');
          return reply('Sub-agent read the fixture.');
        }
        return toolCall('read', { path: file });
      }
      if (last.role === 'tool') return reply('');
      const task = tasks.list(id)[0];
      return toolCall('run_bg_task', { agent: 'coder', requirement: 'Read the fixture', workingDirectory: directory, ...(task && { taskId: task.id }) });
    });

    try {
      api.send(id, { text: 'Dispatch a coder task' });
      await vi.waitFor(() => expect(api.detail(id).openQuestions).toHaveLength(1));
      const [running] = tasks.list(id);
      expect(taskList.backgroundTasks()).toMatchObject({
        type: 'bg-task-list', payload: { running: [{ id: running.id, status: 'running', elapsedMs: expect.any(Number) }], completed: [] },
      });
      const [questionId] = api.detail(id).openQuestions;
      api.answer(id, { questionId, text: 'Yes' });
      await vi.waitFor(() => {
        expect(api.detail(id).messages.find((message) => message.kind === 'result')?.payload).toMatchObject({
          text: 'Yes', status: 'completed', attachments: [file],
        });
        expect(api.detail(id).conversation.busy).toBe(false);
      });
      expect(api.detail(id).openQuestions).toEqual([]);
      expect(api.detail(id).messages.find((message) => message.kind === 'note')?.payload).toMatchObject({
        text: expect.stringContaining('后台任务已受理'), replyDurationMs: expect.any(Number),
      });
      expect(api.detail(id).messages.find((message) => message.kind === 'tool')?.payload).toMatchObject({
        name: 'run_bg_task', status: 'completed',
      });
      const [task] = tasks.list(id);
      expect(taskList.backgroundTasks()).toMatchObject({
        type: 'bg-task-list', payload: { running: [], completed: [{ id: task.id, status: 'completed' }] },
      });
      expect(await readFile(join(task.directory, 'activity.jsonl'), 'utf8')).toContain('fixture report');
      api.send(id, { text: 'Continue' });
      await vi.waitFor(() => expect(api.detail(id).messages.filter((message) => message.kind === 'result')).toHaveLength(2));
      expect(tasks.list(id)).toHaveLength(1);
      expect(resumeIds).toEqual([undefined, 'coder-thread']);
      const messages = api.detail(id).messages;
      expect(conversations.messages(id, messages.at(-2)!.sequence)).toEqual(messages.slice(-1));
    } finally {
      await tasks.onModuleDestroy();
      await chat.onModuleDestroy();
    }
  } finally {
    db.$client.close();
    if (previous === undefined) delete process.env.WORKLITE_AGENTS_DIR;
    else process.env.WORKLITE_AGENTS_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

it('lists tasks across channels with the latest seven terminal results', async () => {
  const db = createDb(':memory:');
  try {
    await initializeDatabase(db);
    const conversations = new ConversationsService(db);
    const web = conversations.create('web');
    const wechat = conversations.create('wechat');
    const fields = {
      agent: 'coder' as const, requirement: 'Internal requirement', workingDirectory: '/private', directory: '/private/task',
    };
    const recent = Array.from({ length: 8 }, (_, i) => ({
      ...fields, id: `finished-${i}`, conversationId: web.id, title: `Finished task ${i}`,
      status: i === 7 ? 'cancelled' as const : i === 6 ? 'failed' as const : 'completed' as const,
      updatedAt: new Date(1700000000000 + i),
    }));
    db.insert(bgTasks).values([
      ...recent,
      { ...fields, id: 'web-task', conversationId: web.id, title: 'Web task', status: 'running', progress: 'Reading project', createdAt: new Date(1700000000000) },
      { ...fields, id: 'wechat-task', conversationId: wechat.id, title: 'WeChat task', status: 'pending', createdAt: new Date(1700000000001) },
    ]).run();

    const stats = { summary: { totalTokens: 200 } } as GatewayStats;
    const gateway = { stats: vi.fn().mockResolvedValue(stats) } as unknown as GatewayService;
    const tasks = new BgTasksService(db, {} as CoderService);
    const service = new MessageChannelsService(conversations, tasks, gateway, new ChatService(conversations, tasks, gateway));
    const api = new MessageChannelsController(service);
    const { type, payload: overview } = api.backgroundTasks();
    expect(type).toBe('bg-task-list');
    expect(overview.running).toEqual([
      { id: 'web-task', title: 'Web task', status: 'running', progress: 'Reading project' },
      { id: 'wechat-task', title: 'WeChat task', status: 'pending', progress: '' },
    ]);
    expect(overview.completed.map(({ id }) => id)).toEqual(recent.slice(1).reverse().map(({ id }) => id));
    expect(overview.completed.slice(0, 2).map(({ status }) => status)).toEqual(['cancelled', 'failed']);
    await expect(api.chatUsage(web.id)).resolves.toEqual({ type: 'chat-usage', payload: stats });
    expect(gateway.stats).toHaveBeenCalledWith({ conversationId: web.id, surface: 'chat', from: web.createdAt.toISOString() });
  } finally {
    db.$client.close();
  }
});


it('runs queued turns in order, lets CLI edit the latest one, and replays tool outcomes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-queue-'));
  const previous = process.env.WORKLITE_AGENTS_DIR;
  process.env.WORKLITE_AGENTS_DIR = join(directory, 'agents');
  const db = createDb(':memory:');
  const conversations = new ConversationsService(db);
  const gateway = new GatewayService();
  const tasks = new BgTasksService(db, {} as CoderService);
  const chat = new ChatService(conversations, tasks, gateway);
  const messages = new MessageChannelsService(conversations, tasks, gateway, chat);
  const api = new ConversationsController(conversations, chat, tasks, messages);
  try {
    await initializeDatabase(db);
    const { id } = api.create({ channel: 'cli' });
    const events: ConversationStreamEvent[] = [];
    const activeCalls: Array<ConversationToolCall | undefined> = [];
    messages.subscribe((target, event) => {
      if (target !== id) return;
      events.push(event);
      if (event.type === 'tool') activeCalls.push(messages.activeTool(id)?.call);
    });
    const running: string[] = [];
    step.mockImplementation(async ({ messages, signal }) => {
      const last = messages.at(-1)!;
      if (last.role === 'user' && last.content === 'first') return toolCall('read', { path: 'relative' });
      if (last.role === 'tool' || (last.role === 'user' && last.content === 'stop')) {
        running.push(last.role === 'tool' ? 'first' : 'stop');
        signal.throwIfAborted();
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return reply(`replied to ${last.role === 'user' ? last.content : last.role}`);
    });

    api.send(id, { text: 'first' });
    api.send(id, { text: 'second' });
    api.send(id, { text: 'third' });
    api.send(id, { text: 'edit me' });
    const queue = api.detail(id).queuedMessages;
    expect(queue.map(({ text }) => text)).toEqual(['second', 'third', 'edit me']);
    expect(api.detail(id).messages.map(({ kind }) => kind)).toEqual(['input']);
    expect(events.at(-1)).toEqual({ type: 'queue', queuedMessages: queue });
    expect(api.interrupt(id, { queuedMessageId: queue[2].id })).toEqual({ withdrawn: queue[2] });
    expect(() => api.interrupt(id, { queuedMessageId: queue[2].id })).toThrow('队列已更新');
    await vi.waitFor(() => expect(running).toEqual(['first']));
    const start = events.find((event) => event.type === 'tool');
    expect(start?.call).toMatchObject({ name: 'read', summary: 'relative' });
    expect(activeCalls).toEqual([start?.call]);
    expect(api.detail(id).messages.find((message) => message.kind === 'tool')?.payload).toEqual({
      ...start?.call, status: 'failed', durationMs: expect.any(Number),
    });
    expect(chat.activeTool(id)).toBeUndefined();

    api.cancel(id);
    await vi.waitFor(() => expect(api.detail(id).conversation.busy).toBe(false));
    expect(api.detail(id).messages.flatMap((message) => message.kind === 'input' || message.kind === 'note' ? [message.payload.text] : [])).toEqual([
      'first', '本轮回复已取消。', 'second', 'replied to second', 'third', 'replied to third',
    ]);
    expect(api.detail(id).queuedMessages).toEqual([]);

    api.send(id, { text: 'stop' });
    api.send(id, { text: 'discard' });
    await vi.waitFor(() => expect(running).toEqual(['first', 'stop']));
    api.cancel(id, { clearQueue: true });
    await vi.waitFor(() => expect(api.detail(id).conversation.busy).toBe(false));
    expect(api.detail(id).queuedMessages).toEqual([]);
    expect(api.detail(id).messages.at(-1)?.payload).toEqual({ text: '本轮回复已取消。' });
    expect(api.detail(id).messages.some((message) => message.kind === 'input' && message.payload.text === 'discard')).toBe(false);

    api.send(id, { text: 'stop' });
    await vi.waitFor(() => expect(running).toEqual(['first', 'stop', 'stop']));
    expect(api.interrupt(id)).toEqual({ withdrawn: undefined });
    await vi.waitFor(() => expect(api.detail(id).conversation.busy).toBe(false));
    expect(api.detail(id).messages.at(-1)?.payload).toEqual({ text: '本轮回复已取消。' });
  } finally {
    await chat.onModuleDestroy();
    db.$client.close();
    if (previous === undefined) delete process.env.WORKLITE_AGENTS_DIR;
    else process.env.WORKLITE_AGENTS_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
