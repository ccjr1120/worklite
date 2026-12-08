import { Injectable } from '@nestjs/common';
import type { BackgroundAgentId } from '@worklite/contracts';
import { isAbsolute } from 'node:path';
import { addTool, agentLoop, registerAgent, type AgentDefinition, type TurnOptions } from '@worklite/agent-runtime';
import { toolInputIssues } from '@worklite/model-gateway';
import { recordTaskActivity, recordTaskMessage, recordTaskModelMessages, recordTaskStep } from '../../infrastructure/task-activity';
import { insideDirectory } from '../../infrastructure/working-directory';
import { readChatModels, readSubAgents, type SkillEntry, type SubAgentDefinition } from '../agent-packages/agent-packages';
import { FILE_TOOL_DEFINITIONS, FILE_TOOL_NAMES, fileTools } from '../agent-packages/file-tools';
import { findFiles, findTool, grepFiles, grepTool } from '../agent-packages/file-search';
import type { EngineToolUse } from '../engines/engine.types';
import { EnginesService } from '../engines/engines.service';
import { checkWorkingDirectory } from '../engines/tool-checks';
import { gatewayModel } from '../model-providers/gateway-model';
import { GatewayService } from '../model-providers/gateway.service';

type SubAgentTask = {
  goal: string;
  constraints: string;
  workingDirectory: string;
  parentTask: { agent: BackgroundAgentId; id: string; conversationId: string; directory: string; readOnly?: boolean };
  onProgress(tool: string): Promise<void>;
  onQuestion(question: string, options?: string[]): Promise<string | undefined>;
};

export type RegisteredSubAgent = {
  description: string;
  run(task: SubAgentTask, options: TurnOptions): Promise<string>;
};

type SubAgentInput = SubAgentTask & { lastEngineMessage?: string; report(conclusion: string): void };
type SubAgentState = { skills: SkillEntry[] };

@Injectable()
export class SubAgentsService {
  constructor(private readonly gateway: GatewayService, private readonly engines: EnginesService) {}

  /** Creates the child instances for one background Agent registration. */
  async register(packageDirectory: string, packageSkills: readonly SkillEntry[]): Promise<Map<string, RegisteredSubAgent>> {
    const agents = new Map<string, RegisteredSubAgent>();
    for (const definition of await readSubAgents(packageDirectory)) {
      const instance = await registerAgent(this.definition(definition, packageSkills));
      agents.set(definition.name, {
        description: definition.description,
        async run(task, options) {
          let conclusion = '';
          await instance.turn({ ...task, report: (value) => { conclusion = value; } }, options);
          return conclusion;
        },
      });
    }
    return agents;
  }

  private loop({ engine, model }: SubAgentDefinition): AgentDefinition<SubAgentState, SubAgentInput>['loop'] {
    if (engine !== 'native') return this.engines.loop(({ input, assembly }) => ({
      engine,
      model,
      workingDirectory: input.workingDirectory,
      readOnly: input.parentTask.readOnly,
      onSession: () => {}, // A child starts its own session for each delegation.
      skills: assembly.state.skills.map(({ name, directory }) => ({ name, directory })),
      correlation: { surface: input.parentTask.agent, conversationId: input.parentTask.conversationId },
      onActivity: async (activity) => {
        const directory = input.parentTask.directory;
        if (activity.phase === 'tool-started' && activity.tool) {
          if (activity.itemId) await recordTaskStep(directory, { id: activity.itemId, name: activity.tool, input: activity.input ?? activity.summary });
          await input.onProgress(activity.tool);
        }
        if (activity.phase === 'message' && activity.text) {
          await recordTaskMessage(directory, activity.text);
          input.lastEngineMessage = activity.text;
        }
      },
      onQuestion: (question, options) => input.onQuestion(question, options),
    }));

    return (turn, { input }) => {
      const adapter = gatewayModel(async () => this.gateway.publicModelCandidates(model ? [model] : await readChatModels()), {
        surface: input.parentTask.agent, conversationId: input.parentTask.conversationId,
      });
      return agentLoop(recordTaskModelMessages(adapter, input.parentTask.directory))(turn, turn.context);
    };
  }

  private definition(definition: SubAgentDefinition, packageSkills: readonly SkillEntry[]): AgentDefinition<SubAgentState, SubAgentInput> {
    return {
      name: definition.name,
      state: () => ({ skills: [] }),
      loop: this.loop(definition),
      hooks: {
        onAgentRegister: [{
          name: '子 Agent 定义',
          run: ({ assembly }) => {
            assembly.instructions.push(definition.instructions);
            assembly.state.skills = packageSkills.filter((skill) => definition.skills.includes(skill.name));
            for (const name of FILE_TOOL_NAMES) {
              if (!definition.tools.includes(name)) continue;
              const tool = FILE_TOOL_DEFINITIONS[name];
              addTool(assembly, { ...tool, execute: async () => { throw new Error('子任务工具尚未绑定工作目录。'); } });
            }
          },
        }],
        onTurnStart: [{
          name: '子任务上下文',
          run: (context) => {
            const { workingDirectory, parentTask, goal, constraints } = context.input;
            context.instructions += `\n\n工作目录：${workingDirectory}\n所属后台任务：${parentTask.id}`;
            for (const skill of context.assembly.state.skills) {
              context.instructions += `\n技能 ${skill.name}：${skill.description}（${skill.file}）`;
            }
            context.messages.push({ role: 'user', content: [`目标：${goal}`, constraints ? `约束：${constraints}` : ''].filter(Boolean).join('\n') });
            const executors = fileTools(() => workingDirectory);
            if (parentTask.readOnly) {
              context.tools = [
                { ...FILE_TOOL_DEFINITIONS.read, execute: executors.read },
                { ...findTool, execute: (input, { signal }) => findFiles(input, signal, workingDirectory) },
                { ...grepTool, execute: (input, { signal }) => grepFiles(input, signal, workingDirectory) },
              ];
            } else {
              context.tools = context.tools.map((tool) => ({ ...tool, execute: executors[tool.name] }));
            }
          },
        }],
        beforeToolCall: [{
          name: '记录工具开始',
          run: ({ turn, call, tool }) => {
            if (tool) return recordTaskStep(turn.input.parentTask.directory, call);
          },
        }, {
          name: '调用校验',
          run: ({ call, tool, turn, reject }) => {
            const { workingDirectory } = turn.input;
            if (!tool) {
              const rejection = checkWorkingDirectory(call.input as EngineToolUse, workingDirectory);
              if (rejection) reject(rejection);
              return;
            }
            const value = call.input as Record<string, unknown>;
            const issue = toolInputIssues(value, tool.inputSchema)[0];
            if (issue) { reject(`工具参数 ${issue.path} 不符合 ${issue.rule}。`); return; }
            if (turn.input.parentTask.readOnly && (call.name === 'find' || call.name === 'grep')) return;
            const path = call.name === 'bash' ? value.cwd ?? workingDirectory : value.path;
            const skillFile = call.name === 'read' && turn.assembly.state.skills.some((skill) => skill.file === path);
            if (typeof path !== 'string' || !isAbsolute(path) || (!skillFile && !insideDirectory(workingDirectory, path))) {
              reject(`工具路径须位于 ${workingDirectory}。`);
            }
          },
        }],
        afterToolCall: [{
          name: '工具结果',
          run: ({ turn, call, message }) => recordTaskActivity(turn.input.parentTask.directory, call, message),
        }],
        onTurnEnd: [{
          name: '子任务回报',
          run: async ({ input, outcome }) => {
            if (definition.engine !== 'native' && input.lastEngineMessage !== outcome.reply) {
              await recordTaskMessage(input.parentTask.directory, outcome.reply);
            }
            input.report(outcome.reply);
          },
        }],
      },
    };
  }
}
