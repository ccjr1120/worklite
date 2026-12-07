export const BACKGROUND_AGENTS = {
  coder: '代码助手',
  miniprogram: '小程序助手',
} as const;

export type BackgroundAgentId = keyof typeof BACKGROUND_AGENTS;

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
  | { [Id in BackgroundAgentId]: {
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
  } }[BackgroundAgentId]
);

export type ArchitectureConfiguration = {
  agents: ArchitectureAgent[];
};
