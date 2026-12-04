import { Injectable } from '@nestjs/common';
import { isAbsolute } from 'node:path';
import { addTool, modelLoop, registerAgent, type AgentDefinition, type TurnOptions } from '@worklite/agent-runtime';
import { toolInputIssues } from '@worklite/model-gateway';
import { recordTaskActivity } from '../../infrastructure/task-activity';
import { insideDirectory } from '../../infrastructure/working-directory';
import { readChatModels, readSubAgents, type SkillEntry, type SubAgentDefinition, type ToolFile } from '../agent-packages/agent-packages';
import { AGENT_PACKAGE_DEFAULTS } from '../agent-packages/defaults';
import { fileTools } from '../agent-packages/file-tools';
import { gatewayModel } from '../model-providers/gateway-model';
import { GatewayService } from '../model-providers/gateway.service';

type SubAgentTask = {
  goal: string;
  constraints: string;
  workingDirectory: string;
  parentTask: { id: string; conversationId: string; directory: string };
};

export type RegisteredSubAgent = {
  description: string;
  run(task: SubAgentTask, options: TurnOptions): Promise<string>;
};

type SubAgentInput = SubAgentTask & { report(conclusion: string): void };
type SubAgentState = { skills: SkillEntry[] };
const FILE_TOOLS = ['read', 'edit', 'write', 'bash'] as const;

@Injectable()
export class SubAgentsService {
  constructor(private readonly gateway: GatewayService) {}

  /** Creates the child instances for one coder registration. */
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

  private definition(definition: SubAgentDefinition, packageSkills: readonly SkillEntry[]): AgentDefinition<SubAgentState, SubAgentInput> {
    return {
      name: definition.name,
      state: () => ({ skills: [] }),
      loop: (turn, { input }) => {
        const models = definition.model;
        const model = gatewayModel(async () => this.gateway.publicModelCandidates(models ? [models] : await readChatModels()), {
          surface: 'coder', conversationId: input.parentTask.conversationId,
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
            const { workingDirectory, parentTask, goal, constraints } = context.input;
            context.instructions += `\n\n工作目录：${workingDirectory}\n所属 coder 任务：${parentTask.id}`;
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
          run: ({ turn, call, message }) => recordTaskActivity(turn.input.parentTask.directory, call, message),
        }],
        onTurnEnd: [{
          name: '子任务回报',
          run: ({ input, outcome }) => { input.report(outcome.reply); },
        }],
      },
    };
  }
}
