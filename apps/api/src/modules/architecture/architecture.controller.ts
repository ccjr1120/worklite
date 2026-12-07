import { Controller, Get, Header, InternalServerErrorException } from '@nestjs/common';
import { BACKGROUND_AGENTS, type BackgroundAgentId, type ArchitectureAgent, type ArchitectureConfiguration, type ArchitectureTool } from '@worklite/contracts';
import {
  agentPackageDirectory, readChatModels, readChatSkills, readSubAgents, readMcpConfig,
  readPrompts, readChatTools, scanSkills, type SkillEntry, type ToolFile,
} from '../agent-packages/agent-packages';
import { FILE_TOOL_NAMES } from '../agent-packages/file-tools';

@Controller('architecture')
export class ArchitectureController {
  @Get()
  @Header('Cache-Control', 'no-store')
  async configuration(): Promise<ArchitectureConfiguration> {
    try {
      const agents = await Promise.all([readChat(), ...Object.keys(BACKGROUND_AGENTS).map((id) => readBackgroundAgent(id as BackgroundAgentId))]);
      return { agents };
    } catch {
      throw new InternalServerErrorException('无法读取架构图配置，请检查 Agent 包目录中的配置文件。');
    }
  }
}

async function readChat(): Promise<Extract<ArchitectureAgent, { id: 'chat-agent' }>> {
  const directory = agentPackageDirectory('chat-agent');
  const [prompts, skills, models, tools, servers] = await Promise.all([
    readPrompts(directory, 'chat-agent'), readChatSkills(directory), readChatModels({ required: false }),
    readChatTools(directory, 'chat-agent'), readMcpConfig(directory),
  ]);
  return {
    id: 'chat-agent', name: 'Chat', directory, prompts, skills: skills.map(skillView), models,
    tools: tools.map(toolView),
    mcpServers: servers.map(({ name, transport }) => ({ name, transport })),
  };
}

async function readBackgroundAgent(id: BackgroundAgentId): Promise<Extract<ArchitectureAgent, { id: BackgroundAgentId }>> {
  const directory = agentPackageDirectory(id);
  const [prompts, skills, subAgents] = await Promise.all([
    readPrompts(directory, id), scanSkills(directory), readSubAgents(directory, id),
  ]);
  return {
    id, name: BACKGROUND_AGENTS[id], directory, prompts, skills: skills.map(skillView),
    subAgents: subAgents.map(({ name, description, instructions, engine, model, skills: assigned, tools }) => ({
      name, description, instructions, engine, model,
      skills: skills.filter((skill) => assigned.includes(skill.name)).map(skillView),
      tools: FILE_TOOL_NAMES.filter((tool) => tools.includes(tool)),
    })),
  };
}

const skillView = ({ name, description }: SkillEntry) => ({ name, description });

function toolView({ name, description, inputSchema }: ToolFile): ArchitectureTool {
  const required = Array.isArray(inputSchema.required) ? inputSchema.required : [];
  const properties = inputSchema.properties;
  const parameters = !properties || typeof properties !== 'object' || Array.isArray(properties) ? [] :
    Object.entries(properties).map(([name, value]) => {
      const schema = value as { type?: unknown; description?: unknown } | null;
      return {
        name, required: required.includes(name),
        ...(typeof schema?.type === 'string' ? { type: schema.type } : {}),
        ...(typeof schema?.description === 'string' ? { description: schema.description } : {}),
      };
    });
  return { name, description, parameters };
}
