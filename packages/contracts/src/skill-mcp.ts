export const WORKLITE_PLATFORM_SKILL_NAME = 'worklite-platform';

// The legacy name remains reserved for immutable snapshots and persisted ID aliases.
export const WORKLITE_MODULE_SKILL_NAMES = [
  'worklite-agents',
  'worklite-artifacts',
  'worklite-workspace',
  'worklite-skills',
  'worklite-mcp-servers',
  'worklite-providers',
  'worklite-chat',
  'worklite-projects',
  'worklite-tasks',
  'worklite-diagnostics',
  'worklite-publishing',
  'worklite-deployment',
  'worklite-settings',
  'worklite-memory',
  'worklite-terminal',
] as const;

export const WORKLITE_PROTECTED_SKILL_NAMES: readonly string[] = [WORKLITE_PLATFORM_SKILL_NAME, ...WORKLITE_MODULE_SKILL_NAMES];

export type SkillRoot = 'agents' | 'platform';

export type SkillConflictView = {
  ignoredRoot: 'platform';
  ignoredPath: string;
  reason: string;
};

export type SkillView = {
  id: string;
  workspaceSlug: string;
  name: string;
  source: 'local';
  root: SkillRoot;
  rootPath: string;
  directory: string;
  version: string;
  validation: 'valid' | 'invalid' | 'pending';
  validationReason?: string;
  conflict?: SkillConflictView;
  description?: string;
  metadata?: Record<string, unknown>;
  files: Array<{
    path: string;
    content: string;
  }>;
  updatedAt: string;
};

export type SkillReferenceCleanup = {
  agentIds: string[];
  chatConfigurationRevisions: number[];
  workflowDrafts: Array<{ workflowId: string; nodeIds: string[] }>;
  agentTeamRoles: Array<{ coderId: string; role: string }>;
};

export type DeleteSkillResult = {
  deleted: string;
  directory: string;
  root: SkillRoot;
  directoryPath: string;
  cleaned: SkillReferenceCleanup;
};

export type McpServerView = {
  id: string;
  workspaceSlug: string;
  name: string;
  endpoint: string;
  connection: 'connected' | 'unreachable' | 'auth_failed' | 'unconfigured';
  connectionError: 'authentication' | 'unreachable' | 'unsupported_protocol' | 'malformed_response' | null;
  transport: 'Streamable HTTP';
  allowedTools: number;
  allowedToolNames: string[];
  version: string;
  updatedAt: string;
};

// Every place a workspace MCP server is referenced, reported when its deletion
// is rejected. Drafts and active executor role configuration are mutable and can be
// cleaned by a force deletion; published WorkflowVersions and captured
// TeamVersions are immutable history and are never rewritten; active Chat turn and
// legacy Agent references always block deletion until cleared by their owner.
export type McpServerReferenceReport = {
  agents: Array<{ agentId: string; agentName: string }>;
  activeChatTurns: boolean;
  workflowDrafts: Array<{ workflowId: string; workflowName: string; nodeIds: string[] }>;
  workflowVersions: Array<{ workflowId: string; workflowName: string; version: number; nodeIds: string[] }>;
  agentTeamRoles: Array<{ coderId: string; teamName: string; role: string; displayName: string | null }>;
  agentTeamVersions: Array<{ coderId: string; versionId: string; version: number; roles: string[] }>;
};

export type DeleteMcpServerResult = {
  deleted: string;
  force: boolean;
  cleaned: { workflowDrafts: number; agentTeamRoles: number };
};

export type CreateMcpServerRequest = {
  name: string;
  endpoint: string;
  authToken?: string;
  allowedTools?: string[];
};

export type UpdateMcpServerRequest = Partial<CreateMcpServerRequest>;

export type McpServerTestResult = {
  connection: 'connected' | 'unreachable' | 'auth_failed';
  tools: Array<{ name: string; description?: string }>;
  error?: 'authentication' | 'unreachable' | 'unsupported_protocol' | 'malformed_response';
};

export type CreateSkillRequest = {
  name: string;
  files: Array<{
    path: string;
    content: string;
  }>;
};

export type ImportSkillRequest = {
  name: string;
  files: Array<{
    path: string;
    content: string;
  }>;
};

export type ExecuteSkillScriptRequest = {
  scriptPath: string;
  arguments: string[];
};
