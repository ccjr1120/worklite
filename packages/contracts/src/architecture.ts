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
  | {
    id: 'coder';
    name: string;
    engine: 'codex' | 'claude';
    model: string | null;
    subAgents: Array<{
      name: string;
      description: string;
      instructions: string;
      engine: SubAgentEngine;
      model: string | null;
      skills: ArchitectureSkill[];
      tools: string[];
    }>;
  }
);

export type ArchitectureConfiguration = {
  agents: ArchitectureAgent[];
};
