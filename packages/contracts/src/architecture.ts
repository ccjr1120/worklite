export type ArchitectureSkill = { name: string; description: string };

export type ArchitectureTool = {
  name: string;
  description: string;
  parameters: Array<{ name: string; type?: string; description?: string; required: boolean }>;
};

type ArchitectureAgent = {
  directory: string;
  prompts: string[];
  skills: ArchitectureSkill[];
};

export type ArchitectureConfiguration = {
  chat: ArchitectureAgent & {
    models: string[];
    tools: ArchitectureTool[];
    mcpServers: Array<{ name: string; transport: 'http' | 'stdio' }>;
  };
  coder: ArchitectureAgent & {
    engine: 'codex' | 'claude';
    model: string | null;
    subAgents: Array<{
      name: string;
      description: string;
      instructions: string;
      model: string | null;
      skills: ArchitectureSkill[];
      tools: string[];
    }>;
  };
};
