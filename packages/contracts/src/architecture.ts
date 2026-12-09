/** The fixed members of every conversation; each maps to one Agent package. */
export const GROUP_AGENTS = { chat: 'Chat', coder: '代码助手', miniprogram: '小程序助手' } as const;
export type GroupAgentId = keyof typeof GROUP_AGENTS;
/** Members that run as coding Agents. They cannot mention other members. */
export type CoderAgentId = Exclude<GroupAgentId, 'chat'>;
export const CODER_AGENT_IDS = ['coder', 'miniprogram'] as const satisfies readonly CoderAgentId[];

export type ArchitectureSkill = { name: string; description: string };
export type SubAgentEngine = 'native' | 'codex' | 'claude';

export type ArchitectureTool = {
  name: string;
  description: string;
  parameters: Array<{ name: string; type?: string; description?: string; required: boolean }>;
};

type AgentPackageConfiguration = {
  directory: string;
  prompts: string[];
  skills: ArchitectureSkill[];
};

export type ArchitectureAgent = AgentPackageConfiguration & (
  | {
    id: 'chat-agent';
    name: string;
    models: string[];
    tools: ArchitectureTool[];
    mcpServers: Array<{ name: string; transport: 'http' | 'stdio' }>;
  }
  | { [Id in CoderAgentId]: {
    id: Id;
    name: string;
    subAgents: Array<{
      name: string;
      description: string;
      instructions: string;
      engine: SubAgentEngine;
      model: string | null;
      skills: ArchitectureSkill[];
      tools: string[];
    }>;
  } }[CoderAgentId]
);

export type ArchitectureConfiguration = {
  agents: ArchitectureAgent[];
};
