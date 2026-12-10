/* @vitest-environment node */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, initializeDatabase } from '@worklite/db';
import type { ModelAdapter, ModelStep } from '@worklite/agent-runtime';
import type { AgentRunStep, ConversationStreamEvent, GroupAgentId } from '@worklite/contracts';
import { expect, it, vi } from 'vitest';
import { gatewayModel } from '../model-providers/gateway-model';
import { chatGuideEntry } from '../agent-packages/chat-guide';
import { GuideController } from '../agent-packages/guide.controller';
import { CoderService, type CoderObserver, type CoderTask } from '../coder/coder.service';
import { ConversationsController } from '../connections/conversations.controller';
import { FastRouterService } from './fast-router.service';
import { ROUTER_ACTIONS, startRedeploy } from './fast-router-actions';
import { MessageChannelsService } from '../connections/message-channels.service';
import { wechatText } from '../connections/wechat/wechat.service';
import { EnginesService } from '../engines/engines.service';
import { GatewayService } from '../model-providers/gateway.service';
import { SubAgentsService } from '../sub-agents/sub-agents.service';
import { ChatService } from './chat.service';
import { CoderMemberService } from './coder-member.service';
import { ConversationsService } from './conversations.service';
import { GroupTurnService, INTERRUPTED_NOTE } from './group-turn.service';
import { DbRunRecorder } from './run-recorder.service';
import { workliteReleaseRoot } from '../../infrastructure/release-root';

const { step } = vi.hoisted(() => ({ step: vi.fn<ModelAdapter['step']>() }));
vi.mock('../model-providers/gateway-model', () => ({ gatewayModel: vi.fn(() => ({ step })) }));

const CHAT_TOOLS = ['bash', 'find', 'forget_memory', 'grep', 'investigate', 'read', 'remember_memory', 'write', 'read_worklite_guide', 'mention_agent'];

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

vi.mock('./fast-router-actions', async (importOriginal) => ({ ...await importOriginal<typeof import('./fast-router-actions')>(), startRedeploy: vi.fn(async () => undefined) }));

/** A full group: Chat and both coding members over one in-memory database. */
async function setupGroup(prefix: string) {
  step.mockReset();
  const directory = await mkdtemp(join(tmpdir(), prefix));
  vi.stubEnv('WORKLITE_AGENTS_DIR', join(directory, 'agents'));
  const db = createDb(':memory:');
  await initializeDatabase(db);
  const conversations = new ConversationsService(db);
  const runs = new DbRunRecorder(db, conversations);
  const group = new GroupTurnService(conversations, runs);
  const gateway = new GatewayService();
  const engines = new EnginesService({} as never, {} as never);
  const coder = new CoderService(gateway, new SubAgentsService(gateway, engines));
  const chat = new ChatService(conversations, group, coder, gateway, engines);
  const members = new CoderMemberService(conversations, group, coder);
  chat.onModuleInit();
  members.onModuleInit();
  const messages = new MessageChannelsService(conversations, group, runs);
  const systemOne = vi.fn(async () => judgments());
  const router = new FastRouterService(conversations, group, { systemOne } as unknown as GatewayService);
  const api = new ConversationsController(conversations, group, router, messages);
  const idle = async (id: string) => { await router.idle(); await vi.waitFor(() => expect(group.isBusy(id)).toBe(false)); };
  return {
    directory, db, conversations, runs, group, coder, engines, chat, api, idle, systemOne,
    async close() {
      await group.onModuleDestroy();
      await chat.onModuleDestroy();
      db.$client.close();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

type CoderRun = (task: CoderTask, observer: CoderObserver, signal: AbortSignal) => Promise<string>;

/** Stands in for the coder service: each call replies in the group with what `run` returns. */
function stubCoder(coder: CoderService, run: CoderRun) {
  return vi.spyOn(coder, 'run').mockImplementation(async (task, observer, signal) => {
    const summary = await run(task, observer, signal);
    await observer.onReport({ summary, artifacts: [] });
    return { summary, artifacts: [] };
  });
}

/** A step without its identifiers, so a run's steps compare as a list. */
const shape = (step: AgentRunStep) => ({
  kind: step.kind, name: step.name, status: step.status, ...(step.input ? { input: step.input } : {}), ...(step.output ? { output: step.output } : {}),
  ...(step.parentStepId ? { parent: step.parentStepId } : {}),
});

/** Jev's answers for Fast Router's questions: every judgment is a firm "no" unless `answers` say otherwise. */
function judgments(answers: Record<string, number> = {}): Record<string, { type: 'noul'; noul: number }> {
  const judged = { coder_task: 0.01, miniprogram_task: 0.01, continues_last_speaker: 0.01, ack_only: 0.01, redeploy_action: 0.01, names_coder: 0.01, names_miniprogram: 0.01, ...answers };
  return Object.fromEntries(Object.entries(judged).map(([name, noul]) => [name, { type: 'noul' as const, noul }]));
}

const authors = (api: ConversationsController, id: string, author: GroupAgentId | 'user') =>
  api.detail(id).messages.filter((message) => message.author === author);
const notes = (api: ConversationsController, id: string, author: GroupAgentId) =>
  authors(api, id, author).flatMap((message) => message.kind === 'note' ? [message.payload.text] : []);

it('bounds Chat file reads and answers a WorkLite question from the bundled guide', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-chat-read-'));
  const agentsDirectory = join(directory, 'agents');
  const chatDirectory = join(agentsDirectory, 'chat-agent');
  const guide = chatGuideEntry(chatDirectory);
  vi.stubEnv('WORKLITE_AGENTS_DIR', agentsDirectory);
  const db = createDb(':memory:');
  const conversations = new ConversationsService(db);
  const group = new GroupTurnService(conversations, new DbRunRecorder(db, conversations));
  const chat = new ChatService(conversations, group, {} as CoderService, new GatewayService(), {} as EnginesService);
  chat.onModuleInit();
  const question = '我想知道 Coder Agent 的运行流程';
  const currentQuestion = '它有哪些子agent，它的运行时是什么';
  const clarifyQuestion = '我指的是coder的子agent';
  const connectionQuestion = '远程 HTTPS 访问报证书错误，该怎么排查？';
  const modelQuestion = '当前配置了哪些模型？';
  const answer = 'Chat 在群里 @ Coder，Coder 在项目目录执行并直接回复。';
  const guideQuestions = new Map([
    [question, { topic: 'agents', includeCurrent: false, guide: 'run_sub_agent' }],
    [currentQuestion, { topic: 'agents', includeCurrent: true, guide: '根据任务目标和角色说明选择' }],
    [clarifyQuestion, { topic: 'agents', includeCurrent: true, guide: '根据任务目标和角色说明选择' }],
    [connectionQuestion, { topic: 'remote_access', includeCurrent: false, guide: '证书错误' }],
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

    const { id } = conversations.create('web');
    const model = vi.fn<ModelAdapter['step']>(async ({ instructions, messages, tools }) => {
      expect(tools.map(({ name }) => name)).toEqual(CHAT_TOOLS);
      const last = messages.at(-1)!;
      const userMessage = messages.filter(({ role }) => role === 'user').at(-1);
      const guideQuestion = typeof userMessage?.content === 'string' ? guideQuestions.get(userMessage.content) : undefined;
      if (last.role === 'user' && guideQuestion) {
        expect(instructions).toContain('指南覆盖不足的 WorkLite 产品问题，用 investigate 调查');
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
        return reply(userMessage?.content === connectionQuestion ? '先核对证书覆盖的域名或 IP。' : answer);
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

    group.send(id, '查看文件', []);
    await vi.waitFor(() => expect(group.isBusy(id)).toBe(false));
    expect(conversations.messages(id).at(-1)?.payload).toMatchObject({ text: '已查看文件。' });
    expect(model).toHaveBeenCalledTimes(2);

    const replies = [
      [question, answer],
      [currentQuestion, 'Coder 使用内置循环，子 Agent 包括 reviewer 和 scout。'],
      [clarifyQuestion, 'Coder 使用内置循环，子 Agent 包括 reviewer 和 scout。'],
      [connectionQuestion, '先核对证书覆盖的域名或 IP。'],
      [modelQuestion, 'Chat 和 Coder 都优先使用 provider/chat。'],
    ];
    for (const [input, expected] of replies) {
      group.send(id, input, []);
      await vi.waitFor(() => expect(group.isBusy(id)).toBe(false));
      const messages = conversations.messages(id).slice(-2);
      expect(messages.map(({ kind }) => kind)).toEqual(['input', 'note']);
      expect(messages[1]?.payload).toMatchObject({ text: expected });
    }
    expect(await readFile(guide.file, 'utf8')).toContain('read_worklite_guide');
    expect(model).toHaveBeenCalledTimes(12);
  } finally {
    await group.onModuleDestroy();
    await chat.onModuleDestroy();
    db.$client.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('dispatches a message without mentions through Fast Router, which @s Chat', async () => {
  const t = await setupGroup('worklite-group-plain-');
  try {
    const run = stubCoder(t.coder, async () => 'unexpected');
    const { id } = t.api.create({ channel: 'web' });
    step.mockImplementation(async () => reply('hello from chat'));
    t.api.send(id, { text: 'hi', mentions: [] });
    await t.idle(id);
    expect(run).not.toHaveBeenCalled();
    expect(t.api.detail(id).messages.map(({ author, kind }) => [author, kind])).toEqual([['user', 'input'], ['router', 'handoff'], ['chat', 'note']]);
    expect(t.api.detail(id).messages[0].payload).toEqual({ text: 'hi', mentions: [] });
    expect(t.api.detail(id).messages[1].payload).toEqual({ text: '', target: 'chat', confidence: 0.99 });
    expect(t.api.detail(id).messages[2].payload).toMatchObject({ text: 'hello from chat', runId: expect.any(String) });
    expect(t.conversations.modelMessages(id, 'chat')).toEqual([
      { role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'text', text: 'hello from chat' }] },
    ]);
    expect(t.conversations.modelMessages(id, 'coder')).toEqual([]);
  } finally {
    await t.close();
  }
});

it('rejects unknown or malformed mentions and empty text', async () => {
  const t = await setupGroup('worklite-group-validate-');
  try {
    const { id } = t.api.create({ channel: 'web' });
    expect(() => t.api.send(id, { text: 'hi', mentions: ['nobody' as GroupAgentId] })).toThrow('mentions');
    expect(() => t.api.send(id, { text: 'hi', mentions: 'coder' as unknown as GroupAgentId[] })).toThrow('mentions');
    expect(() => t.api.send(id, { text: '  ', mentions: [] })).toThrow('消息不能为空');
    expect(() => t.api.cancel(id, { agent: 'nobody' as GroupAgentId })).toThrow('agent');
    expect(t.api.detail(id).messages).toEqual([]);
  } finally {
    await t.close();
  }
});

it('routes a single @ to that member only and keeps its context to what it received and replied', async () => {
  const t = await setupGroup('worklite-group-single-');
  try {
    const run = stubCoder(t.coder, async (task) => `done: ${task.input}`);
    const { id } = t.api.create({ channel: 'web' });
    step.mockImplementation(async () => { throw new Error('Chat must not run.'); });
    t.api.send(id, { text: 'fix it', mentions: ['coder', 'coder'] });
    await t.idle(id);
    expect(step).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][0]).toMatchObject({ agent: 'coder', conversationId: id, input: 'fix it', workingDirectory: '', history: [] });
    expect(t.api.detail(id).messages.map(({ author, kind }) => [author, kind])).toEqual([['user', 'input'], ['coder', 'note']]);
    expect(t.api.detail(id).messages[0].payload).toEqual({ text: 'fix it', mentions: ['coder'] });
    expect(notes(t.api, id, 'coder')).toEqual(['done: fix it']);
    expect(t.conversations.modelMessages(id, 'coder')).toEqual([
      { role: 'user', content: 'fix it' }, { role: 'assistant', content: [{ type: 'text', text: 'done: fix it' }] },
    ]);
    expect(t.conversations.modelMessages(id, 'chat')).toEqual([]);
  } finally {
    await t.close();
  }
});

it('delivers one message to several members once, and they run in parallel', async () => {
  const t = await setupGroup('worklite-group-parallel-');
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    stubCoder(t.coder, async (task) => { await gate; return `coder saw: ${task.input}`; });
    const { id } = t.api.create({ channel: 'web' });
    step.mockImplementation(async ({ messages }) => reply(`chat saw: ${messages.at(-1)!.content as string}`));
    t.api.send(id, { text: 'both of you', mentions: ['chat', 'coder'] });
    await vi.waitFor(() => expect(notes(t.api, id, 'chat')).toEqual(['chat saw: both of you']));
    expect(t.api.detail(id).conversation.busyAgents).toEqual(['coder']);
    release();
    await t.idle(id);
    expect(notes(t.api, id, 'coder')).toEqual(['coder saw: both of you']);
    expect(authors(t.api, id, 'user')).toHaveLength(1);
    expect(t.api.detail(id).messages[0].payload).toEqual({ text: 'both of you', mentions: ['chat', 'coder'] });
  } finally {
    await t.close();
  }
});

it('lets Fast Router @ the member Jev picks, without putting its own messages in any member context', async () => {
  const t = await setupGroup('worklite-group-router-');
  try {
    const run = stubCoder(t.coder, async (task) => {
      expect(task.input).toBe('fix the login bug');
      return 'Fixed.';
    });
    const { id } = t.api.create({ channel: 'web' });
    t.systemOne.mockResolvedValue(judgments({ coder_task: 0.98 }));
    t.api.send(id, { text: 'fix the login bug', mentions: [] });
    await t.idle(id);
    expect(run).toHaveBeenCalledOnce();
    expect(t.api.detail(id).messages.map(({ author, kind }) => [author, kind])).toEqual([['user', 'input'], ['router', 'handoff'], ['coder', 'note']]);
    expect(t.api.detail(id).messages[1].payload).toEqual({ text: '', target: 'coder', confidence: 0.98 });
    expect(t.conversations.modelMessages(id, 'chat')).toEqual([]);

    // The next message reads the recent group, and the router's own messages are not part of it.
    t.systemOne.mockClear();
    t.api.send(id, { text: 'thanks', mentions: [] });
    await t.idle(id);
    const [, request] = t.systemOne.mock.calls[0] as unknown as [string, { state: { recent_messages: Array<{ from: string; text: string }> } }];
    expect(request.state.recent_messages).toEqual([{ from: 'user', text: 'fix the login bug' }, { from: 'coder', text: 'Fixed.' }]);
  } finally {
    await t.close();
  }
});

it('asks the user to pick when a handoff is below 80% sure, and lets Chat take the turn', async () => {
  const t = await setupGroup('worklite-group-router-unsure-');
  try {
    const run = stubCoder(t.coder, async () => 'unexpected');
    step.mockImplementation(async () => reply('which one do you mean?'));
    const { id } = t.api.create({ channel: 'web' });
    t.systemOne.mockResolvedValue(judgments({ coder_task: 0.75 }));
    t.api.send(id, { text: 'look at the login thing', mentions: [] });
    await t.idle(id);
    expect(run).not.toHaveBeenCalled();
    const messages = t.api.detail(id).messages;
    expect(messages.slice(0, 3).map(({ author, kind }) => [author, kind])).toEqual([['user', 'input'], ['router', 'note'], ['router', 'handoff']]);
    expect(messages[1].payload).toEqual({ text: expect.stringContaining('代码助手') });
    expect(messages[2].payload).toEqual(expect.objectContaining({ target: 'chat' }));

    // Exactly 80% still hands off to the member.
    t.systemOne.mockResolvedValue(judgments({ coder_task: 0.8 }));
    t.api.send(id, { text: 'fix the login bug', mentions: [] });
    await t.idle(id);
    expect(t.api.detail(id).messages.some((message) => message.kind === 'handoff' && message.payload.target === 'coder')).toBe(true);
  } finally {
    await t.close();
  }
});

it('answers in the group as Fast Router when Jev fails, and runs no member', async () => {
  const t = await setupGroup('worklite-group-router-failure-');
  try {
    const run = stubCoder(t.coder, async () => 'unexpected');
    const { id } = t.api.create({ channel: 'web' });
    t.systemOne.mockRejectedValue(new Error('upstream down'));
    t.api.send(id, { text: 'hello', mentions: [] });
    await t.idle(id);
    expect(run).not.toHaveBeenCalled();
    expect(t.api.detail(id).messages.map(({ author, kind }) => [author, kind])).toEqual([['user', 'input'], ['router', 'note']]);
    expect(t.api.detail(id).messages[1].payload).toEqual({ text: '路由失败：upstream down' });
    expect(t.api.detail(id).conversation.busyAgents).toEqual([]);

    // A malformed answer is a failure too, never a "no".
    t.systemOne.mockResolvedValue({});
    t.api.send(id, { text: 'again', mentions: [] });
    await t.idle(id);
    expect(t.api.detail(id).messages.at(-1)?.payload).toMatchObject({ text: expect.stringContaining('缺少 coder_task') });
  } finally {
    await t.close();
  }
});

it('redeploys itself on a clear request, and refuses while a member is running', async () => {
  const t = await setupGroup('worklite-group-router-redeploy-');
  vi.stubEnv('WORKLITE_PROJECT_ROOT', '/project');
  vi.mocked(startRedeploy).mockClear();
  try {
    const run = stubCoder(t.coder, async () => 'unexpected');
    const { id } = t.api.create({ channel: 'web' });
    t.systemOne.mockResolvedValue(judgments({ redeploy_action: 0.95, coder_task: 0.6 }));
    t.api.send(id, { text: '重新部署', mentions: [] });
    await t.idle(id);
    expect(startRedeploy).toHaveBeenCalledExactlyOnceWith('/project');
    expect(run).not.toHaveBeenCalled();
    expect(t.api.detail(id).messages.map(({ author, kind }) => [author, kind])).toEqual([['user', 'input'], ['router', 'note']]);
    expect(t.api.detail(id).messages[1].payload).toEqual({ text: ROUTER_ACTIONS.redeploy.started });

    vi.mocked(startRedeploy).mockClear();
    const busy = vi.spyOn(t.group, 'anyBusy').mockReturnValue(true);
    t.api.send(id, { text: '重新部署', mentions: [] });
    await t.idle(id);
    busy.mockRestore();
    expect(startRedeploy).not.toHaveBeenCalled();
    expect(t.api.detail(id).messages.at(-1)?.payload).toEqual({ text: ROUTER_ACTIONS.redeploy.refused });

    // A start failure is answered as a routing failure.
    vi.mocked(startRedeploy).mockRejectedValueOnce(new Error('spawn pnpm ENOENT'));
    t.api.send(id, { text: '重新部署', mentions: [] });
    await t.idle(id);
    expect(t.api.detail(id).messages.at(-1)?.payload).toEqual({ text: '路由失败：spawn pnpm ENOENT' });
  } finally {
    await t.close();
  }
});

it('sends an @ straight to the member without asking Fast Router', async () => {
  const t = await setupGroup('worklite-group-router-bypass-');
  try {
    stubCoder(t.coder, async () => 'done');
    const { id } = t.api.create({ channel: 'web' });
    t.api.send(id, { text: '@代码助手 go', mentions: ['coder'] });
    await t.idle(id);
    expect(t.systemOne).not.toHaveBeenCalled();
    expect(t.api.detail(id).messages.some(({ author }) => author === 'router')).toBe(false);
  } finally {
    await t.close();
  }
});

it('lets Chat hand a task to a member with mention_agent, and Chat sees the reply next turn', async () => {
  const t = await setupGroup('worklite-group-handoff-');
  try {
    const project = join(t.directory, 'project');
    await mkdir(project);
    const run = stubCoder(t.coder, async (task) => {
      // The member also sees what the user said to Chat.
      expect(task.input).toBe('please fix login\n\n[Chat 对代码助手] fix the login bug');
      expect(task.workingDirectory).toBe(project);
      return 'Login bug fixed.';
    });
    const { id } = t.api.create({ channel: 'web' });
    const chatInputs: string[] = [];
    step.mockImplementation(async ({ messages, tools }) => {
      expect(tools.map(({ name }) => name)).toEqual(CHAT_TOOLS);
      const last = messages.at(-1)!;
      chatInputs.push(String(last.content));
      if (last.role === 'user' && last.content === 'please fix login') {
        return toolCall('mention_agent', { agent: 'coder', text: 'fix the login bug', workingDirectory: project });
      }
      return reply('ok');
    });
    t.api.send(id, { text: 'please fix login', mentions: [] });
    await t.idle(id);
    expect(run).toHaveBeenCalledOnce();
    expect(chatInputs).toEqual(['please fix login']);
    const messages = t.api.detail(id).messages;
    const handoff = messages.find((message) => message.kind === 'handoff' && message.author === 'chat')!;
    expect(handoff).toMatchObject({ author: 'chat', payload: { text: 'fix the login bug', target: 'coder', runId: expect.any(String) } });
    expect(notes(t.api, id, 'chat')).toEqual(['已转交给代码助手。']);
    expect(notes(t.api, id, 'coder')).toEqual(['Login bug fixed.']);
    expect(t.conversations.cursor(id, 'coder').workingDirectory).toBe(project);

    // WeChat gets Chat's reply and the member's reply with its name, never the handoff instruction.
    expect(messages.flatMap(wechatText).sort()).toEqual(['【代码助手】Login bug fixed.', '已转交给代码助手。'].sort());

    t.api.send(id, { text: 'thanks', mentions: [] });
    await t.idle(id);
    expect(chatInputs.at(-1)).toBe('[代码助手] Login bug fixed.\n\nthanks');
    expect(JSON.stringify(t.conversations.modelMessages(id, 'coder'))).not.toContain('thanks');
  } finally {
    await t.close();
  }
});

it('does not let Chat mention itself or an unknown member', async () => {
  const t = await setupGroup('worklite-group-mention-guard-');
  try {
    const { id } = t.api.create({ channel: 'web' });
    const results: string[] = [];
    step.mockImplementation(async ({ messages }) => {
      const last = messages.at(-1)!;
      if (last.role === 'tool') { results.push(last.content); return reply('refused'); }
      return toolCall('mention_agent', { agent: 'chat', text: 'loop' });
    });
    t.api.send(id, { text: 'go', mentions: [] });
    await t.idle(id);
    expect(results).toEqual([expect.stringContaining('$.agent 不符合 enum')]);
    expect(t.api.detail(id).messages.some(({ kind, author }) => kind === 'handoff' && author === 'chat')).toBe(false);
  } finally {
    await t.close();
  }
});

it('queues one member serially while other members keep running', async () => {
  const t = await setupGroup('worklite-group-serial-');
  try {
    let active = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const run = stubCoder(t.coder, (task) => new Promise<string>((resolve) => {
      active++;
      peak = Math.max(peak, active);
      gates.push(() => { active--; resolve(`done ${task.input.split('\n\n').at(-1)}`); });
    }));
    const { id } = t.api.create({ channel: 'web' });
    step.mockImplementation(async () => reply('chat reply'));
    t.api.send(id, { text: 'job a', mentions: ['coder'] });
    t.api.send(id, { text: 'job b', mentions: ['coder'] });
    expect(t.api.detail(id).queuedMessages).toEqual([{ id: expect.any(String), agent: 'coder', text: 'job b' }]);

    t.api.send(id, { text: 'chat meanwhile', mentions: [] });
    await vi.waitFor(() => expect(notes(t.api, id, 'chat')).toEqual(['chat reply']));
    expect(t.api.detail(id).conversation.busyAgents).toEqual(['coder']);
    expect(run).toHaveBeenCalledOnce();

    gates[0]();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(run.mock.calls[1][0].input).toBe('chat meanwhile\n\n[Chat] chat reply\n\njob b');
    expect(run.mock.calls[1][0].history).toEqual([
      { role: 'user', content: 'job a' }, { role: 'assistant', content: [{ type: 'text', text: 'done job a' }] },
    ].map((message) => expect.objectContaining(message)));
    gates[1]();
    await t.idle(id);
    expect(peak).toBe(1);
    expect(notes(t.api, id, 'coder')).toEqual(['done job a', 'done job b']);
    expect(t.api.detail(id).queuedMessages).toEqual([]);
  } finally {
    await t.close();
  }
});

it('cancels one member without touching the others', async () => {
  const t = await setupGroup('worklite-group-cancel-');
  try {
    let releaseChat!: () => void;
    const chatGate = new Promise<void>((resolve) => { releaseChat = resolve; });
    stubCoder(t.coder, (_task, _observer, signal) => new Promise<string>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const { id } = t.api.create({ channel: 'web' });
    step.mockImplementation(async () => { await chatGate; return reply('chat finished'); });
    const events: ConversationStreamEvent[] = [];
    t.conversations.subscribe((target, event) => { if (target === id) events.push(event); });
    t.api.send(id, { text: 'slow chat', mentions: ['chat', 'coder'] });
    t.api.send(id, { text: 'queued for coder', mentions: ['coder'] });
    await vi.waitFor(() => expect(t.api.detail(id).conversation.busyAgents).toEqual(['chat', 'coder']));

    t.api.cancel(id, { agent: 'coder', clearQueue: true });
    await vi.waitFor(() => expect(t.api.detail(id).conversation.busyAgents).toEqual(['chat']));
    expect(notes(t.api, id, 'coder')).toEqual(['本轮回复已取消。']);
    expect(t.api.detail(id).queuedMessages).toEqual([]);
    expect(events).toContainEqual({ type: 'busy', agent: 'coder', busy: false });
    expect(events).not.toContainEqual({ type: 'busy', agent: 'chat', busy: false });

    releaseChat();
    await t.idle(id);
    expect(notes(t.api, id, 'chat')).toEqual(['chat finished']);
    expect(t.api.listRuns(id).map(({ agent, status }) => `${agent}:${status}`).sort()).toEqual(['chat:completed', 'coder:cancelled']);
  } finally {
    await t.close();
  }
});

it('marks unfinished runs interrupted on restart and posts a note in the member\'s name', async () => {
  const t = await setupGroup('worklite-group-restart-');
  try {
    const { id } = t.conversations.create('web');
    const input = t.conversations.append(id, 'user', 'input', { text: 'long job', mentions: ['coder'] });
    t.runs.startRun({ id: 'run_stale', conversationId: id, agent: 'coder', triggerMessageId: input.id });
    const open = t.runs.startStep('run_stale', { kind: 'tool', name: 'bash' });
    t.runs.startRun({ id: 'run_done', conversationId: id, agent: 'chat', triggerMessageId: input.id });
    t.runs.finishRun('run_done', 'completed');
    const events: ConversationStreamEvent[] = [];
    t.conversations.subscribe((target, event) => { if (target === id) events.push(event); });

    new GroupTurnService(t.conversations, t.runs).onApplicationBootstrap();
    const messages = t.conversations.messages(id);
    expect(messages.at(-1)).toMatchObject({ author: 'coder', kind: 'note', payload: { text: INTERRUPTED_NOTE, runId: 'run_stale' } });
    expect(wechatText(messages.at(-1)!)).toEqual([`【代码助手】${INTERRUPTED_NOTE}`]);
    const detail = t.api.run(id, 'run_stale');
    expect(detail.run).toMatchObject({ status: 'interrupted', finishedAt: expect.any(String) });
    expect(detail.steps).toMatchObject([{ id: open.id, status: 'interrupted' }]);
    expect(t.api.run(id, 'run_done').run.status).toBe('completed');
    expect(events).toContainEqual({ type: 'run', run: detail.run });

    new GroupTurnService(t.conversations, t.runs).onApplicationBootstrap();
    expect(t.conversations.messages(id)).toHaveLength(2);
  } finally {
    await t.close();
  }
});

it('prefixes member notes and artifact descriptions for WeChat, and leaves Chat and handoffs plain', async () => {
  const t = await setupGroup('worklite-group-wechat-');
  try {
    const { id } = t.conversations.create('wechat');
    const runId = 'run_1';
    const all = [
      t.conversations.append(id, 'user', 'input', { text: 'hi', mentions: [] }),
      t.conversations.append(id, 'chat', 'note', { text: 'chat reply', runId }),
      t.conversations.append(id, 'chat', 'handoff', { text: 'do it', target: 'miniprogram', runId }),
      t.conversations.append(id, 'miniprogram', 'note', { text: 'mini reply', runId }),
      t.conversations.append(id, 'miniprogram', 'note', { text: '本轮回复失败：secret detail', runId }),
      t.conversations.append(id, 'coder', 'artifact', { path: '/tmp/report.txt', description: 'the report', runId }),
      t.conversations.append(id, 'coder', 'artifact', { path: '/tmp/other.txt', runId }),
    ];
    expect(all.map(wechatText)).toEqual([
      [], ['chat reply'], [], ['【小程序助手】mini reply'], ['【小程序助手】本轮回复失败，请稍后重试。'], ['【代码助手】the report'], ['【代码助手】'],
    ]);
  } finally {
    await t.close();
  }
});

it('previews the newest message in the conversation summary', async () => {
  const t = await setupGroup('worklite-group-preview-');
  try {
    const { id } = t.conversations.create('web');
    const preview = () => t.api.detail(id).conversation.lastMessage;
    expect(preview()).toBeNull();
    expect(t.api.list('web')[0]!.lastMessage).toBeNull();
    const runId = 'run_1';
    t.conversations.append(id, 'user', 'input', { text: 'hello\n  there', mentions: [] });
    expect(preview()).toMatchObject({ author: 'user', text: 'hello there' });
    t.conversations.append(id, 'chat', 'note', { text: 'a reply', runId });
    expect(preview()).toMatchObject({ author: 'chat', text: 'a reply' });
    t.conversations.append(id, 'chat', 'handoff', { text: 'do it', target: 'coder', runId });
    expect(preview()).toMatchObject({ author: 'chat', text: '@代码助手 do it' });
    t.conversations.append(id, 'coder', 'artifact', { path: '/tmp/dir/report.txt', runId });
    expect(preview()!.text).toBe('report.txt');
    t.conversations.append(id, 'coder', 'artifact', { path: '/tmp/dir/report.txt', description: 'the report', runId });
    expect(preview()!.text).toBe('the report');
    const last = t.conversations.append(id, 'chat', 'note', { text: 'x'.repeat(200), runId });
    expect(preview()).toEqual({ author: 'chat', text: 'x'.repeat(80), createdAt: last.createdAt });
    expect(t.api.list('web')[0]!.lastMessage!.text).toBe('x'.repeat(80));
  } finally {
    await t.close();
  }
});

it('sends WeChat input to Chat even when it contains an @', async () => {
  const t = await setupGroup('worklite-group-wechat-input-');
  try {
    const run = stubCoder(t.coder, async () => 'unexpected');
    const { id } = t.conversations.create('wechat');
    step.mockImplementation(async () => reply('ok'));
    t.group.send(id, '@代码助手 修一下', []);
    await t.idle(id);
    expect(run).not.toHaveBeenCalled();
    expect(t.conversations.messages(id).map(({ author }) => author)).toEqual(['user', 'chat']);
  } finally {
    await t.close();
  }
});

it('runs the coding member for real: asks for a directory, saves it, delegates inside it and keeps only its own context', async () => {
  const t = await setupGroup('worklite-group-coder-');
  try {
    const project = join(t.directory, 'project');
    const report = join(project, 'report.txt');
    await mkdir(project);
    await writeFile(report, 'report');
    const children = join(t.directory, 'agents', '代码助手', 'subagents', 'im-cc');
    await mkdir(children, { recursive: true });
    await writeFile(join(children, 'AGENT.md'), '---\ndescription: 调查夹具\nengine: claude\ntools: [read]\n---\n调查夹具。');
    const runs = vi.spyOn(t.engines, 'run').mockImplementation(async (request) => {
      expect(request.workingDirectory).toBe(project);
      expect(request.onQuestion).toBeUndefined();
      await request.onActivity?.({ phase: 'message', text: 'Looking at the fixture' });
      await request.onActivity?.({ phase: 'tool-started', itemId: 'e1', tool: 'Read', input: '{"file_path":"fixture.txt"}' });
      await request.onActivity?.({ phase: 'tool-completed', itemId: 'e1', tool: 'Read', status: 'completed', output: 'fixture' });
      return 'Found the fixture.';
    });
    const { id } = t.api.create({ channel: 'web' });
    const seen: Array<{ tools: string[]; messages: unknown[] }> = [];
    const results: string[] = [];
    step.mockImplementation(async ({ messages, tools, instructions }) => {
      expect(tools.map(({ name }) => name)).toEqual(['run_sub_agent', 'set_working_directory', 'remember_memory', 'forget_memory']);
      seen.push({ tools: [instructions], messages: [...messages] });
      const last = messages.at(-1)!;
      if (last.role === 'tool') {
        results.push(`${last.toolName}:${last.isError}:${last.content}`);
        if (last.toolName === 'set_working_directory') return toolCall('run_sub_agent', { agent: 'im-cc', goal: 'Read it', workingDirectory: project });
        if (last.toolName === 'run_sub_agent' && last.content === 'Found the fixture.') {
          return reply(`Report ready.\n产物：${report}`);
        }
        return reply('stop');
      }
      if (last.content === 'build it') {
        expect(instructions).toContain('工作目录：（未设置）');
        return reply('请告诉我项目的绝对路径。');
      }
      return toolCall('set_working_directory', { path: project });
    });

    t.api.send(id, { text: 'build it', mentions: ['coder'] });
    await t.idle(id);
    expect(notes(t.api, id, 'coder')).toEqual(['请告诉我项目的绝对路径。']);
    expect(runs).not.toHaveBeenCalled();

    t.api.send(id, { text: project, mentions: ['coder'] });
    await t.idle(id);
    expect(t.conversations.cursor(id, 'coder').workingDirectory).toBe(project);
    expect(runs).toHaveBeenCalledOnce();
    expect(notes(t.api, id, 'coder')).toEqual(['请告诉我项目的绝对路径。', 'Report ready.']);
    const artifact = authors(t.api, id, 'coder').find((message) => message.kind === 'artifact');
    expect(artifact?.payload).toMatchObject({ path: report, runId: expect.any(String) });
    // Second turn started with its first exchange, then the new message; tool steps are not kept.
    expect(seen[1].messages.slice(0, 3)).toEqual([
      { role: 'user', content: 'build it' }, { role: 'assistant', content: [{ type: 'text', text: '请告诉我项目的绝对路径。' }] },
      { role: 'user', content: project },
    ]);
    expect(t.conversations.modelMessages(id, 'coder').map(({ role }) => role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(JSON.stringify(t.conversations.modelMessages(id, 'coder'))).not.toContain('run_sub_agent');
    expect(results.filter((line) => line.startsWith('run_sub_agent:false'))).toHaveLength(1);

    // The engine sub-agent's own steps nest under the run_sub_agent step that launched it.
    const [latest, first] = t.api.listRuns(id).filter(({ agent }) => agent === 'coder');
    expect(artifact?.payload).toMatchObject({ runId: latest.id });
    expect(t.api.run(id, first.id).steps.map(shape)).toEqual([
      { kind: 'message', name: 'message', status: 'completed', output: '请告诉我项目的绝对路径。' },
    ]);
    const { steps } = t.api.run(id, latest.id);
    const delegation = steps.find(({ kind }) => kind === 'sub_agent')!;
    expect(steps.map(shape)).toEqual([
      { kind: 'tool', name: 'set_working_directory', status: 'completed', output: `工作目录已设置为 ${project}。`, input: `{"path":"${project}"}` },
      { kind: 'sub_agent', name: 'im-cc', status: 'completed', output: 'Found the fixture.', input: expect.stringContaining('"goal":"Read it"') },
      { kind: 'message', name: 'message', status: 'completed', output: 'Looking at the fixture', parent: delegation.id },
      { kind: 'tool', name: 'Read', status: 'completed', output: 'fixture', input: '{"file_path":"fixture.txt"}', parent: delegation.id },
      { kind: 'message', name: 'message', status: 'completed', output: expect.stringContaining('Report ready.') },
    ]);
    expect(steps.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5]);
  } finally {
    await t.close();
  }
});

it('rejects a sub-agent directory outside the member working directory', async () => {
  const t = await setupGroup('worklite-group-coder-fence-');
  try {
    const project = join(t.directory, 'project');
    await mkdir(project);
    const children = join(t.directory, 'agents', '代码助手', 'subagents', 'im-cc');
    await mkdir(children, { recursive: true });
    await writeFile(join(children, 'AGENT.md'), '---\nengine: claude\n---\n调查夹具。');
    const runs = vi.spyOn(t.engines, 'run').mockResolvedValue('unused');
    const { id } = t.api.create({ channel: 'web' });
    t.conversations.updateCursor(id, 'coder', { workingDirectory: project });
    const outcomes: string[] = [];
    step.mockImplementation(async ({ messages }) => {
      const last = messages.at(-1)!;
      if (last.role === 'tool') { outcomes.push(last.content); return reply('Cannot do that.'); }
      return toolCall('run_sub_agent', { agent: 'im-cc', goal: 'Look around', workingDirectory: t.directory });
    });
    t.api.send(id, { text: 'look outside', mentions: ['coder'] });
    await t.idle(id);
    expect(runs).not.toHaveBeenCalled();
    expect(outcomes).toEqual([expect.stringContaining(project)]);
  } finally {
    await t.close();
  }
});

it('runs the mini-program member in its own package directory with its private skills', async () => {
  const t = await setupGroup('worklite-group-miniprogram-');
  try {
    const workingDirectory = join(t.directory, 'agents', '小程序助手');
    const skills = ['wechat-miniprogram-status', 'wechat-miniprogram-release'].sort().map((name) => ({
      name, directory: join(workingDirectory, 'skills', name),
    }));
    for (const skill of skills) {
      await mkdir(skill.directory, { recursive: true });
      await writeFile(join(skill.directory, 'SKILL.md'), `---\nname: ${skill.name}\n---\n测试技能`);
    }
    const run = vi.spyOn(t.engines, 'run').mockImplementation(async (request) => {
      expect(request).toMatchObject({ engine: 'claude', workingDirectory, correlation: { surface: 'miniprogram' }, skills });
      return '小程序查询准备就绪。';
    });
    const { id } = t.api.create({ channel: 'web' });
    step.mockImplementation(async ({ messages }) => {
      if (messages.at(-1)?.role === 'tool') return reply('小程序查询准备就绪。');
      return toolCall('run_sub_agent', { agent: 'operator', goal: '只检查技能', workingDirectory });
    });
    t.api.send(id, { text: '检查小程序查询准备情况', mentions: ['miniprogram'] });
    await t.idle(id);
    expect(run).toHaveBeenCalledOnce();
    expect(notes(t.api, id, 'miniprogram')).toEqual(['小程序查询准备就绪。']);
  } finally {
    await t.close();
  }
});

it('investigates a guide gap, validates the evidence, and answers from the saved material next time', async () => {
  const t = await setupGroup('worklite-guide-');
  const question = '星图临界刻度怎样验证？';
  const unverified = '秋叶回转徽记何时启用？';
  const section = 'records';
  const title = '星图临界刻度';
  const answer = '检查请求的终态后读取核验刻度。';
  try {
    await mkdir(join(t.directory, 'agents', 'chat-agent'), { recursive: true });
    await writeFile(join(t.directory, 'agents', 'chat-agent', 'model.json'), JSON.stringify({ model: 'provider/chat' }));
    const run = vi.spyOn(t.engines, 'run').mockImplementation(async (request) => {
      expect(request.workingDirectory).toBe(workliteReleaseRoot());
      expect(request.input).toContain('实际读取的仓库相对路径和行号');
      await request.onActivity?.({ phase: 'tool-started', itemId: 'g1', tool: 'Read', input: 'README.md' });
      await request.onActivity?.({ phase: 'tool-completed', itemId: 'g1', tool: 'Read', status: 'failed', output: 'no such file' });
      return answer;
    });
    const prepareGuideNote = vi.spyOn(t.coder, 'prepareGuideNote');
    const { id } = t.conversations.create('web');
    step.mockImplementation(async ({ messages, tools }) => {
      if (tools[0]?.name === 'submit_guide_note') {
        const path = run.mock.calls.length === 1 ? 'README.md' : 'docs/imaginary-source.md';
        return toolCall('submit_guide_note', { title, markdown: answer, sources: [{ path, line: 1 }] });
      }
      const user = messages.filter(({ role, content }) => role === 'user' && (content === question || content === unverified)).at(-1);
      const last = messages.at(-1)!;
      if (last.role === 'user') return toolCall('read_worklite_guide', { query: user?.content, topic: section });
      if (last.role !== 'tool') throw new Error('Expected a tool result');
      if (last.toolName === 'investigate') {
        expect(last.isError).toBe(false);
        const { conclusion, guide } = JSON.parse(last.content);
        return reply(`${conclusion}\n\n${guide}`);
      }
      const { matches } = JSON.parse(last.content);
      if (matches.some((match: { title: string }) => match.title === title)) {
        expect(matches[0]).toMatchObject({ title, markdown: answer, link: '/guide?section=records' });
        return reply(answer + ' [指南](/?section=records)');
      }
      return toolCall('investigate', { guideTopic: section, question: user?.content });
    });
    const lastNote = () => t.conversations.messages(id).filter(({ kind }) => kind === 'note').at(-1)?.payload;

    t.group.send(id, question, []);
    await t.idle(id);
    expect(lastNote()).toMatchObject({ text: answer + '\n\n已补充到[使用指南](/guide?section=records)。' });
    // Chat's investigate is a sub-step of the Chat run, and the investigator's own steps hang under it.
    const [chatRun] = t.api.listRuns(id);
    const steps = t.api.run(id, chatRun.id).steps;
    const investigation = steps.find(({ name }) => name === 'investigate')!;
    expect(investigation).toMatchObject({ kind: 'sub_agent', status: 'completed' });
    expect(steps.filter(({ parentStepId }) => parentStepId === investigation.id).map(shape)).toEqual([
      { kind: 'tool', name: 'Read', status: 'failed', input: 'README.md', output: 'no such file', parent: investigation.id },
    ]);
    expect(steps.filter(({ parentStepId }) => !parentStepId).map(({ name }) => name)).toEqual(['read_worklite_guide', 'investigate', 'message']);

    const guide = new GuideController();
    const pages = await guide.sections();
    expect(pages).toHaveLength(15);
    expect(pages.find(({ id: key }) => key === section)?.markdown).toContain('## ' + title + '\n\n' + answer);

    t.group.send(id, question, []);
    await t.idle(id);
    expect(lastNote()).toMatchObject({ text: answer + ' [指南](/guide?section=records)' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(prepareGuideNote).toHaveBeenCalledTimes(1);
    expect(vi.mocked(gatewayModel)).toHaveBeenCalledWith(expect.any(Function), { surface: 'coder', conversationId: id }, 'submit_guide_note');

    t.group.send(id, unverified, []);
    await t.idle(id);
    expect(lastNote()).toMatchObject({ text: answer + '\n\n本次结果缺少可写入指南的核验依据。' });
    expect(await guide.sections()).toEqual(pages);
  } finally {
    await t.close();
  }
});

it('runs a member\'s queued turns in order, and lets the latest one be withdrawn', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-queue-'));
  const previous = process.env.WORKLITE_AGENTS_DIR;
  process.env.WORKLITE_AGENTS_DIR = join(directory, 'agents');
  const db = createDb(':memory:');
  const conversations = new ConversationsService(db);
  const group = new GroupTurnService(conversations, new DbRunRecorder(db, conversations));
  const chat = new ChatService(conversations, group, {} as CoderService, new GatewayService(), {} as EnginesService);
  chat.onModuleInit();
  const messages = new MessageChannelsService(conversations, group, new DbRunRecorder(db, conversations));
  const api = new ConversationsController(conversations, group, new FastRouterService(conversations, group, { systemOne: async () => judgments() } as unknown as GatewayService), messages);
  try {
    await initializeDatabase(db);
    const { id } = api.create({ channel: 'web' });
    const events: ConversationStreamEvent[] = [];
    messages.subscribe((target, event) => {
      if (target !== id) return;
      events.push(event);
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

    group.send(id, 'first', []);
    group.send(id, 'second', []);
    group.send(id, 'third', []);
    group.send(id, 'edit me', []);
    const queue = api.detail(id).queuedMessages;
    expect(queue.map(({ text }) => text)).toEqual(['second', 'third', 'edit me']);
    expect(api.detail(id).messages.map(({ kind }) => kind)).toEqual(['input']);
    expect(events.at(-1)).toEqual({ type: 'queue', queuedMessages: queue });
    expect(api.interrupt(id, { agent: 'chat', queuedMessageId: queue[2].id })).toEqual({ withdrawn: queue[2] });
    expect(() => api.interrupt(id, { agent: 'chat', queuedMessageId: queue[2].id })).toThrow('队列已更新');
    await vi.waitFor(() => expect(running).toEqual(['first']));

    api.cancel(id, { agent: 'chat' });
    await vi.waitFor(() => expect(api.detail(id).conversation.busyAgents).toEqual([]));
    expect(api.detail(id).messages.flatMap((message) => message.kind === 'input' || message.kind === 'note' ? [message.payload.text] : [])).toEqual([
      'first', '本轮回复已取消。', 'second', 'replied to second', 'third', 'replied to third',
    ]);
    expect(api.detail(id).queuedMessages).toEqual([]);

    group.send(id, 'stop', []);
    group.send(id, 'discard', []);
    await vi.waitFor(() => expect(running).toEqual(['first', 'stop']));
    api.cancel(id, { agent: 'chat', clearQueue: true });
    await vi.waitFor(() => expect(api.detail(id).conversation.busyAgents).toEqual([]));
    expect(api.detail(id).queuedMessages).toEqual([]);
    expect(api.detail(id).messages.at(-1)?.payload).toMatchObject({ text: '本轮回复已取消。', runId: expect.any(String) });
    expect(api.detail(id).messages.some((message) => message.kind === 'input' && message.payload.text === 'discard')).toBe(false);

    group.send(id, 'stop', []);
    await vi.waitFor(() => expect(running).toEqual(['first', 'stop', 'stop']));
    expect(api.interrupt(id, { agent: 'chat' })).toEqual({ withdrawn: undefined });
    await vi.waitFor(() => expect(api.detail(id).conversation.busyAgents).toEqual([]));
    expect(api.detail(id).messages.at(-1)?.payload).toMatchObject({ text: '本轮回复已取消。', runId: expect.any(String) });
  } finally {
    await group.onModuleDestroy();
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
  const group = new GroupTurnService(conversations, new DbRunRecorder(db, conversations));
  const chat = new ChatService(conversations, group, {} as CoderService, new GatewayService(), {} as EnginesService);
  chat.onModuleInit();
  try {
    await initializeDatabase(db);
    await mkdir(packageDirectory, { recursive: true });
    await Promise.all([first, second].map((file) => writeFile(file, '{"enabled":false}')));
    const { id } = conversations.create('web');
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

    group.send(id, '查找并修改配置', []);
    await vi.waitFor(() => expect(group.isBusy(id)).toBe(false));
    expect(await readFile(first, 'utf8')).toBe('{"enabled":true}');
    expect(await readFile(second, 'utf8')).toBe('{"enabled":false}');
    group.send(id, '第二轮修改', []);
    await vi.waitFor(() => expect(group.isBusy(id)).toBe(false));
    expect(await readFile(second, 'utf8')).toBe('{"enabled":true}');
  } finally {
    await group.onModuleDestroy();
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
  const group = new GroupTurnService(conversations, new DbRunRecorder(db, conversations));
  const chat = new ChatService(conversations, group, {} as CoderService, new GatewayService(), {} as EnginesService);
  chat.onModuleInit();
  try {
    await initializeDatabase(db);
    const { id } = conversations.create('web');
    const instructionsSeen: string[] = [];
    step.mockImplementation(async ({ instructions, messages, tools }) => {
      instructionsSeen.push(instructions);
      expect(tools.map(({ name }) => name)).toEqual(CHAT_TOOLS);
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

    group.send(id, '记住我的语言偏好', []);
    await vi.waitFor(() => expect(group.isBusy(id)).toBe(false));
    expect(JSON.parse(await readFile(join(agents, 'chat-agent', 'memory', 'memory.json'), 'utf8'))).toMatchObject({
      version: 1,
      entries: [expect.objectContaining({ key: 'preferred-language', value: '用户偏好中文', confidence: 'confirmed' })],
    });

    group.send(id, '继续', []);
    await vi.waitFor(() => expect(group.isBusy(id)).toBe(false));
    const second = instructionsSeen.at(-1)!;
    expect(second).toContain('## 长期记忆');
    expect(second).toContain('[preferred-language] 用户偏好中文');
  } finally {
    await group.onModuleDestroy();
    await chat.onModuleDestroy();
    db.$client.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('nests a native sub-agent\'s steps under run_sub_agent and streams runs and steps', async () => {
  const t = await setupGroup('worklite-run-native-');
  try {
    const project = join(t.directory, 'project');
    const file = join(project, 'a.txt');
    await mkdir(project);
    await writeFile(file, 'alpha');
    const scout = join(t.directory, 'agents', '代码助手', 'subagents', 'scout');
    await mkdir(scout, { recursive: true });
    await writeFile(join(scout, 'AGENT.md'), '---\ndescription: 调查\ntools: [read]\n---\n调查。');
    const { id } = t.conversations.create('web');
    t.conversations.updateCursor(id, 'coder', { workingDirectory: project });
    step.mockImplementation(async ({ messages, tools }) => {
      const last = messages.at(-1)!;
      if (tools.some(({ name }) => name === 'run_sub_agent')) {
        return last.role === 'tool' ? reply('done') : toolCall('run_sub_agent', { agent: 'scout', goal: 'Read a.txt', workingDirectory: project });
      }
      return last.role === 'tool' ? reply('alpha was found') : toolCall('read', { path: file });
    });
    const events: ConversationStreamEvent[] = [];
    t.conversations.subscribe((target, event) => { if (target === id) events.push(event); });

    t.api.send(id, { text: 'check it', mentions: ['coder'] });
    await t.idle(id);

    const [run] = t.api.listRuns(id);
    const trigger = t.conversations.messages(id).find(({ kind }) => kind === 'input')!;
    expect(run).toMatchObject({ agent: 'coder', status: 'completed', triggerMessageId: trigger.id, error: null, finishedAt: expect.any(String) });
    expect(notes(t.api, id, 'coder')).toEqual(['done']);
    expect(authors(t.api, id, 'coder')[0].payload).toMatchObject({ runId: run.id });
    const { steps } = t.api.run(id, run.id);
    const delegation = steps[0];
    expect(steps.map(shape)).toEqual([
      { kind: 'sub_agent', name: 'scout', status: 'completed', input: expect.stringContaining('Read a.txt'), output: 'alpha was found' },
      { kind: 'tool', name: 'read', status: 'completed', input: expect.stringContaining('a.txt'), output: expect.stringContaining('alpha'), parent: delegation.id },
      { kind: 'message', name: 'message', status: 'completed', output: 'alpha was found', parent: delegation.id },
      { kind: 'message', name: 'message', status: 'completed', output: 'done' },
    ]);

    // The stream carries the run when it starts and when it ends, and each step when it opens and when it closes.
    expect(events.filter((event) => event.type === 'run').map((event) => event.type === 'run' && event.run.status)).toEqual(['running', 'completed']);
    const delegationEvents = events.flatMap((event) => event.type === 'run-step' && event.step.id === delegation.id ? [event.step.status] : []);
    expect(delegationEvents).toEqual(['running', 'completed']);
    expect(events.filter((event) => event.type === 'run-step').every((event) => event.type === 'run-step' && event.runId === run.id)).toBe(true);
    const last = events.filter((event) => event.type === 'run').at(-1);
    expect(last).toEqual({ type: 'run', run: t.api.run(id, run.id).run });
  } finally {
    await t.close();
  }
});

it('records a failed run with its reason and closes the steps left open', async () => {
  const t = await setupGroup('worklite-run-failed-');
  try {
    const { id } = t.conversations.create('web');
    step.mockRejectedValue(new Error('model offline'));
    t.api.send(id, { text: 'hi', mentions: [] });
    await t.idle(id);
    const [run] = t.api.listRuns(id);
    expect(run).toMatchObject({ agent: 'chat', status: 'failed', error: 'model offline' });

    const open = t.runs.startRun({ id: 'run_open', conversationId: id, agent: 'chat', triggerMessageId: run.triggerMessageId });
    t.runs.startStep(open.id, { kind: 'tool', name: 'bash', input: 'x'.repeat(500) });
    t.runs.finishRun(open.id, 'cancelled');
    const detail = t.api.run(id, open.id);
    expect(detail.run.status).toBe('cancelled');
    expect(detail.steps).toMatchObject([{ name: 'bash', status: 'cancelled' }]);
    expect(detail.steps[0].input).toHaveLength(240);
  } finally {
    await t.close();
  }
});

it('lists a conversation\'s runs newest first and rejects unknown conversations and runs', async () => {
  const t = await setupGroup('worklite-run-endpoints-');
  try {
    const a = t.conversations.create('web').id;
    const b = t.conversations.create('web').id;
    const input = t.conversations.append(a, 'user', 'input', { text: 'x', mentions: [] });
    for (const runId of ['run_1', 'run_2', 'run_3']) {
      t.runs.startRun({ id: runId, conversationId: a, agent: 'chat', triggerMessageId: input.id });
      t.runs.finishRun(runId, 'completed');
    }
    expect(t.api.listRuns(a).map(({ id }) => id)).toEqual(['run_3', 'run_2', 'run_1']);
    expect(t.api.listRuns(b)).toEqual([]);
    expect(() => t.api.listRuns('conv_missing')).toThrow('不存在');
    expect(() => t.api.run(a, 'run_missing')).toThrow('不存在');
    expect(() => t.api.run(b, 'run_1')).toThrow('不存在');
  } finally {
    await t.close();
  }
});
