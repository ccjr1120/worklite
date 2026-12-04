import { Injectable } from '@nestjs/common';
import { appendFile, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { addTool, modelLoop, registerAgent, type AgentDefinition, type AgentInstance, type ToolMessage, type TurnStartContext } from '@worklite/agent-runtime';
import { readChatModels, readPrompts, readSubAgents, scanSkills, seedAgentPackage, type SkillEntry, type SubAgentDefinition, type ToolFile } from '../agent-packages/agent-packages';
import { toolInputIssues } from '@worklite/model-gateway';
import { AGENT_PACKAGE_DEFAULTS } from '../agent-packages/defaults';
import { fileTools } from '../agent-packages/file-tools';
import { GatewayService } from '../model-providers/gateway.service';
import { gatewayModel } from '../model-providers/gateway-model';
import { ENGINE_NAMES, type EngineActivity, type EngineName, type EngineToolUse } from '../engines/engine.types';
import { EnginesService, type EngineTurnSettings } from '../engines/engines.service';
import { checkWorkingDirectory, insideDirectory } from './tool-checks';

export type CoderTask = {
  id: string;
  conversationId: string;
  /** The task directory, where the activity log is kept. */
  directory: string;
  title: string;
  requirement: string;
  constraints: string;
  workingDirectory: string;
  /** Present when the task continues an earlier execution of the same task. */
  engineSessionId: string | null;
};

export type CoderReport = { summary: string; artifacts: string[] };

/** How a coder execution reports back to its background task. */
export type CoderObserver = {
  onEngine(engine: EngineName): Promise<void>;
  onSession(id: string): Promise<void>;
  onProgress(text: string): Promise<void>;
  onReport(report: CoderReport): Promise<void>;
  /** Asks the user through the task's conversation; undefined when the question was cancelled. */
  onQuestion(question: string, options?: string[]): Promise<string | undefined>;
};

type CoderState = { directory: string; engine: EngineName; model: string | null; skills: SkillEntry[]; subAgents: Map<string, { description: string; instance: AgentInstance<SubAgentState, SubTaskInput> }> };
type CoderInput = { task: CoderTask; engine: EngineName; observer: CoderObserver };
type SubTaskInput = {
  goal: string;
  constraints: string;
  workingDirectory: string;
  task: CoderTask;
  report: (conclusion: string) => void;
};
type SubAgentState = { skills: SkillEntry[] };
const FILE_TOOLS = ['read', 'edit', 'write', 'bash'] as const;

const ARTIFACT_LINE = /^产物[:：]\s*(\S.*)$/;

@Injectable()
export class CoderService {
  constructor(private readonly engines: EnginesService, private readonly gateway: GatewayService) {}

  /** Assembles a coder instance from its package and runs one execution of the task. */
  async run(task: CoderTask, observer: CoderObserver, signal: AbortSignal, engine?: EngineName): Promise<CoderReport> {
    const coder = await registerAgent(this.coderDefinition());
    const bound = engine ?? coder.assembly.state.engine;
    await observer.onEngine(bound);
    let report: CoderReport | undefined;
    await coder.turn({ task, engine: bound, observer: { ...observer, onReport: async (value) => { report = value; await observer.onReport(value); } } }, { signal });
    if (!report) throw new Error('coder ended without a task report.');
    return report;
  }

  private coderDefinition(): AgentDefinition<CoderState, CoderInput> {
    return {
      name: 'coder',
      state: () => ({ directory: '', engine: 'codex', model: null, skills: [], subAgents: new Map() }),
      loop: this.engines.loop((context: TurnStartContext<CoderState, CoderInput>): EngineTurnSettings => ({
        engine: context.input.engine,
        model: context.assembly.state.model,
        workingDirectory: context.input.task.workingDirectory,
        resumeId: context.input.task.engineSessionId ?? undefined,
        onSession: (id) => context.input.observer.onSession(id),
        skills: context.assembly.state.skills.map(({ name, directory }) => ({ name, directory })),
        correlation: { surface: 'coder', conversationId: context.input.task.conversationId },
        onActivity: (activity) => progressOf(activity) ? context.input.observer.onProgress(progressOf(activity)!) : undefined,
        onQuestion: (question, options) => context.input.observer.onQuestion(question, options),
      })),
      hooks: {
        onAgentRegister: [
          {
            name: 'coder 系统提示词',
            run: async ({ assembly }) => {
              assembly.state.directory = await seedAgentPackage('coder');
              assembly.instructions.push(...await readPrompts(assembly.state.directory));
              assembly.state.skills = await scanSkills(assembly.state.directory);
            },
          },
          {
            name: '子 Agent 装配',
            run: async ({ assembly }) => {
              for (const definition of await readSubAgents(assembly.state.directory)) {
                const instance = await registerAgent(this.subAgentDefinition(definition, assembly.state.skills));
                assembly.state.subAgents.set(definition.name, { description: definition.description, instance });
              }
            },
          },
          {
            name: 'Tools',
            run: ({ assembly }) => {
              const names = [...assembly.state.subAgents].map(([name, agent]) => `${name}：${agent.description}`);
              addTool(assembly, {
                name: 'run_sub_agent',
                description: `从 coder 所属的子 Agent 中选择执行者，传入子任务目标、约束和工作目录，返回子任务结果。可选子 Agent：\n${names.join('\n') || '（无）'}`,
                inputSchema: {
                  type: 'object',
                  properties: {
                    agent: { type: 'string', enum: [...assembly.state.subAgents.keys()], description: '子 Agent 名称。' },
                    goal: { type: 'string', description: '子任务目标。' },
                    constraints: { type: 'string', description: '子任务约束。' },
                    workingDirectory: { type: 'string', description: '子任务工作目录的绝对路径，须在本任务工作目录内。' },
                  },
                  required: ['agent', 'goal', 'workingDirectory'],
                  additionalProperties: false,
                },
                // Replaced per execution by onTurnStart, which knows the parent task and engine.
                execute: async () => { throw new Error('run_sub_agent is not bound to a task.'); },
              });
            },
          },
          {
            name: '执行引擎绑定',
            run: async ({ assembly }) => {
              const config = await readEngineConfig(assembly.state.directory);
              assembly.state.engine = config.engine;
              assembly.state.model = config.model;
            },
          },
        ],
        onTurnStart: [{
          name: '任务上下文',
          run: (context) => {
            const { task } = context.input;
            context.instructions += [
              '',
              `工作目录：${task.workingDirectory}`,
              `后台任务标识：${task.id}`,
              '完成后用最终回复提交任务回报：调查任务写结论与定位依据，修改任务写变更摘要与验证结果；失败时写明原因。',
              '如有产物，在回报末尾逐行写「产物：<绝对路径>」。',
            ].join('\n');
            context.messages.push({ role: 'user', content: taskMessage(task) });
            context.tools = context.tools.map((tool) => tool.name !== 'run_sub_agent' ? tool : {
              ...tool,
              execute: (input, { signal }) => this.runSubAgent(context, input, signal),
            });
          },
        }],
        beforeToolCall: [{
          name: '调用校验',
          run: (context) => {
            const { workingDirectory } = context.turn.input.task;
            if (context.call.name === 'run_sub_agent') {
              const issue = context.tool && toolInputIssues(context.call.input, context.tool.inputSchema)[0];
              if (issue) { context.reject(`工具参数 ${issue.path} 不符合 ${issue.rule}。`); return; }
              const directory = (context.call.input as { workingDirectory?: unknown }).workingDirectory;
              if (typeof directory !== 'string' || !isAbsolute(directory) || !insideDirectory(workingDirectory, directory)) context.reject(`子任务工作目录须为 ${workingDirectory} 内的绝对路径。`);
              return;
            }
            if (context.tool) return;
            const rejection = checkWorkingDirectory(context.call.input as EngineToolUse, workingDirectory);
            if (rejection) context.reject(rejection);
          },
        }],
        afterToolCall: [{
          name: '变更与验证',
          run: (context) => recordActivity(context.turn.input.task, context.call, context.message),
        }],
        onTurnEnd: [{
          name: '任务回报',
          run: ({ input, outcome }) => input.observer.onReport(parseReport(outcome.reply)),
        }],
      },
    };
  }

  private async runSubAgent(parent: TurnStartContext<CoderState, CoderInput>, input: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const child = parent.assembly.state.subAgents.get(String(input.agent));
    if (!child) throw new Error(`子 Agent ${String(input.agent)} 不存在。`);
    let conclusion = '';
    await child.instance.turn({
      report: (value) => { conclusion = value; },
      goal: String(input.goal ?? ''),
      constraints: String(input.constraints ?? ''),
      workingDirectory: String(input.workingDirectory),
      task: parent.input.task,
    }, {
      signal,
      onEvent: (event) => {
        if (event.type === 'tool-call') {
          void parent.input.observer.onProgress(`${String(input.agent)}：${event.call.name}`).catch(() => undefined);
        }
      },
    });
    return conclusion;
  }

  private subAgentDefinition(definition: SubAgentDefinition, packageSkills: SkillEntry[]): AgentDefinition<SubAgentState, SubTaskInput> {
    return {
      name: definition.name,
      state: () => ({ skills: [] }),
      loop: (turn, { input }) => {
        const models = definition.model;
        const model = gatewayModel(async () => this.gateway.publicModelCandidates(models ? [models] : await readChatModels()), {
          surface: 'coder', conversationId: input.task.conversationId,
        });
        return modelLoop(model)(turn, turn.context);
      },
      hooks: {
        onAgentRegister: [{
          name: '子 Agent 定义',
          run: ({ assembly }) => {
            assembly.instructions.push(definition.instructions);
            assembly.state.skills = packageSkills.filter((skill) => definition.skills.includes(skill.name));
            for (const name of FILE_TOOLS) {
              if (!definition.tools.includes(name)) continue;
              const tool = JSON.parse(AGENT_PACKAGE_DEFAULTS['chat-agent'][`tools/${name}.json`]) as ToolFile;
              addTool(assembly, { ...tool, execute: async () => { throw new Error('子任务工具尚未绑定工作目录。'); } });
            }
          },
        }],
        onTurnStart: [{
          name: '子任务上下文',
          run: (context) => {
            const { workingDirectory, task, goal, constraints } = context.input;
            context.instructions += `\n\n工作目录：${workingDirectory}\n所属 coder 任务：${task.id}`;
            for (const skill of context.assembly.state.skills) {
              context.instructions += `\n技能 ${skill.name}：${skill.description}（${skill.file}）`;
            }
            context.messages.push({ role: 'user', content: [`目标：${goal}`, constraints ? `约束：${constraints}` : ''].filter(Boolean).join('\n') });
            const executors = fileTools(() => workingDirectory);
            context.tools = context.tools.map((tool) => ({ ...tool, execute: executors[tool.name] }));
          },
        }],
        beforeToolCall: [{
          name: '调用校验',
          run: ({ call, tool, turn, reject }) => {
            const { workingDirectory } = turn.input;
            const value = call.input as Record<string, unknown>;
            const issue = tool && toolInputIssues(value, tool.inputSchema)[0];
            if (issue) { reject(`工具参数 ${issue.path} 不符合 ${issue.rule}。`); return; }
            const path = call.name === 'bash' ? value.cwd ?? workingDirectory : value.path;
            const skillFile = call.name === 'read' && turn.assembly.state.skills.some((skill) => skill.file === path);
            if (typeof path !== 'string' || !isAbsolute(path) || (!skillFile && !insideDirectory(workingDirectory, path))) {
              reject(`工具路径须位于 ${workingDirectory}。`);
            }
          },
        }],
        afterToolCall: [{
          name: '工具结果',
          run: ({ turn, call, message }) => recordActivity(turn.input.task, call, message),
        }],
        onTurnEnd: [{
          name: '子任务回报',
          run: ({ input, outcome }) => { input.report(outcome.reply); },
        }],
      },
    };
  }
}

// 变更与验证: each finished tool call is appended to the task directory's activity log.
async function recordActivity(task: CoderTask, call: { id: string; name: string }, message: ToolMessage): Promise<void> {
  await appendFile(join(task.directory, 'activity.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), id: call.id, tool: call.name, isError: message.isError, output: clip(message.content) })}\n`);
}

function clip(text: string, limit = 2000): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

async function readEngineConfig(directory: string): Promise<{ engine: EngineName; model: string | null }> {
  try {
    const value = JSON.parse(await readFile(join(directory, 'engine.json'), 'utf8')) as { engine?: unknown; model?: unknown };
    if (!ENGINE_NAMES.includes(value.engine as EngineName)) throw new Error(`${join(directory, 'engine.json')} 的 engine 须为 ${ENGINE_NAMES.join(' 或 ')}。`);
    return { engine: value.engine as EngineName, model: typeof value.model === 'string' && value.model.trim() ? value.model.trim() : null };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { engine: 'codex', model: null };
    throw error;
  }
}

function taskMessage(task: CoderTask): string {
  return [
    `任务：${task.title}`,
    '',
    task.requirement,
    task.constraints ? `\n约束：\n${task.constraints}` : '',
    task.engineSessionId ? '\n这是对同一任务的续办，在原有工作基础上继续。' : '',
  ].filter((line) => line !== '').join('\n');
}

export function parseReport(reply: string): CoderReport {
  const artifacts = new Set<string>();
  const lines = reply.split('\n').filter((line) => {
    const path = line.trim().match(ARTIFACT_LINE)?.[1].trim().replace(/^`(.*)`$/, '$1');
    if (!path || !isAbsolute(path)) return true;
    artifacts.add(path);
    return false;
  });
  return { summary: lines.join('\n').trim(), artifacts: [...artifacts] };
}

function progressOf(activity: EngineActivity): string | undefined {
  if (activity.phase === 'tool-started' && activity.summary) return activity.summary;
  if (activity.phase === 'plan') return activity.plan?.find((step) => step.status === 'in_progress')?.step;
  return undefined;
}
