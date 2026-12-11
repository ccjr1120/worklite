import { makeOpsBrowserTools } from '../coder/ops-browser-tools';
import { Injectable } from '@nestjs/common';
import type { CoderAgentId } from '@worklite/contracts';
import { isAbsolute } from 'node:path';
import { addTool, agentLoop, registerAgent, type AgentDefinition, type TurnOptions } from '@worklite/agent-runtime';
import { toolInputIssues } from '@worklite/model-gateway';
import { toolTraceMounts, type RunTrace } from '../../infrastructure/run-recorder';
import { insideDirectory } from '../../infrastructure/working-directory';
import { readChatModels, readOpsBrowserSkill, readSubAgents, type SkillEntry, type SubAgentDefinition } from '../agent-packages/agent-packages';
import { FILE_TOOL_DEFINITIONS, FILE_TOOL_NAMES, fileTools } from '../agent-packages/file-tools';
import type { EngineToolUse } from '../engines/engine.types';
import { EnginesService } from '../engines/engines.service';
import { checkWorkingDirectory } from '../engines/tool-checks';
import { gatewayModel } from '../model-providers/gateway-model';
import { GatewayService } from '../model-providers/gateway.service';

type SubAgentTask = {
  goal: string;
  constraints: string;
  workingDirectory: string;
  parentTask: { agent: CoderAgentId; conversationId: string };
  /** Records this sub-Agent's steps under the step that launched it. */
  trace: RunTrace;
};

export type RegisteredSubAgent = {
  description: string;
  run(task: SubAgentTask, options: TurnOptions): Promise<string>;
};

type SubAgentInput = SubAgentTask & { report(conclusion: string): void };
type SubAgentState = { skills: SkillEntry[] };

@Injectable()
export class SubAgentsService {
  constructor(private readonly gateway: GatewayService, private readonly engines: EnginesService) {}

  /** Creates the child instances for one coding Agent registration. */
  async register(packageDirectory: string, packageSkills: readonly SkillEntry[], owner?: CoderAgentId): Promise<Map<string, RegisteredSubAgent>> {
    const agents = new Map<string, RegisteredSubAgent>();
    for (const definition of await readSubAgents(packageDirectory)) {
      if (owner === 'ops' && (definition.name !== 'cloud-viewer' || definition.engine !== 'native')) continue;
      const instance = await registerAgent(this.definition(definition, packageSkills, owner === 'ops' ? packageDirectory : undefined));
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
      onSession: () => {}, // A child starts its own session for each delegation.
      onActivity: (activity) => input.trace.engineActivity(activity),
      skills: assembly.state.skills.map(({ name, directory }) => ({ name, directory })),
      correlation: { surface: input.parentTask.agent, conversationId: input.parentTask.conversationId },
    }));

    return (turn, { input }) => {
      const adapter = input.trace.model(gatewayModel(async () => this.gateway.publicModelCandidates(model ? [model] : await readChatModels()), {
        surface: input.parentTask.agent, conversationId: input.parentTask.conversationId,
      }));
      return agentLoop(adapter)(turn, turn.context);
    };
  }

  private definition(definition: SubAgentDefinition, packageSkills: readonly SkillEntry[], browserPackage?: string): AgentDefinition<SubAgentState, SubAgentInput> {
    // Engine-driven loops report their own tool uses through onActivity; recording hooks here would count them twice.
    const trace = definition.engine === 'native' ? toolTraceMounts<SubAgentState, SubAgentInput>((input) => input.trace) : undefined;
    return {
      name: definition.name,
      state: () => ({ skills: [] }),
      loop: this.loop(definition),
      hooks: {
        onAgentRegister: [{
          name: '子 Agent 定义',
          run: async ({ assembly }) => {
            assembly.instructions.push(definition.instructions);
            assembly.state.skills = packageSkills.filter((skill) => definition.skills.includes(skill.name));
            if (browserPackage) {
              assembly.instructions.push(await readOpsBrowserSkill(browserPackage));
              if (definition.tools.includes('ego_browser')) {
                for (const tool of makeOpsBrowserTools(browserPackage)) addTool(assembly, tool);
              }
              return;
            }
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
            const { workingDirectory, goal, constraints } = context.input;
            if (!browserPackage) context.instructions += `\n\n工作目录：${workingDirectory}`;
            for (const skill of context.assembly.state.skills) {
              context.instructions += `\n技能 ${skill.name}：${skill.description}（${skill.file}）`;
            }
            context.messages.push({ role: 'user', content: [`目标：${goal}`, constraints ? `约束：${constraints}` : ''].filter(Boolean).join('\n') });
            if (browserPackage) return;
            const executors = fileTools(() => workingDirectory);
            context.tools = context.tools.map((tool) => ({ ...tool, execute: executors[tool.name] }));
          },
        }],
        beforeToolCall: [...(trace ? [trace.before] : []), {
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
            if (browserPackage && call.name === 'ego_browser') return;
            const path = call.name === 'bash' ? value.cwd ?? workingDirectory : value.path;
            const skillFile = call.name === 'read' && turn.assembly.state.skills.some((skill) => skill.file === path);
            if (typeof path !== 'string' || !isAbsolute(path) || (!skillFile && !insideDirectory(workingDirectory, path))) {
              reject(`工具路径须位于 ${workingDirectory}。`);
            }
          },
        }],
        afterToolCall: trace ? [trace.after] : [],
        onTurnEnd: [{
          name: '子任务回报',
          run: ({ input, outcome }) => input.report(outcome.reply),
        }],
      },
    };
  }
}
