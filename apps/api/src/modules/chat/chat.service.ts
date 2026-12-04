import { BadRequestException, ConflictException, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute } from 'node:path';
import { addTool, agentLoop, registerAgent, type AgentDefinition, type AgentInstance, type LoopMessage, type Tool, type ToolContext } from '@worklite/agent-runtime';
import type { ConversationChannel, ConversationPayloads, ConversationToolCall, QueuedConversationMessage } from '@worklite/contracts';
import { toolInputIssues, type ModelCandidate } from '@worklite/model-gateway';
import { agentsRoot, isChatPackageTool, readChatModels, readMcpConfig, readPrompts, readToolFiles, scanSkills, seedAgentPackage, type ChatTaskToolName, type SkillEntry } from '../agent-packages/agent-packages';
import { BgTasksService, view, type BgTask, type BgTaskEvent, type DispatchInput, type DispatchReceipt } from '../bg-tasks/bg-tasks.service';
import { parseReport } from '../coder/coder.service';
import { GatewayService } from '../model-providers/gateway.service';
import { connectMcpServers, type McpConnections } from './chat-mcp';
import { gatewayModel } from '../model-providers/gateway-model';
import { fileTools, type ToolExecutor } from '../agent-packages/file-tools';
import { ConversationsService } from './conversations.service';

type TurnQueue = {
  pending: QueuedConversationMessage[];
  controller: AbortController;
  activeTool?: ConversationToolCall;
  finished?: Promise<void>;
};

type ChatInput = { conversationId: string; text: string; startedAt: number };
type BoundExecutor = (input: Record<string, unknown>, context: ToolContext, turn: ChatInput) => Promise<unknown>;
type ChatState = { directory: string; skills: SkillEntry[]; bound: Map<string, BoundExecutor>; mcp?: McpConnections };

const MAX_TOOL_MESSAGE = 40_000;
const PROGRESS_INTERVAL_MS = 30_000;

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
  if (!input || typeof input !== 'object') return;
  const values = input as Record<string, unknown>;
  const value = name === 'bash' ? values.command : ['read', 'edit', 'write'].includes(name) ? values.path : undefined;
  if (typeof value === 'string') return Array.from(value.trim().replace(/\s+/g, ' ')).slice(0, 200).join('') || undefined;
}

/** The Chat instance: assembled once by the shared Runtime, one serialized turn queue per conversation. */
@Injectable()
export class ChatService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatService.name);
  private instance?: Promise<AgentInstance<ChatState, ChatInput>>;
  private readonly queues = new Map<string, TurnQueue>();
  private readonly lastProgress = new Map<string, number>();
  private unsubscribe?: () => void;
  private stopping = false;

  constructor(
    private readonly conversations: ConversationsService,
    private readonly tasks: BgTasksService,
    private readonly gateway: GatewayService,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.tasks.subscribe((event) => this.onTaskEvent(event));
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
    const next: TurnQueue = { pending: [], controller: new AbortController() };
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

  answer(conversationId: string, questionId: string, text: string): void {
    if (!this.tasks.answer(conversationId, questionId, text)) throw new ConflictException('该问题已结束或不属于当前会话。');
    this.conversations.append(conversationId, 'input', { text });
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
      await chat.turn({ conversationId, text, startedAt }, {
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
        return agentLoop(model, { maxSteps: 40, replyWhenEmpty: dispatchReply })(turn, turn.context);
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
            run: async ({ assembly }) => { assembly.state.skills = await scanSkills(assembly.state.directory); },
          },
          {
            name: 'Tools',
            run: async ({ assembly }) => {
              const plain: Record<string, ToolExecutor> = fileTools(chatWorkingDirectory);
              const bound: Record<string, BoundExecutor> & Record<ChatTaskToolName, BoundExecutor> = {
                run_bg_task: (input, _context, turn) => this.tasks.dispatch(turn.conversationId, input as unknown as DispatchInput),
                read_background_progress: async (input, _context, turn) => this.tasks.read(turn.conversationId, String(input.taskId ?? '')),
              };
              for (const definition of await readToolFiles(assembly.state.directory)) {
                if (!isChatPackageTool(definition.name)) {
                  this.logger.warn(`Chat tool ${definition.name} has no executor and was not registered.`);
                  continue;
                }
                const execute = plain[definition.name];
                if (bound[definition.name]) assembly.state.bound.set(definition.name, bound[definition.name]);
                addTool(assembly, { ...definition, execute: execute ?? (async () => { throw new Error(`${definition.name} 未绑定到会话。`); }) });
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
                skills.length
                  ? `## 技能清单\n选用技能时，先用 read 读取它的说明文件。\n${skills.map((skill) => `- ${skill.name}：${skill.description}（${skill.file}）`).join('\n')}`
                  : '',
                `## 可用工具\n${context.tools.map((tool) => `- ${tool.name}：${tool.description.split('\n')[0]}`).join('\n')}`,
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
            name: '会话消息',
            run: (context) => {
              const user = { role: 'user' as const, content: context.input.text };
              context.messages.push(...this.conversations.modelMessages(context.input.conversationId), user);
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
            if (['read', 'edit', 'write'].includes(context.call.name) && (typeof values.path !== 'string' || !isAbsolute(values.path))) context.reject('path 须为绝对路径。');
            if (context.call.name === 'bash' && (typeof values.command !== 'string' || !values.command.trim())) context.reject('command 不能为空。');
          },
        }],
        afterToolCall: [{
          name: '工具消息',
          run: (context) => {
            if (context.message.content.length > MAX_TOOL_MESSAGE) {
              context.message.content = `${context.message.content.slice(0, MAX_TOOL_MESSAGE)}\n…（已截断）`;
            }
          },
        }],
        onTurnEnd: [{
          name: '回复投递',
          run: ({ input, outcome }) => {
            this.conversations.appendModelMessages(input.conversationId, [{ role: 'user', content: input.text }, ...outcome.messages]);
            const { summary, artifacts } = parseReport(outcome.reply);
            if (summary) this.conversations.append(input.conversationId, 'note', {
              text: summary, replyDurationMs: Math.round(performance.now() - input.startedAt),
            });
            for (const path of artifacts) this.conversations.append(input.conversationId, 'artifact', { path });
          },
        }],
      },
    };
  }

  // Task updates are delivered as typed replies and recorded in Chat's context for its next turn.
  private onTaskEvent(event: BgTaskEvent): void {
    const { task } = event;
    if (event.type === 'questions') {
      this.publishQuestions(task.conversationId);
      return;
    }
    if (event.type === 'question') {
      this.conversations.append(task.conversationId, 'question', { questionId: event.questionId, text: event.text, ...(event.options ? { options: event.options } : {}), taskId: task.id });
      this.publishQuestions(task.conversationId);
      return;
    }
    if (event.type === 'progress') {
      const now = Date.now();
      if (now - (this.lastProgress.get(task.id) ?? 0) < PROGRESS_INTERVAL_MS) return;
      this.lastProgress.set(task.id, now);
    }
    if (task.status === 'pending' || task.status === 'running') {
      this.conversations.append(task.conversationId, 'progress', { items: [{ id: task.id, title: task.title, status: task.status, ...(task.progress ? { progress: task.progress } : {}) }] });
      return;
    }
    this.lastProgress.delete(task.id);
    this.deliverResult(task);
  }

  private publishQuestions(conversationId: string): void {
    this.conversations.publish(conversationId, { type: 'questions', openQuestions: this.tasks.openQuestions(conversationId) });
  }

  private deliverResult(task: BgTask): void {
    const status = task.status as 'completed' | 'failed' | 'cancelled';
    const text = status === 'completed' ? task.result?.summary ?? '' : status === 'failed' ? `任务失败：${task.error ?? '未知原因'}` : '任务已取消。';
    const attachments = task.result?.artifacts ?? [];
    this.conversations.append(task.conversationId, 'result', { taskId: task.id, title: task.title, status, text, attachments });
    this.conversations.appendModelMessages(task.conversationId, [{
      role: 'user',
      content: `[后台任务通知] ${JSON.stringify(view(task))}\n（此结果已直接展示给用户；用户追问时据此核对后回复。）`,
    }]);
  }
}
