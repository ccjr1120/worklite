/** The fixed members of every conversation; each maps to one Agent package. */
export const GROUP_AGENTS = { chat: 'Chat', coder: '代码助手', miniprogram: '小程序助手', ops: '运维助手', books: '读书导演' } as const;
export type GroupAgentId = keyof typeof GROUP_AGENTS;
/** Members that run as coding Agents. They cannot mention other members. */
export type CoderAgentId = Exclude<GroupAgentId, 'chat'>;
/** Everyone shown in the group. Fast Router only dispatches messages without an @; it runs no turn and cannot be mentioned. */
export const GROUP_MEMBERS = { ...GROUP_AGENTS, router: 'Fast Router' } as const;
export type GroupMemberId = keyof typeof GROUP_MEMBERS;
export const CODER_AGENT_IDS = ['coder', 'miniprogram', 'ops', 'books'] as const satisfies readonly CoderAgentId[];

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
