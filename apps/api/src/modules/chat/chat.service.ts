import { BadRequestException, ConflictException, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { addTool, agentLoop, registerAgent, type AgentDefinition, type AgentInstance, type LoopMessage, type Tool, type ToolContext } from '@worklite/agent-runtime';
import { BACKGROUND_AGENTS, type BackgroundAgentId } from '@worklite/contracts';
import type { ConversationChannel, ConversationPayloads, ConversationToolCall, QueuedConversationMessage } from '@worklite/contracts';
import { toolInputIssues, type ModelCandidate } from '@worklite/model-gateway';
import { memoryInstructions } from '../agent-memory/memory-store';
import { runForgetMemory, runRememberMemory } from '../agent-memory/memory-tools';
import {
  agentPackageDirectory, agentsRoot, guideDataDirectory, readChatModels, readChatSkills, readChatTools, readSubAgents,
  readMcpConfig, readPrompts, seedAgentPackage, type ChatToolName, type SkillEntry,
} from '../agent-packages/agent-packages';
import { runBash } from '../agent-packages/file-tools';
import { chatGuideEntry, guideInstructions, installChatGuide } from '../agent-packages/chat-guide';
import { lookupGuide, normalizeGuideLinks, type WorkliteGuideTopic } from '../agent-packages/guide-library';
import { CHAT_READ_LIMITS, limitReadBytes, readChatFile } from '../agent-packages/chat-read';
import { reserveWrite, writeChatFile } from '../agent-packages/chat-write';
import { checkConfigModels, configModelIds } from '../agent-packages/config-models';
import { findFiles, grepFiles } from '../agent-packages/file-search';
import { BgTasksService, type BgTaskCompletion, type DispatchInput, type DispatchReceipt, type TaskSearchInput } from '../bg-tasks/bg-tasks.service';
import { parseReport } from '../coder/coder.service';
import { EnginesService } from '../engines/engines.service';
import { GatewayService } from '../model-providers/gateway.service';
import { investigate } from './investigate';
import { historyWindow, turnHistory } from './chat-history';
import { connectMcpServers, type McpConnections } from './chat-mcp';
import { gatewayModel } from '../model-providers/gateway-model';
import { ConversationsService } from './conversations.service';

type TurnQueue = {
  pending: QueuedConversationMessage[];
  completions: BgTaskCompletion[];
  controller: AbortController;
  activeTool?: ConversationToolCall;
  finished?: Promise<void>;
};

type ChatInput = { conversationId: string; text: string; startedAt: number; taskAccepted: boolean; fileReads: number; fileWrites: number; guideConsulted: boolean };
type BoundExecutor = (input: Record<string, unknown>, context: ToolContext, turn: ChatInput) => Promise<unknown>;
type ChatState = { directory: string; skills: SkillEntry[]; bound: Map<string, BoundExecutor>; mcp?: McpConnections };

const MAX_TOOL_MESSAGE = 40_000;
/** Model steps per Chat turn; the last one must answer without tools. */
export const CHAT_MAX_STEPS = 12;

export function chatWorkingDirectory(): string {
  return dirname(agentsRoot());
}

function dispatchReply(messages: readonly LoopMessage[]): string | undefined {
  const receipts = messages.flatMap((message) => {
    if (message.role !== 'tool' || message.toolName !== 'run_bg_task' || message.isError) return [];
    const receipt = JSON.parse(message.content) as DispatchReceipt;
    return receipt.accepted ? [receipt.taskId] : [];
  });
  return receipts.length ? `后台任务已受理：${receipts.join('、')}。` : undefined;
}

function toolSummary(name: string, input: unknown): string | undefined {
  if (name !== 'read' || !input || typeof input !== 'object') return;
  const value = (input as Record<string, unknown>).path;
  if (typeof value === 'string') return Array.from(value.trim().replace(/\s+/g, ' ')).slice(0, 200).join('') || undefined;
}

/** The Chat instance: assembled once by the shared Runtime, one serialized turn queue per conversation. */
@Injectable()
export class ChatService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatService.name);
  private instance?: Promise<AgentInstance<ChatState, ChatInput>>;
  private readonly queues = new Map<string, TurnQueue>();
  private unsubscribe?: () => void;
  private stopping = false;

  constructor(
    private readonly conversations: ConversationsService,
    private readonly tasks: BgTasksService,
    private readonly gateway: GatewayService,
    private readonly engines: EnginesService,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.tasks.subscribeCompletion((task) => this.onTaskCompletion(task));
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    for (const queue of this.queues.values()) queue.controller.abort(new Error('WorkLite is shutting down.'));
    const instance = await this.instance?.catch(() => undefined);
    await instance?.assembly.state.mcp?.close();
    await Promise.allSettled([...this.queues.values()].map((queue) => queue.finished));
    this.unsubscribe?.();
  }

  isBusy(conversationId: string): boolean {
    return this.queues.has(conversationId);
  }

  queuedMessages(conversationId: string): QueuedConversationMessage[] {
    return this.queues.get(conversationId)?.pending.slice() ?? [];
  }

  activeTool(conversationId: string): ConversationToolCall | undefined {
    return this.queues.get(conversationId)?.activeTool;
  }

  /** Admits input in order, adding it to the transcript when its turn starts. */
  send(conversationId: string, text: string): void {
    if (this.stopping) throw new ConflictException('WorkLite 正在关闭。');
    if (!text.trim()) throw new BadRequestException('消息不能为空。');
    const { channel } = this.conversations.get(conversationId);
    const queue = this.queues.get(conversationId);
    if (queue) {
      queue.pending.push({ id: randomUUID(), text });
      this.publishQueue(conversationId);
      return;
    }
    this.conversations.append(conversationId, 'input', { text });
    const next: TurnQueue = { pending: [], completions: [], controller: new AbortController() };
    this.queues.set(conversationId, next);
    next.finished = this.drain(conversationId, channel, next, text);
  }

  interrupt(conversationId: string, queuedMessageId?: string): QueuedConversationMessage | undefined {
    this.conversations.get(conversationId);
    const pending = this.queues.get(conversationId)?.pending;
    if (queuedMessageId && pending?.at(-1)?.id !== queuedMessageId) {
      throw new ConflictException('队列已更新，请重试。');
    }
    const withdrawn = pending?.pop();
    if (withdrawn) this.publishQueue(conversationId);
    else this.cancel(conversationId);
    return withdrawn;
  }

  private publishQueue(conversationId: string): void {
    this.conversations.publish(conversationId, { type: 'queue', queuedMessages: this.queuedMessages(conversationId) });
  }

  private async drain(conversationId: string, channel: ConversationChannel, queue: TurnQueue, first: string): Promise<void> {
    let text: string | undefined = first;
    try {
      while (text !== undefined && !this.stopping) {
        this.conversations.publish(conversationId, { type: 'busy', busy: true });
        await this.turn(conversationId, text, channel, queue);
        for (const task of queue.completions.splice(0)) {
          try { this.deliverResult(task); }
          catch (error) { this.logger.error(error); }
        }
        text = this.stopping ? undefined : queue.pending.shift()?.text;
        if (text !== undefined) {
          queue.controller = new AbortController();
          this.publishQueue(conversationId);
          this.conversations.append(conversationId, 'input', { text });
        }
      }
    } catch (error) {
      this.logger.error(error);
    } finally {
      this.queues.delete(conversationId);
      if (queue.pending.length) this.publishQueue(conversationId);
      this.conversations.publish(conversationId, { type: 'busy', busy: false });
    }
  }

  cancel(conversationId: string, clearQueue = false): void {
    const queue = this.queues.get(conversationId);
    if (!queue) return;
    if (clearQueue && queue.pending.length) {
      queue.pending.length = 0;
      this.publishQueue(conversationId);
    }
    queue.controller.abort(new Error('已取消本轮回复。'));
  }

  private async turn(conversationId: string, text: string, channel: ConversationChannel, queue: TurnQueue): Promise<void> {
    const { signal } = queue.controller;
    const startedAt = performance.now();
    let toolStartedAt = startedAt;
    const finishTool = (status: ConversationPayloads['tool']['status']) => {
      const call = queue.activeTool;
      if (!call) return;
      queue.activeTool = undefined;
      this.conversations.append(conversationId, 'tool', { ...call, status, durationMs: Math.round(performance.now() - toolStartedAt) });
    };
    try {
      const chat = await (this.instance ??= this.register());
      await chat.turn({ conversationId, text, startedAt, taskAccepted: false, fileReads: 0, fileWrites: 0, guideConsulted: false }, {
        signal,
        onEvent: (event) => {
          if (event.type === 'text-delta') {
            this.conversations.publish(conversationId, { type: 'delta', text: event.delta });
          } else if (channel === 'cli' && event.type === 'tool-call') {
            const { name, input } = event.call;
            const summary = toolSummary(name, input);
            const call = { id: randomUUID(), name, ...(summary ? { summary } : {}) };
            toolStartedAt = performance.now();
            queue.activeTool = call;
            this.conversations.publish(conversationId, { type: 'tool', call });
          } else if (event.type === 'tool-result') {
            finishTool(signal.aborted ? 'cancelled' : event.message.isError ? 'failed' : 'completed');
          }
        },
      });
    } catch (error) {
      finishTool(signal.aborted ? 'cancelled' : 'failed');
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      const reason = signal.aborted ? '本轮回复已取消。' : `本轮回复失败：${cause instanceof Error ? cause.message : String(cause)}`;
      if (!signal.aborted) this.logger.warn(`Chat turn in ${conversationId} failed: ${error instanceof Error ? error.stack : String(error)}`);
      this.conversations.append(conversationId, 'note', { text: reason });
    }
  }

  private register(): Promise<AgentInstance<ChatState, ChatInput>> {
    return registerAgent(this.definition()).catch((error: unknown) => {
      this.instance = undefined;
      throw error;
    });
  }

  private definition(): AgentDefinition<ChatState, ChatInput> {
    return {
      name: 'chat',
      state: () => ({ directory: '', skills: [], bound: new Map() }),
      loop: (turn, { input }) => {
        let candidates: Promise<ModelCandidate[]> | undefined;
        const model = gatewayModel(() => candidates ??= readChatModels().then((ids) => this.gateway.publicModelCandidates(ids)), { surface: 'chat', conversationId: input.conversationId });
        // Every step resends the whole context; heavy reading belongs to investigate or a background task.
        return agentLoop(model, { maxSteps: CHAT_MAX_STEPS, replyAfterTools: dispatchReply })(turn, turn.context);
      },
      hooks: {
        onAgentRegister: [
          {
            name: 'Chat 系统提示词',
            run: async ({ assembly }) => {
              assembly.state.directory = await seedAgentPackage('chat-agent');
              assembly.instructions.push(...await readPrompts(assembly.state.directory));
            },
          },
          {
            name: 'Skills',
            run: async ({ assembly }) => {
              const { directory } = assembly.state;
              await installChatGuide(directory);
              const guide = chatGuideEntry(directory);
              assembly.state.skills = (await readChatSkills(directory)).filter(({ name }) => name !== guide.name);
            },
          },
          {
            name: 'Tools',
            run: async ({ assembly }) => {
              const bound: Record<ChatToolName, BoundExecutor> = {
                read: async (input, { signal }, turn) => {
                  if (turn.fileReads >= CHAT_READ_LIMITS.calls) throw new Error('本轮已用完文件读取次数，请根据已知信息回复。');
                  turn.fileReads++;
                  return readChatFile(input, signal);
                },
                investigate: async ({ question, workingDirectory }, { signal }, turn) => {
                  if (typeof question !== 'string' || !question.trim() || typeof workingDirectory !== 'string') throw new Error('需要 question 和 workingDirectory。');
                  const [model] = await readChatModels();
                  return investigate(this.engines, { question, workingDirectory, model, conversationId: turn.conversationId, signal });
                },
                read_worklite_guide: async ({ topic, query, includeCurrent }, _context, turn) => {
                  const chapter = topic as WorkliteGuideTopic | undefined;
                  const search = typeof query === 'string' ? query.trim() || undefined : undefined;
                  const guide = await lookupGuide(guideDataDirectory(), chapter, search);
                  if (chapter || search) turn.guideConsulted = true;
                  if (includeCurrent !== true) return guide;
                  if (chapter !== 'agents' && chapter !== 'models' && chapter !== 'channels') {
                    return { ...guide, current: { error: '请指定 agents、models 或 channels 查询实时信息。' } };
                  }
                  const current = await this.guideConfiguration(chapter, turn.conversationId)
                    .catch(() => ({ error: '当前配置暂不可读。' }));
                  return { ...guide, current };
                },
                cancel_bg_task: async ({ taskId }, _context, { conversationId }) => {
                  if (typeof taskId === 'string') return this.tasks.cancel(taskId);
                  const active = this.tasks.list(conversationId).filter(({ status }) => status === 'pending' || status === 'running');
                  if (active.length === 1) return this.tasks.cancel(active[0].id);
                  return { candidates: active.map(({ id, title }) => ({ taskId: id, title })) };
                },
                run_bg_task: async (input, _context, turn) => {
                  const request = input as unknown as DispatchInput;
                  const topic = input.guideTopic as WorkliteGuideTopic | undefined;
                  if (topic && request.taskId) {
                    throw new BadRequestException('续办任务不能带 guideTopic。去掉 guideTopic，保留 taskId 后重新派发。');
                  }
                  if (topic && !turn.guideConsulted) {
                    throw new BadRequestException('本轮还没查过指南。先调用 read_worklite_guide（传 topic 或 query），再保留 guideTopic 重新派发。');
                  }
                  const investigation = topic ? { topic, question: request.requirement.trim() } : undefined;
                  const receipt = await this.tasks.dispatch(turn.conversationId, request, investigation);
                  turn.taskAccepted = true;
                  return receipt;
                },
                read_background_progress: async (input) => this.tasks.read(String(input.taskId ?? '')),
                list_background_tasks: async (input) => this.tasks.search(input as TaskSearchInput),
                write: async (input, { signal }, turn) => {
                  const models = typeof input.path === 'string' && typeof input.content === 'string' ? configModelIds(input.path, input.content) : [];
                  if (models.length) checkConfigModels(models, await this.gateway.agentModelIds());
                  reserveWrite(turn);
                  return writeChatFile(input, agentsRoot(), signal);
                },
                find: async (input, { signal }) => findFiles(input, signal),
                grep: async (input, { signal }) => grepFiles(input, signal),
                bash: async (input, { signal }) => runBash(input, signal, chatWorkingDirectory()),
                remember_memory: async (input) => runRememberMemory('chat', input),
                forget_memory: async (input) => runForgetMemory('chat', input),
              };
              for (const definition of await readChatTools(assembly.state.directory)) {
                assembly.state.bound.set(definition.name, bound[definition.executor]);
                const { executor: _executor, ...tool } = definition;
                addTool(assembly, { ...tool, execute: async () => { throw new Error(`${definition.name} 未绑定到会话。`); } });
              }
            },
          },
          {
            name: 'MCP 服务配置',
            run: async ({ assembly }) => {
              assembly.state.mcp = await connectMcpServers(await readMcpConfig(assembly.state.directory));
              for (const tool of assembly.state.mcp.tools) addTool(assembly, tool);
            },
          },
        ],
        onTurnStart: [
          {
            name: '动态提示词',
            run: (context) => {
              const { skills } = context.assembly.state;
              context.instructions = [
                context.instructions,
                '取消任务用 cancel_bg_task，可取消任意会话的任务。仅 cancelled 确认取消；未结束说明已请求；已结束说明状态；多个候选请用户选，无候选告知。',
                '派发前目标不明确（缺对象、范围或验收标准）先向用户提问，不要猜测后派发；信息足够就直接派发。回执只表示受理。追问任务时按 ID 查进度；缺 ID 先列任务。',
                guideInstructions,
                '每轮最多 12 步模型调用。只想知道信息时用 investigate 取简短结论，不要自己读大量内容。源码修改和 Git 交给 coder，提供绝对项目路径。',
                '小程序和小游戏开发及平台事务交给 miniprogram，有项目就提供目标主机绝对路径。',
                '用户明确要求修改 WorkLite 配置时才可用 write。写前确认目标 Agent（沿用对话里正在谈的 Agent），仍有歧义就先问，不要默认改 Chat。模型 ID 照抄当前配置列出的完整公开 ID。',
                '仅有项目名时先用 find 按目录名找项目，唯一匹配直接用；多个请用户选，无结果再问路径。',
                skills.length
                  ? `## 技能清单\n用 read 读取技能说明。\n${skills.map((skill) => `- ${skill.name}：${skill.description}（${skill.file}）`).join('\n')}`
                  : '',
                `## 工作目录\n${chatWorkingDirectory()}`,
              ].filter(Boolean).join('\n\n');
              const { bound } = context.assembly.state;
              context.tools = context.tools.map((tool): Tool => {
                const execute = bound.get(tool.name);
                return execute ? { ...tool, execute: (input, toolContext) => execute(input, toolContext, context.input) } : tool;
              });
            },
          },
          {
            name: '记忆注入',
            run: async (context) => {
              const block = await memoryInstructions('chat');
              if (block) context.instructions += `\n\n${block}`;
            },
          },
          {
            name: '会话消息',
            run: (context) => {
              const user = { role: 'user' as const, content: context.input.text };
              context.messages.push(...historyWindow(this.conversations.modelMessages(context.input.conversationId)), user);
            },
          },
        ],
        beforeToolCall: [{
          name: '调用校验',
          run: (context) => {
            const input = context.call.input;
            if (!input || typeof input !== 'object' || Array.isArray(input)) { context.reject('工具参数须为对象。'); return; }
            const values = input as Record<string, unknown>;
            const issue = context.tool && toolInputIssues(values, context.tool.inputSchema)[0];
            if (issue) { context.reject(`工具参数 ${issue.path} 不符合 ${issue.rule}。`); return; }
          },
        }],
        afterToolCall: [{
          name: '工具消息',
          run: (context) => {
            if (context.call.name === 'read') {
              if (context.message.isError) context.message.content = limitReadBytes(context.message.content);
            } else if (context.message.content.length > MAX_TOOL_MESSAGE) {
              context.message.content = `${context.message.content.slice(0, MAX_TOOL_MESSAGE)}\n…（已截断）`;
            }
          },
        }],
        onTurnEnd: [{
          name: '回复投递',
          run: ({ input, outcome }) => {
            this.conversations.appendModelMessages(input.conversationId, turnHistory(input.text, outcome.messages, outcome.reply));
            const { summary, artifacts } = parseReport(outcome.reply);
            if (summary) this.conversations.append(input.conversationId, 'note', {
              text: input.guideConsulted ? normalizeGuideLinks(summary) : summary,
              replyDurationMs: Math.round(performance.now() - input.startedAt),
            });
            for (const path of artifacts) this.conversations.append(input.conversationId, 'artifact', { path });
          },
        }],
      },
    };
  }

  private async guideConfiguration(topic: WorkliteGuideTopic, conversationId: string) {
    switch (topic) {
      case 'agents': {
        return Promise.all((Object.keys(BACKGROUND_AGENTS) as BackgroundAgentId[]).map(async (id) => {
          const directory = agentPackageDirectory(id);
          const subAgents = await readSubAgents(directory, id);
          return {
            id, name: BACKGROUND_AGENTS[id], directory, runtime: 'native',
            subAgents: subAgents.map(({ name, description, engine, model, skills }) => ({ name, description, engine, model, skills })),
          };
        }));
      }
      case 'models': {
        const [chatModels, gateway, providers] = await Promise.all([
          readChatModels({ required: false }), this.gateway.status(), this.gateway.providers(),
        ]);
        return {
          chatModels, gatewayStatus: gateway.status,
          // Full public ids, so a model id is copied into config as listed rather than assembled.
          providers: providers.map(({ name, protocol, status, models }) => ({ name, protocol, status, models: models.map((model) => `${name}/${model}`) })),
        };
      }
      case 'channels':
        return { conversationChannel: this.conversations.get(conversationId).channel };
    }
  }

  private onTaskCompletion(task: BgTaskCompletion): void {
    const queue = this.queues.get(task.conversationId);
    if (queue) queue.completions.push(task);
    else this.deliverResult(task);
  }

  private deliverResult(task: BgTaskCompletion): void {
    const { status } = task;
    const text = status === 'completed' ? task.result?.summary ?? '' : `任务失败：${task.error ?? '未知原因'}`;
    const attachments = task.result?.artifacts ?? [];
    // Delivered to the message channel only; the Chat model history is not written.
    this.conversations.append(task.conversationId, 'result', { taskId: task.id, agent: BACKGROUND_AGENTS[task.agent], title: task.title, status, text, attachments });
  }
}
