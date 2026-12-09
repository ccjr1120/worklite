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
import { gatewayModel } from '../model-providers/gateway-model';
import { chatGuideEntry } from '../agent-packages/chat-guide';
import { GuideController } from '../agent-packages/guide.controller';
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
import { workliteReleaseRoot } from '../../infrastructure/release-root';

const { step } = vi.hoisted(() => ({ step: vi.fn<ModelAdapter['step']>() }));
vi.mock('../model-providers/gateway-model', () => ({ gatewayModel: vi.fn(() => ({ step })) }));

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

it('bounds Chat file reads and answers a WorkLite question from the bundled guide', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-chat-read-'));
  const agentsDirectory = join(directory, 'agents');
  const chatDirectory = join(agentsDirectory, 'chat-agent');
  const guide = chatGuideEntry(chatDirectory);
  vi.stubEnv('WORKLITE_AGENTS_DIR', agentsDirectory);
  const db = createDb(':memory:');
  const conversations = new ConversationsService(db);
  const tasks = new BgTasksService(db, {} as CoderService);
  const chat = new ChatService(conversations, tasks, new GatewayService(), {} as EnginesService);
  const question = '我想知道 Coder Agent 的运行流程';
  const currentQuestion = '它有哪些子agent，它的运行时是什么';
  const clarifyQuestion = '我指的是coder的子agent';
  const connectionQuestion = 'wlc 连不上远程，该怎么排查？';
  const modelQuestion = '当前配置了哪些模型？';
  const answer = 'Chat 派发后台任务，Coder 在项目目录执行，结果回传原会话。';
  const guideQuestions = new Map([
    [question, { topic: 'agents', includeCurrent: false, guide: 'run_sub_agent' }],
    [currentQuestion, { topic: 'agents', includeCurrent: true, guide: '根据任务目标和角色说明选择' }],
    [clarifyQuestion, { topic: 'agents', includeCurrent: true, guide: '根据任务目标和角色说明选择' }],
    [connectionQuestion, { topic: 'remote_access', includeCurrent: false, guide: 'wlc status' }],
    [modelQuestion, { topic: 'models', includeCurrent: true, guide: '提供商与模型选择' }],
  ]);
  try {
    await initializeDatabase(db);
    const tools = join(chatDirectory, 'tools');
    await mkdir(tools, { recursive: true });
    await Promise.all(['bash', 'write'].map((name) => writeFile(join(tools, `${name}.json`), JSON.stringify({
      name, description: name, inputSchema: {}, executor: { builtin: name },
    }))));
    await writeFile(join(tools, 'read.json'), JSON.stringify({ name: 'read', description: '读取文件', inputSchema: { type: 'object' }, executor: { builtin: 'read' } }));
    await mkdir(guide.directory, { recursive: true });
    await writeFile(guide.file, 'previous release');
    await writeFile(join(chatDirectory, 'model.json'), JSON.stringify({ model: ['provider/chat', 'provider/fallback'] }));
    const coderDirectory = join(agentsDirectory, '代码助手');
    const reviewerDirectory = join(coderDirectory, 'subagents', 'reviewer');
    const scoutDirectory = join(coderDirectory, 'subagents', 'scout');
    await Promise.all([reviewerDirectory, scoutDirectory].map((directory) => mkdir(directory, { recursive: true })));
    await writeFile(join(reviewerDirectory, 'AGENT.md'), '---\ndescription: 审查变更\nengine: codex\n---\n内部角色指令');
    await writeFile(join(scoutDirectory, 'AGENT.md'), '---\ndescription: 调查实现\n---\n内部角色指令');
    const lines = join(directory, 'lines.txt');
    const large = join(directory, 'large.txt');
    await writeFile(lines, Array.from({ length: 150 }, (_, index) => `line-${index + 1}`).join('\n'));
    await writeFile(large, '界🙂'.repeat(5000));

    const { id } = conversations.create('cli');
    const model = vi.fn<ModelAdapter['step']>(async ({ instructions, messages, tools }) => {
      expect(tools.map(({ name }) => name)).toEqual(['bash', 'find', 'forget_memory', 'grep', 'investigate', 'list_background_tasks', 'read', 'read_background_progress', 'remember_memory', 'write', 'read_worklite_guide', 'cancel_bg_task', 'run_bg_task']);
      const last = messages.at(-1)!;
      const userMessage = messages.filter(({ role }) => role === 'user').at(-1);
      const guideQuestion = typeof userMessage?.content === 'string' ? guideQuestions.get(userMessage.content) : undefined;
      if (last.role === 'user' && guideQuestion) {
        expect(instructions).toContain('指南覆盖不足的 WorkLite 产品问题，用 run_bg_task 派 Coder 调查');
        expect(instructions).not.toContain(guide.file);
        expect(instructions).not.toContain('## 可用工具');
        return toolCall('read_worklite_guide', { topic: guideQuestion.topic, includeCurrent: guideQuestion.includeCurrent });
      }
      if (last.role === 'user') {
        const calls = [
          toolCall('read', { path: lines, offset: 5, limit: 500 }),
          toolCall('read', { path: large }),
          toolCall('read', { path: lines }),
        ];
        return {
          message: { role: 'assistant', content: calls.flatMap(({ message }) => message.content) },
          toolCalls: calls.flatMap(({ toolCalls }) => toolCalls),
        };
      }
      if (last.role !== 'tool') throw new Error('Expected a tool result');
      if (guideQuestion) {
        expect(last.toolName).toBe('read_worklite_guide');
        expect(last.isError).toBe(false);
        const result = JSON.parse(last.content);
        expect(result.guide).toContain(guideQuestion.guide);
        if (guideQuestion.topic === 'agents' && guideQuestion.includeCurrent) {
          expect(result.current).toMatchObject([
            { id: 'coder', name: '代码助手', directory: coderDirectory, runtime: 'native', subAgents: [
              { name: 'reviewer', description: '审查变更', engine: 'codex', model: null },
              { name: 'scout', description: '调查实现', engine: 'native', model: null },
            ] },
            { id: 'miniprogram', name: '小程序助手', runtime: 'native', subAgents: [{ name: 'operator', engine: 'claude' }] },
          ]);
          return reply('Coder 使用内置循环，子 Agent 包括 reviewer 和 scout。');
        }
        if (userMessage?.content === modelQuestion) {
          expect(result.current).toMatchObject({
            chatModels: ['provider/chat', 'provider/fallback'],
            gatewayStatus: expect.any(String),
          });
          return reply('Chat 和 Coder 都优先使用 provider/chat。');
        }
        expect(result).not.toHaveProperty('current');
        return reply(userMessage?.content === connectionQuestion ? '先用 wlc status 确认连接。' : answer);
      }
      const [lineRead, largeRead, exhausted] = messages.filter((message) => message.role === 'tool').slice(-3);
      expect(lineRead.isError).toBe(false);
      expect(lineRead.content.split('\n')).toHaveLength(100);
      expect(lineRead.content.split('\n').at(0)).toBe('5\tline-5');
      expect(lineRead.content.split('\n').at(-1)).toBe('104\tline-104');
      expect(largeRead.isError).toBe(false);
      expect(Buffer.byteLength(largeRead.content)).toBeLessThanOrEqual(4096);
      expect(largeRead.content).toMatch(/^1\t(?:界🙂)*(?:界)?…（已截断）$/u);
      expect(exhausted).toMatchObject({ isError: true, content: expect.stringContaining('本轮已用完文件读取次数') });
      return reply('已查看文件。');
    });
    step.mockImplementation(model);

    chat.send(id, '查看文件');
    await vi.waitFor(() => expect(chat.isBusy(id)).toBe(false));
    expect(conversations.messages(id).flatMap((message) => message.kind === 'tool' ? [message.payload.status] : [])).toEqual([
      'completed', 'completed', 'failed',
    ]);
    expect(conversations.messages(id).at(-1)?.payload).toMatchObject({ text: '已查看文件。' });
    expect(model).toHaveBeenCalledTimes(2);

    const replies = [
      [question, answer],
      [currentQuestion, 'Coder 使用内置循环，子 Agent 包括 reviewer 和 scout。'],
      [clarifyQuestion, 'Coder 使用内置循环，子 Agent 包括 reviewer 和 scout。'],
      [connectionQuestion, '先用 wlc status 确认连接。'],
      [modelQuestion, 'Chat 和 Coder 都优先使用 provider/chat。'],
    ];
    for (const [input, expected] of replies) {
      chat.send(id, input);
      await vi.waitFor(() => expect(chat.isBusy(id)).toBe(false));
      const messages = conversations.messages(id).slice(-3);
      expect(messages.map(({ kind }) => kind)).toEqual(['input', 'tool', 'note']);
      expect(messages[1]?.payload).toMatchObject({ name: 'read_worklite_guide', status: 'completed' });
      expect(messages[2]?.payload).toMatchObject({ text: expected });
    }
    expect(await readFile(guide.file, 'utf8')).toContain('read_worklite_guide');
    expect(model).toHaveBeenCalledTimes(12);
    expect(tasks.list(id)).toEqual([]);
  } finally {
    await chat.onModuleDestroy();
    db.$client.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('dispatches a guide gap, validates Coder evidence, and answers from the saved material next time', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-guide-'));
  const agents = join(directory, 'agents');
  const question = '星图临界刻度怎样验证？';
  const unverified = '秋叶回转徽记何时启用？';
  const section = 'records';
  const title = '星图临界刻度';
  const answer = '检查请求的终态后读取核验刻度。';
  vi.stubEnv('WORKLITE_AGENTS_DIR', agents);
  const db = createDb(':memory:');
  const conversations = new ConversationsService(db);
  const run = vi.fn<CoderService['run']>(async (task, observer) => {
    expect(task.workingDirectory).toBe(workliteReleaseRoot());
    expect(task.readOnly).toBe(true);
    expect(task.requirement).toContain('实际读取的仓库相对路径和行号');
    const report = { summary: answer, artifacts: [] };
    await observer.onReport(report);
    return report;
  });
  const coder = new CoderService(new GatewayService(), {} as SubAgentsService);
  const prepareGuideNote = vi.spyOn(coder, 'prepareGuideNote');
  vi.spyOn(coder, 'run').mockImplementation(run);
  const tasks = new BgTasksService(db, coder);
  const chat = new ChatService(conversations, tasks, new GatewayService(), {} as EnginesService);
  chat.onModuleInit();

  try {
    await initializeDatabase(db);
    const { id } = conversations.create('cli');
    const results = () => conversations.messages(id).filter(({ kind }) => kind === 'result');
    step.mockImplementation(async ({ messages, tools }) => {
      if (tools[0]?.name === 'submit_guide_note') {
        const path = run.mock.calls.length === 1 ? 'README.md' : 'docs/imaginary-source.md';
        return toolCall('submit_guide_note', { title, markdown: answer, sources: [{ path, line: 1 }] });
      }
      const user = messages.filter(({ role, content }) => role === 'user' && (content === question || content === unverified)).at(-1);
      const last = messages.at(-1)!;
      if (last.role === 'user') return toolCall('read_worklite_guide', { query: user?.content, topic: section });
      if (last.role !== 'tool' || last.toolName !== 'read_worklite_guide') throw new Error('Expected guide lookup');
      const { matches } = JSON.parse(last.content);
      if (matches.some((match: { title: string }) => match.title === title)) {
        expect(matches[0]).toMatchObject({ title, markdown: answer, link: '/guide?section=records' });
        return reply(answer + ' [指南](/?section=records)');
      }
      return toolCall('run_bg_task', { guideTopic: section, agent: 'coder', mode: 'call_back', requirement: user?.content });
    });

    chat.send(id, question);
    await vi.waitFor(() => expect(results()).toHaveLength(1));
    expect(results()[0]?.payload).toMatchObject({ text: answer + '\n\n已补充到[使用指南](/guide?section=records)。' });
    expect(conversations.messages(id).some(({ kind, payload }) =>
      kind === 'note' && 'text' in payload && payload.text.includes('后台任务已受理'))).toBe(true);

    const guide = new GuideController();
    const pages = await guide.sections();
    expect(pages).toHaveLength(16);
    expect(new Set(pages.map(({ group }) => group)).size).toBe(6);
    expect(pages.find(({ id: key }) => key === section)?.markdown).toContain('## ' + title + '\n\n' + answer);

    chat.send(id, question);
    await vi.waitFor(() => expect(chat.isBusy(id)).toBe(false));
    expect(conversations.messages(id).at(-1)?.payload).toMatchObject({ text: answer + ' [指南](/guide?section=records)' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(prepareGuideNote).toHaveBeenCalledTimes(1);
    expect(vi.mocked(gatewayModel)).toHaveBeenCalledWith(expect.any(Function), { surface: 'coder', conversationId: id }, 'submit_guide_note');
    expect(tasks.list(id)).toHaveLength(1);

    chat.send(id, unverified);
    await vi.waitFor(() => expect(results()).toHaveLength(2));
    expect(results()[1]?.payload).toMatchObject({ text: answer + '\n\n本次结果缺少可写入指南的核验依据。' });
    expect(await guide.sections()).toEqual(pages);
  } finally {
    await chat.onModuleDestroy();
    await tasks.onModuleDestroy();
    db.$client.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('delegates through the configured Claude and Codex agents, returns the callback and starts a fresh delegation on continuation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-flow-'));
  const db = createDb(':memory:');
  const previous = process.env.WORKLITE_AGENTS_DIR;
  const agents = join(directory, 'agents');
  process.env.WORKLITE_AGENTS_DIR = agents;
  try {
    await initializeDatabase(db);
    const file = join(directory, 'report.txt');
    await writeFile(file, 'fixture report');
    const children = join(agents, '代码助手', 'subagents');
    await Promise.all(['im-cc', 'im-codex'].map((name) => mkdir(join(children, name), { recursive: true })));
    await writeFile(join(children, 'im-cc', 'AGENT.md'), '---\ndescription: 只读调查夹具\nengine: claude\ntools: [read]\n---\n调查夹具。');
    await writeFile(join(children, 'im-codex', 'AGENT.md'), '---\ndescription: 实现并验证\nengine: codex\ntools: [write]\n---\n实现并验证。');
    const engines = new EnginesService({} as never, {} as never);
    const gateway = new GatewayService();
    const coder = new CoderService(gateway, new SubAgentsService(gateway, engines));
    const tasks = new BgTasksService(db, coder);
    const chatDirectory = join(directory, 'agents', 'chat-agent');
    await mkdir(chatDirectory, { recursive: true });
    await writeFile(join(chatDirectory, 'model.json'), JSON.stringify({ model: ['provider/primary', 'provider/fallback'] }));
    const candidates = vi.spyOn(gateway, 'publicModelCandidates').mockResolvedValue([]);
    vi.mocked(gatewayModel).mockClear();
    const conversations = new ConversationsService(db);
    const chat = new ChatService(conversations, tasks, gateway, {} as EnginesService);
    chat.onModuleInit();
    const messages = new MessageChannelsService(conversations, tasks, gateway, chat);
    const taskList = new MessageChannelsController(messages);
    const api = new ConversationsController(conversations, chat, tasks, messages);
    const { id } = api.create({ channel: 'cli' });
    const calls: string[] = [];
    let finishTask!: () => void;
    const taskGate = new Promise<void>((resolve) => { finishTask = resolve; });
    vi.spyOn(engines, 'run').mockImplementation(async (request) => {
      expect(request.resumeId).toBeUndefined();
      expect(request.workingDirectory).toBe(directory);
      const investigating = request.instructions.includes('调查夹具。');
      expect(request.engine).toBe(investigating ? 'claude' : 'codex');
      calls.push(investigating ? 'im-cc' : 'im-codex');
      await request.onSession(`session-${calls.length}`);
      const server = request.mcpServers[0];
      const client = new Client({ name: 'test-child', version: '1.0.0' });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(server.endpoint), {
          requestInit: { headers: { Authorization: `Bearer ${server.authToken}` } },
        }));
        if (investigating) {
          expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(['read']);
          await request.onActivity?.({ phase: 'message', text: 'Opening fixture' });
          await request.onActivity?.({ phase: 'tool-started', itemId: 'cmd', tool: 'commandExecution', input: 'pwd' });
          await request.onActivity?.({ phase: 'tool-completed', itemId: 'cmd', tool: 'commandExecution', output: directory });
          const result = await client.callTool({ name: 'read', arguments: { path: file } });
          expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('fixture report') }]);
          await taskGate;
          return 'Found the fixture.';
        }
        expect(request.instructions).toContain('实现并验证。');
        const firstRun = request.input.includes('Found the fixture.');
        expect((await client.listTools()).tools.map(({ name }) => name)).toContain('write');
        const result = await client.callTool({
          name: 'write', arguments: { path: file, content: firstRun ? 'implementation report' : 'continued report' },
        });
        expect(result.isError).not.toBe(true);
        return firstRun ? 'Implementation verified.' : 'Continuation verified.';
      } finally {
        await client.close();
      }
    });
    step.mockImplementation(async (request) => {
      const last = request.messages.at(-1)!;
      if (!request.tools.some((tool) => tool.name === 'run_bg_task')) {
        expect(request.tools.map((tool) => tool.name)).toEqual(['run_sub_agent', 'remember_memory', 'forget_memory']);
        expect(request.tools[0].inputSchema).toMatchObject({ properties: { agent: { enum: ['im-cc', 'im-codex'] } } });
        const task = request.messages[0];
        const continued = String(task.content).includes('上次结果：Report ready.');
        if (last.role !== 'tool') {
          const delegation = toolCall('run_sub_agent', {
            agent: continued ? 'im-codex' : 'im-cc',
            goal: continued ? 'Continue the implementation' : 'Read the fixture report',
            workingDirectory: directory,
          });
          delegation.message.content.unshift({ type: 'text', text: 'Delegating the task' });
          return delegation;
        }
        expect(last.isError).toBe(false);
        if (last.content === 'Found the fixture.') {
          return toolCall('run_sub_agent', { agent: 'im-codex', goal: last.content, workingDirectory: directory });
        }
        expect(last.content).toBe(continued ? 'Continuation verified.' : 'Implementation verified.');
        return reply(continued ? 'Continued with a new delegation.' : `Report ready.
产物：${file}`);
      }
      if (last.role === 'tool') throw new Error('Chat continued after accepting a background task.');
      if (last.content === 'Send another message') return reply('I can still reply.');
      if (last.content === 'Continue silently') {
        expect(request.messages.some((message) => message.role === 'user' && String(message.content).includes('后台任务通知'))).toBe(false);
        return toolCall('run_bg_task', {
          agent: 'coder', mode: 'silent', requirement: 'Continue the same task', taskId: tasks.list(id)[0].id,
        });
      }
      const dispatch = toolCall('run_bg_task', { agent: 'coder', mode: 'call_back', requirement: 'Read the fixture', workingDirectory: directory });
      const poll = toolCall('read_background_progress', { taskId: 'unused' });
      const toolCalls = [...dispatch.toolCalls, ...poll.toolCalls];
      return {
        message: { role: 'assistant', content: toolCalls.map(({ id, name, input }) => ({ type: 'tool-call', toolCallId: id, toolName: name, input })) },
        toolCalls,
      };
    });

    const replies = () => api.detail(id).messages.filter((message) => message.kind === 'note');
    const results = () => api.detail(id).messages.filter((message) => message.kind === 'result');
    try {
      api.send(id, { text: 'Dispatch a coder task' });
      await vi.waitFor(() => {
        expect(replies()[0]?.payload.text).toContain('后台任务已受理');
        expect(api.detail(id).conversation.busy).toBe(false);
        expect(tasks.list(id)[0]?.status).toBe('running');
      });
      const [running] = tasks.list(id);
      expect(taskList.backgroundTasks()).toMatchObject({
        type: 'bg-task-list', payload: { running: [{ id: running.id, status: 'running', elapsedMs: expect.any(Number) }], completed: [] },
      });
      expect(results()).toEqual([]);
      expect(api.detail(id).messages.filter((message) => message.kind === 'tool').map(({ payload }) => [payload.name, payload.status])).toEqual([
        ['run_bg_task', 'completed'], ['read_background_progress', 'failed'],
      ]);
      api.send(id, { text: 'Send another message' });
      await vi.waitFor(() => expect(replies()[1]?.payload.text).toBe('I can still reply.'));
      expect(tasks.list(id)[0].status).toBe('running');
      finishTask();
      await vi.waitFor(() => expect(results().map(({ payload }) => payload)).toEqual([
        expect.objectContaining({ text: 'Report ready.', status: 'completed', attachments: [file] }),
      ]));
      const [task] = tasks.list(id);
      const activity = await readFile(join(task.directory, 'activity.jsonl'), 'utf8');
      const entries = activity.trim().split('\n').map((line) => JSON.parse(line));
      expect(entries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          tool: 'run_sub_agent',
          input: JSON.stringify({ agent: 'im-cc', goal: 'Read the fixture report', workingDirectory: directory }),
          output: 'Found the fixture.',
        }),
        expect.objectContaining({ tool: 'read', input: JSON.stringify({ path: file }), output: expect.stringContaining('fixture report') }),
      ]));
      const detail = await taskList.backgroundTaskDetail(task.id);
      const activityRows = detail.payload.activity;
      expect(activityRows.slice(0, 5)).toMatchObject([
        { kind: 'message', text: 'Delegating the task' },
        { kind: 'tool', tool: 'run_sub_agent', status: 'running', input: expect.stringContaining('im-cc') },
        { kind: 'message', text: 'Opening fixture' },
        { kind: 'tool', tool: 'commandExecution', status: 'running', input: 'pwd' },
        { kind: 'tool', tool: 'commandExecution', status: 'completed', output: directory },
      ]);
      expect(activityRows.at(-1)).toMatchObject({ kind: 'message', text: expect.stringContaining('Report ready.') });
      api.send(id, { text: 'Continue silently' });
      await vi.waitFor(() => {
        expect(tasks.list(id)).toMatchObject([{ id: task.id, mode: 'silent', status: 'completed', result: { summary: 'Continued with a new delegation.' } }]);
        expect(replies()).toHaveLength(3);
        expect(api.detail(id).conversation.busy).toBe(false);
      });
      // Silent continuation still delivers a result message (card data) to the channel, without model-context notices.
      expect(results()).toHaveLength(2);
      expect(results()[1].payload).toMatchObject({ status: 'completed', agent: '代码助手', text: 'Continued with a new delegation.' });
      expect(calls).toEqual(['im-cc', 'im-codex', 'im-codex']);
      expect(await readFile(file, 'utf8')).toBe('continued report');
      const coderModels = vi.mocked(gatewayModel).mock.calls.filter(([, correlation]) => correlation.surface === 'coder');
      expect(coderModels).toHaveLength(2);
      await coderModels[0][0]();
      expect(candidates).toHaveBeenCalledWith(['provider/primary', 'provider/fallback']);
      const messages = api.detail(id).messages;
      expect(conversations.messages(id, messages.at(-2)!.sequence)).toEqual(messages.slice(-1));
    } finally {
      finishTask();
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

it.each(['call_back', 'silent'] as const)('records a missing-input failure in %s mode', async (mode) => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-task-failure-'));
  vi.stubEnv('WORKLITE_AGENTS_DIR', join(directory, 'agents'));
  const db = createDb(':memory:');
  const engines = new EnginesService({} as never, {} as never);
  const gateway = new GatewayService();
  const tasks = new BgTasksService(db, new CoderService(gateway, new SubAgentsService(gateway, engines)));
  const conversations = new ConversationsService(db);
  const chat = new ChatService(conversations, tasks, gateway, {} as EnginesService);
  vi.spyOn(engines, 'run').mockImplementation(async (request) => {
    await request.onQuestion?.('Which format?');
    throw new Error('No task report.');
  });
  try {
    const childDirectory = join(directory, 'agents/代码助手/subagents/im-cc');
    await mkdir(childDirectory, { recursive: true });
    await writeFile(join(childDirectory, 'AGENT.md'), '---\nengine: claude\n---\n准备报告。');
    await initializeDatabase(db);
    chat.onModuleInit();
    const { id } = conversations.create('web');
    step.mockImplementation(async ({ messages, tools }) => {
      if (tools.some(({ name }) => name === 'run_bg_task')) {
        return toolCall('run_bg_task', { agent: 'coder', mode, requirement: 'Prepare report', workingDirectory: directory });
      }
      const last = messages.at(-1);
      if (last?.role === 'tool') {
        expect(last).toMatchObject({ isError: true, content: expect.stringContaining('Which format?') });
        return reply('Which format?');
      }
      return toolCall('run_sub_agent', { agent: 'im-cc', goal: 'Prepare report', workingDirectory: directory });
    });
    chat.send(id, 'Prepare report');

    await vi.waitFor(() => {
      expect(tasks.list(id)).toMatchObject([{ mode, status: 'failed', error: expect.stringContaining('Which format?') }]);
      expect(chat.isBusy(id)).toBe(false);
    });
    const messages = conversations.messages(id);
    const expected = ['input', 'note', 'result'];
    expect(messages.map(({ kind }) => kind)).toEqual(expected);
    expect(messages[1].payload).toMatchObject({ text: expect.stringContaining('后台任务已受理') });
    expect(messages[2].payload).toMatchObject({ status: 'failed', text: expect.stringContaining('Which format?'), agent: '代码助手' });
    // Results go to the message channel only, never into the Chat model history.
    expect(conversations.modelMessages(id).filter((message) => message.role === 'user' && String(message.content).includes('后台任务通知')))
      .toHaveLength(0);
  } finally {
    await tasks.onModuleDestroy();
    await chat.onModuleDestroy();
    db.$client.close();
    vi.unstubAllEnvs();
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
    const service = new MessageChannelsService(conversations, tasks, gateway, new ChatService(conversations, tasks, gateway, {} as EnginesService));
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


it('lets Chat find a task from another conversation and read its result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-task-search-'));
  vi.stubEnv('WORKLITE_AGENTS_DIR', join(directory, 'agents'));
  const db = createDb(':memory:');
  const conversations = new ConversationsService(db);
  const tasks = new BgTasksService(db, {} as CoderService);
  const chat = new ChatService(conversations, tasks, new GatewayService(), {} as EnginesService);
  try {
    await initializeDatabase(db);
    chat.onModuleInit();
    const { id } = conversations.create('cli');
    const origin = conversations.create('web');
    const time = new Date('2025-05-01T00:00:00Z');
    db.insert(bgTasks).values({
      id: 'bgt_previous', conversationId: origin.id, agent: 'coder', mode: 'call_back', title: '上一个任务',
      requirement: '修改登录', workingDirectory: directory, directory: join(directory, 'bgt_previous'),
      status: 'completed', result: { summary: '改好了', artifacts: [] }, createdAt: time, updatedAt: time,
    }).run();
    step.mockImplementation(async ({ messages }) => {
      const last = messages.at(-1)!;
      if (last.role === 'user') return toolCall('list_background_tasks', { workingDirectory: directory });
      if (last.role !== 'tool') throw new Error('Expected a tool result');
      if (last.toolName === 'read_background_progress') {
        expect(last.isError).toBe(false);
        expect(JSON.parse(last.content)).toMatchObject({ status: 'completed', result: { summary: '改好了' } });
        return reply('上一个任务是「上一个任务」，已完成。');
      }
      expect(last).toMatchObject({ toolName: 'list_background_tasks', isError: false });
      expect(JSON.parse(last.content)).toEqual([{
        taskId: 'bgt_previous', conversationId: origin.id, title: '上一个任务', status: 'completed', agent: 'coder',
        workingDirectory: directory, createdAt: time.toISOString(), updatedAt: time.toISOString(),
      }]);
      return toolCall('read_background_progress', { taskId: 'bgt_previous' });
    });

    chat.send(id, '上一个 Coder 做的任务是什么？');
    await vi.waitFor(() => expect(chat.isBusy(id)).toBe(false));
    expect(conversations.messages(id).flatMap(({ kind, payload }) => kind === 'tool' ? [[payload.name, payload.status]] : []))
      .toEqual([['list_background_tasks', 'completed'], ['read_background_progress', 'completed']]);
    expect(tasks.cancel('bgt_previous')).toMatchObject({ status: 'completed' });
    await expect(tasks.dispatch(id, { agent: 'coder', mode: 'silent', taskId: 'bgt_previous', requirement: '继续' }))
      .rejects.toThrow('当前会话中没有任务');
    expect(conversations.messages(id).at(-1)?.payload).toMatchObject({ text: '上一个任务是「上一个任务」，已完成。' });
  } finally {
    await chat.onModuleDestroy();
    db.$client.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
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
  const chat = new ChatService(conversations, tasks, gateway, {} as EnginesService);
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

it('lets Chat write a configuration file once per turn', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-chat-config-flow-'));
  const agents = join(directory, 'agents');
  const packageDirectory = join(agents, 'chat-agent');
  const first = join(packageDirectory, 'first.json');
  const second = join(packageDirectory, 'second.json');
  vi.stubEnv('WORKLITE_AGENTS_DIR', agents);
  const db = createDb(':memory:');
  const conversations = new ConversationsService(db);
  const tasks = new BgTasksService(db, {} as CoderService);
  const chat = new ChatService(conversations, tasks, new GatewayService(), {} as EnginesService);
  try {
    await initializeDatabase(db);
    await mkdir(packageDirectory, { recursive: true });
    await Promise.all([first, second].map((file) => writeFile(file, '{"enabled":false}')));
    const { id } = conversations.create('cli');
    step.mockImplementation(async ({ instructions, messages, tools }) => {
      expect(instructions).toContain('先用 find 按目录名找项目');
      expect(tools.map(({ name }) => name)).toEqual(expect.arrayContaining(['find', 'grep', 'write']));
      const last = messages.at(-1)!;
      if (last.role === 'tool') return reply('配置工具已执行');
      if (last.content === '第二轮修改') return toolCall('write', { path: second, content: '{"enabled":true}' });
      const calls = [
        toolCall('write', { path: first, content: '{"enabled":true}' }),
        toolCall('write', { path: second, content: '{"enabled":true}' }),
      ];
      return {
        message: { role: 'assistant', content: calls.flatMap(({ message }) => message.content) },
        toolCalls: calls.flatMap(({ toolCalls }) => toolCalls),
      };
    });

    chat.send(id, '查找并修改配置');
    await vi.waitFor(() => expect(chat.isBusy(id)).toBe(false));
    const toolResults = conversations.messages(id).flatMap((message) => message.kind === 'tool' ? [message.payload] : []);
    expect(toolResults).toMatchObject([
      { name: 'write', status: 'completed' },
      { name: 'write', status: 'failed' },
    ]);
    expect(await readFile(first, 'utf8')).toBe('{"enabled":true}');
    expect(await readFile(second, 'utf8')).toBe('{"enabled":false}');
    chat.send(id, '第二轮修改');
    await vi.waitFor(() => expect(chat.isBusy(id)).toBe(false));
    expect(await readFile(second, 'utf8')).toBe('{"enabled":true}');
    expect(tasks.list(id)).toEqual([]);
  } finally {
    await chat.onModuleDestroy();
    db.$client.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('dispatches a platform task to the mini-program Agent with its private skills', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-miniprogram-'));
  vi.stubEnv('WORKLITE_AGENTS_DIR', directory);
  const db = createDb(':memory:');
  const gateway = new GatewayService();
  const engines = new EnginesService({} as never, {} as never);
  const tasks = new BgTasksService(db, new CoderService(gateway, new SubAgentsService(gateway, engines)));
  const conversations = new ConversationsService(db);
  const chat = new ChatService(conversations, tasks, gateway, {} as EnginesService);
  const workingDirectory = join(directory, '小程序助手');
  const skills = ['wechat-miniprogram-status', 'wechat-miniprogram-release'].sort().map((name) => ({
    name, directory: join(workingDirectory, 'skills', name),
  }));
  try {
    await initializeDatabase(db);
    for (const skill of skills) {
      await mkdir(skill.directory, { recursive: true });
      await writeFile(join(skill.directory, 'SKILL.md'), `---\nname: ${skill.name}\n---\n测试技能`);
    }
    const chatDirectory = join(directory, 'chat-agent');
    await mkdir(chatDirectory, { recursive: true });
    await writeFile(join(chatDirectory, 'model.json'), JSON.stringify({ model: 'provider/chat' }));
    const run = vi.spyOn(engines, 'run').mockImplementation(async (request) => {
      expect(request).toMatchObject({
        engine: 'claude', workingDirectory, correlation: { surface: 'miniprogram' }, skills,
      });
      return '小程序查询准备就绪。';
    });
    chat.onModuleInit();
    const { id } = conversations.create('cli');
    step.mockImplementation(async ({ messages, tools }) => {
      if (tools.some(({ name }) => name === 'run_bg_task')) {
        return toolCall('run_bg_task', { agent: 'miniprogram', mode: 'call_back', requirement: '检查小程序查询准备情况' });
      }
      if (messages.at(-1)?.role === 'tool') return reply('小程序查询准备就绪。');
      return toolCall('run_sub_agent', { agent: 'operator', goal: '只检查技能', workingDirectory });
    });
    chat.send(id, '检查小程序查询准备情况');
    await vi.waitFor(() => {
      expect(tasks.list(id)).toMatchObject([{ agent: 'miniprogram', status: 'completed', workingDirectory }]);
      expect(conversations.messages(id).at(-1)).toMatchObject({
        kind: 'result', payload: { text: '小程序查询准备就绪。' },
      });
    });
    expect(run).toHaveBeenCalledOnce();
    const [task] = tasks.list(id);
    expect(tasks.search({ agent: 'coder' })).toEqual([]);
    await expect(tasks.dispatch(id, {
      agent: 'coder', mode: 'silent', taskId: task.id, requirement: '续办',
    })).rejects.toThrow('续办任务须使用原执行 Agent');
  } finally {
    await tasks.onModuleDestroy();
    await chat.onModuleDestroy();
    db.$client.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('records Chat memory and injects it into the next turn', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-chat-memory-'));
  const agents = join(directory, 'agents');
  vi.stubEnv('WORKLITE_AGENTS_DIR', agents);
  const db = createDb(':memory:');
  const conversations = new ConversationsService(db);
  const tasks = new BgTasksService(db, {} as CoderService);
  const chat = new ChatService(conversations, tasks, new GatewayService(), {} as EnginesService);
  try {
    await initializeDatabase(db);
    const { id } = conversations.create('cli');
    const instructionsSeen: string[] = [];
    step.mockImplementation(async ({ instructions, messages, tools }) => {
      instructionsSeen.push(instructions);
      expect(tools.map(({ name }) => name)).toEqual([
        'bash', 'find', 'forget_memory', 'grep', 'investigate', 'list_background_tasks', 'read', 'read_background_progress',
        'remember_memory', 'write', 'read_worklite_guide', 'cancel_bg_task', 'run_bg_task',
      ]);
      const last = messages.at(-1)!;
      if (last.role === 'user' && last.content === '记住我的语言偏好') {
        return toolCall('remember_memory', { key: 'preferred-language', value: '用户偏好中文' });
      }
      if (last.role === 'tool') {
        expect(last).toMatchObject({ toolName: 'remember_memory', isError: false });
        expect(last.content).toContain('已记住 [preferred-language]');
        return reply('已记住你的偏好。');
      }
      expect(last.role).toBe('user');
      return reply('好的。');
    });

    chat.send(id, '记住我的语言偏好');
    await vi.waitFor(() => expect(chat.isBusy(id)).toBe(false));
    expect(JSON.parse(await readFile(join(agents, 'chat-agent', 'memory', 'memory.json'), 'utf8'))).toMatchObject({
      version: 1,
      entries: [expect.objectContaining({ key: 'preferred-language', value: '用户偏好中文', confidence: 'confirmed' })],
    });

    chat.send(id, '继续');
    await vi.waitFor(() => expect(chat.isBusy(id)).toBe(false));
    const second = instructionsSeen.at(-1)!;
    expect(second).toContain('## 长期记忆');
    expect(second).toContain('[preferred-language] 用户偏好中文');
  } finally {
    await chat.onModuleDestroy();
    db.$client.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('returns bounded execution records in event order for the selected background task', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-task-activity-'));
  const db = createDb(':memory:');
  try {
    await initializeDatabase(db);
    const conversations = new ConversationsService(db);
    const { id } = conversations.create('cli');
    db.insert(bgTasks).values({
      id: 'task-with-activity', conversationId: id, agent: 'coder', mode: 'silent',
      title: 'Task', requirement: 'Investigate', workingDirectory: directory, directory, status: 'running',
    }).run();
    const tasks = new BgTasksService(db, {} as CoderService);
    const gateway = new GatewayService();
    const api = new MessageChannelsController(new MessageChannelsService(conversations, tasks, gateway, new ChatService(conversations, tasks, gateway, {} as EnginesService)));
    await expect(api.backgroundTaskDetail('missing-task')).rejects.toMatchObject({ status: 404 });
    await expect(api.backgroundTaskDetail('task-with-activity')).resolves.toEqual({
      type: 'bg-task-detail', payload: { id: 'task-with-activity', activity: [] },
    });

    const at = '2026-12-08T06:00:00.000Z';
    await writeFile(join(directory, 'activity.jsonl'), [
      JSON.stringify({ at, id: 'read', tool: 'Read', status: 'running', input: 'report.txt' }),
      JSON.stringify({ at, kind: 'message', text: 'Reviewing\n  changes' }),
      JSON.stringify({ at, id: 'read', tool: 'Read', isError: false, input: 'report.txt', output: 'x'.repeat(300) }),
      '{incomplete',
      JSON.stringify({ at, tool: 'Edit', isError: true, output: 'Permission denied' }),
      JSON.stringify({ at, id: 'bash', tool: 'Bash', status: 'running' }),
    ].join('\n'));
    const entries = [
      { at, kind: 'tool', tool: 'Read', status: 'running', input: 'report.txt' },
      { at, kind: 'message', text: 'Reviewing changes' },
      { at, kind: 'tool', tool: 'Read', status: 'completed', output: 'x'.repeat(239) + '…' },
      { at, kind: 'tool', tool: 'Edit', status: 'failed', output: 'Permission denied' },
    ];
    await expect(api.backgroundTaskDetail('task-with-activity')).resolves.toEqual({
      type: 'bg-task-detail',
      payload: { id: 'task-with-activity', activity: [...entries, { at, kind: 'tool', tool: 'Bash', status: 'running' }] },
    });
    db.update(bgTasks).set({ status: 'failed', error: 'Build stopped' }).run();
    await expect(api.backgroundTaskDetail('task-with-activity')).resolves.toEqual({
      type: 'bg-task-detail',
      payload: { id: 'task-with-activity', error: 'Build stopped', activity: [...entries, { at, kind: 'tool', tool: 'Bash', status: 'interrupted' }] },
    });
    db.update(bgTasks).set({ status: 'completed', error: null, result: { summary: 'Done', artifacts: [] } }).run();
    await expect(api.backgroundTaskDetail('task-with-activity')).resolves.toMatchObject({ payload: { result: 'Done' } });
  } finally {
    db.$client.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('cancels the only active background task from Chat without dispatching another task', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-task-cancel-'));
  vi.stubEnv('WORKLITE_AGENTS_DIR', join(directory, 'agents'));
  const db = createDb(':memory:');
  const gateway = new GatewayService();
  const coder = new CoderService(gateway, new SubAgentsService(gateway, new EnginesService({} as never, {} as never)));
  const tasks = new BgTasksService(db, coder);
  const conversations = new ConversationsService(db);
  const chat = new ChatService(conversations, tasks, gateway, {} as EnginesService);
  vi.spyOn(coder, 'run').mockImplementation(async (_task, _callbacks, signal) => {
    return new Promise<never>((_resolve, reject) => {
      signal.throwIfAborted();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  try {
    await initializeDatabase(db);
    const { id } = conversations.create('cli');
    const { taskId } = await tasks.dispatch(id, {
      agent: 'coder', mode: 'silent', requirement: 'Prepare report', workingDirectory: directory,
    });
    step.mockImplementation(async ({ messages, tools }) => {
      const last = messages.at(-1);
      if (last?.role === 'tool') {
        expect(last).toMatchObject({ toolName: 'cancel_bg_task', isError: false });
        expect(JSON.parse(last.content)).toMatchObject({ taskId });
        return reply('取消请求已发出。');
      }
      expect(last?.content).toBe('取消这个后台任务');
      expect(tools.some(({ name }) => name === 'cancel_bg_task')).toBe(true);
      return toolCall('cancel_bg_task', {});
    });

    chat.send(id, '取消这个后台任务');
    await vi.waitFor(() => {
      expect(tasks.list(id)).toMatchObject([{ id: taskId, status: 'cancelled' }]);
      expect(conversations.messages(id).at(-1)?.payload).toMatchObject({ text: '取消请求已发出。' });
    });
    expect(coder.run).toHaveBeenCalledTimes(1);
  } finally {
    await chat.onModuleDestroy();
    await tasks.onModuleDestroy();
    db.$client.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
