import { BadRequestException, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { dirname } from 'node:path';
import { addTool, agentLoop, registerAgent, type AgentDefinition, type AgentInstance, type LoopMessage, type Tool, type ToolContext } from '@worklite/agent-runtime';
import { CODER_AGENT_IDS, GROUP_AGENTS, type CoderAgentId } from '@worklite/contracts';
import { toolInputIssues, type ModelCandidate } from '@worklite/model-gateway';
import { memoryInstructions } from '../agent-memory/memory-store';
import { runForgetMemory, runRememberMemory } from '../agent-memory/memory-tools';
import {
  agentPackageDirectory, agentsRoot, guideDataDirectory, readChatModels, readChatSkills, readChatTools, readSubAgents,
  readMcpConfig, readPrompts, seedAgentPackage, type ChatToolName, type SkillEntry,
} from '../agent-packages/agent-packages';
import { runBash } from '../agent-packages/file-tools';
import { chatGuideEntry, guideInstructions, installChatGuide } from '../agent-packages/chat-guide';
import { completeGuideInvestigation, guideLink, guideTaskRequirement, lookupGuide, normalizeGuideLinks, type WorkliteGuideTopic } from '../agent-packages/guide-library';
import { CHAT_READ_LIMITS, limitReadBytes, readChatFile } from '../agent-packages/chat-read';
import { reserveWrite, writeChatFile } from '../agent-packages/chat-write';
import { checkConfigModels, configModelIds } from '../agent-packages/config-models';
import { findFiles, grepFiles } from '../agent-packages/file-search';
import { CoderService, parseReport } from '../coder/coder.service';
import { EnginesService } from '../engines/engines.service';
import { GatewayService } from '../model-providers/gateway.service';
import { toolTraceMounts } from '../../infrastructure/run-recorder';
import { requireDirectory } from '../../infrastructure/working-directory';
import { workliteReleaseRoot } from '../../infrastructure/release-root';
import { investigate } from './investigate';
import { historyWindow, turnHistory } from './chat-history';
import { connectMcpServers, type McpConnections } from './chat-mcp';
import { gatewayModel } from '../model-providers/gateway-model';
import { ConversationsService } from './conversations.service';
import { GroupTurnService, type MemberRunner, type MemberTurn } from './group-turn.service';

type ChatInput = MemberTurn & { fileReads: number; fileWrites: number; guideConsulted: boolean; history: LoopMessage[] };
type BoundExecutor = (input: Record<string, unknown>, context: ToolContext, turn: ChatInput) => Promise<unknown>;
type ChatState = { directory: string; skills: SkillEntry[]; bound: Map<string, BoundExecutor>; mcp?: McpConnections };

const MAX_TOOL_MESSAGE = 40_000;
/** Model steps per Chat turn; the last one must answer without tools. */
export const CHAT_MAX_STEPS = 12;

export function chatWorkingDirectory(): string {
  return dirname(agentsRoot());
}

/** After a mention_agent call the turn ends with a fixed reply naming who was mentioned. */
function handoffReply(messages: readonly LoopMessage[]): string | undefined {
  const targets = [...new Set(messages.flatMap((message) => {
    if (message.role !== 'tool' || message.toolName !== 'mention_agent' || message.isError) return [];
    return [(JSON.parse(message.content) as { agent: CoderAgentId }).agent];
  }))];
  return targets.length ? `已转交给${targets.map((agent) => GROUP_AGENTS[agent]).join('、')}。` : undefined;
}

/** The Chat member: assembled once by the shared Runtime; its turns are queued by GroupTurnService. */
@Injectable()
export class ChatService implements MemberRunner, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatService.name);
  private instance?: Promise<AgentInstance<ChatState, ChatInput>>;

  constructor(
    private readonly conversations: ConversationsService,
    private readonly group: GroupTurnService,
    private readonly coder: CoderService,
    private readonly gateway: GatewayService,
    private readonly engines: EnginesService,
  ) {}

  onModuleInit(): void {
    this.group.register('chat', this);
  }

  async onModuleDestroy(): Promise<void> {
    const instance = await this.instance?.catch(() => undefined);
    await instance?.assembly.state.mcp?.close();
  }

  async run({ conversationId, runId, trace, input, startedAt, signal }: MemberTurn): Promise<LoopMessage[]> {
    const chat = await (this.instance ??= this.register());
    const turn: ChatInput = { conversationId, agent: 'chat', runId, trace, input, startedAt, signal, fileReads: 0, fileWrites: 0, guideConsulted: false, history: [] };
    await chat.turn(turn, {
      signal,
      onEvent: (event) => {
        if (event.type === 'text-delta') {
          this.conversations.publish(conversationId, { type: 'delta', agent: 'chat', text: event.delta });
        }
      },
    });
    return turn.history;
  }

  private register(): Promise<AgentInstance<ChatState, ChatInput>> {
    return registerAgent(this.definition()).catch((error: unknown) => {
      this.instance = undefined;
      throw error;
    });
  }

  private definition(): AgentDefinition<ChatState, ChatInput> {
    const trace = toolTraceMounts<ChatState, ChatInput>((turn) => turn.trace);
    return {
      name: 'chat',
      state: () => ({ directory: '', skills: [], bound: new Map() }),
      loop: (turn, { input }) => {
        let candidates: Promise<ModelCandidate[]> | undefined;
        const model = input.trace.model(gatewayModel(() => candidates ??= readChatModels().then((ids) => this.gateway.publicModelCandidates(ids)), { surface: 'chat', conversationId: input.conversationId }));
        // Every step resends the whole context; heavy reading belongs to investigate or a coding member.
        return agentLoop(model, { maxSteps: CHAT_MAX_STEPS, replyAfterTools: handoffReply })(turn, turn.context);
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
                investigate: async ({ question, workingDirectory, guideTopic }, { signal, callId }, turn) => {
                  const trace = turn.trace.child(callId);
                  if (typeof question !== 'string' || !question.trim()) throw new Error('需要 question。');
                  const [model] = await readChatModels();
                  const topic = guideTopic as WorkliteGuideTopic | undefined;
                  if (!topic) {
                    if (typeof workingDirectory !== 'string') throw new Error('需要 question 和 workingDirectory。');
                    return investigate(this.engines, { question, workingDirectory, model, conversationId: turn.conversationId, signal, trace });
                  }
                  if (!turn.guideConsulted) throw new BadRequestException('本轮还没查过指南。先调用 read_worklite_guide（传 topic 或 query），再带 guideTopic 调查。');
                  const investigation = { topic, question: question.trim() };
                  const source = workliteReleaseRoot();
                  const { conclusion } = await investigate(this.engines, {
                    question: guideTaskRequirement(investigation), workingDirectory: source, model, conversationId: turn.conversationId, signal, trace,
                  });
                  return { conclusion, guide: await this.publishGuideNote(turn.conversationId, source, investigation, conclusion, signal) };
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
                mention_agent: async ({ agent, text, workingDirectory }, _context, turn) => {
                  const target = CODER_AGENT_IDS.find((id) => id === agent);
                  if (!target) throw new Error(`agent 须为 ${CODER_AGENT_IDS.join(' 或 ')}。`);
                  if (typeof text !== 'string' || !text.trim()) throw new Error('text 不能为空。');
                  if (workingDirectory !== undefined) {
                    if (typeof workingDirectory !== 'string') throw new Error('workingDirectory 须为字符串。');
                    this.conversations.updateCursor(turn.conversationId, target, { workingDirectory: await requireDirectory(workingDirectory) });
                  }
                  const handoff = this.conversations.append(turn.conversationId, 'chat', 'handoff', { text: text.trim(), target, runId: turn.runId });
                  this.group.wake(turn.conversationId, target, handoff.id, text.trim());
                  return { accepted: true, agent: target };
                },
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
                '群里还有代码助手和小程序助手。默认由你自己回答和完成，不转交。仅在两种情况下用 mention_agent 在群里 @ 它们：一是用户明确要求设计或搭建一套完整工作流；二是用户明确要求让代码助手或小程序助手去做某件具体的事。转交时 text 完整转述用户已确认的需求与约束，不擅自加项；转给 coder 必须附项目的绝对路径 workingDirectory。调用后本轮结束，对方的回复会直接出现在群里。目标不明确（缺对象、范围或验收标准）先向用户提问，不要猜测后转交。转交后不主动督办、不臆测对方进度，只依据对方已发到群里的消息做汇总。用户已 @ 的成员会自己处理，不必替他们转述。你看不到其他成员的进度，只能看到他们已发到群里的消息。',
                guideInstructions,
                '每轮最多 12 步模型调用。只想知道信息时用 investigate 取简短结论，不要自己读大量内容。源码修改和 Git 仅在用户明确要求时才交给 coder。',
                '小程序和小游戏开发及平台事务仅在用户明确要求时才交给 miniprogram，有项目就提供目标主机绝对路径 workingDirectory。',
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
              const user = { role: 'user' as const, content: context.input.input };
              context.messages.push(...historyWindow(this.conversations.modelMessages(context.input.conversationId, 'chat')), user);
            },
          },
        ],
        beforeToolCall: [trace.before, {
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
        }, trace.after],
        onTurnEnd: [{
          name: '回复投递',
          run: ({ input, outcome }) => {
            input.history = turnHistory(input.input, outcome.messages, outcome.reply);
            const { summary, artifacts } = parseReport(outcome.reply);
            if (summary) this.conversations.append(input.conversationId, 'chat', 'note', {
              text: input.guideConsulted ? normalizeGuideLinks(summary) : summary,
              replyDurationMs: Math.round(performance.now() - input.startedAt),
              runId: input.runId,
            });
            for (const path of artifacts) this.conversations.append(input.conversationId, 'chat', 'artifact', { path, runId: input.runId });
          },
        }],
      },
    };
  }

  private async guideConfiguration(topic: WorkliteGuideTopic, conversationId: string) {
    switch (topic) {
      case 'agents': {
        return Promise.all(CODER_AGENT_IDS.map(async (id) => {
          const directory = agentPackageDirectory(id);
          const subAgents = await readSubAgents(directory, id);
          return {
            id, name: GROUP_AGENTS[id], directory, runtime: 'native',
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

  private async publishGuideNote(conversationId: string, source: string, investigation: { topic: WorkliteGuideTopic; question: string }, conclusion: string, signal: AbortSignal): Promise<string> {
    try {
      const note = await this.coder.prepareGuideNote(conversationId, conclusion, signal);
      const saved = await completeGuideInvestigation(guideDataDirectory(), source, investigation, note, signal);
      return saved ? `已补充到[使用指南](${guideLink(investigation.topic)})。` : '本次结果缺少可写入指南的核验依据。';
    } catch (error) {
      signal.throwIfAborted();
      this.logger.warn('Could not publish guide investigation', error);
      return '调查结果已回传，指南写入失败。';
    }
  }
}
