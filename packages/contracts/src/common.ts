export type RunStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'waiting_for_input'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

export type NodeErrorPolicy = 'stop' | 'retry';

export type HealthResponse = {
  status: 'ok';
};

export type CommandExecutionStatus = 'queued' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled';

export type CreateCommandRequest = {
  command: string;
};

export type CommandExecutionEvent = {
  sequence: number;
  commandId: string;
  type: 'stdout' | 'stderr' | 'lifecycle';
  data: string;
  createdAt: string;
};

export type CommandExecutionView = {
  id: string;
  command: string;
  cwd: string;
  status: CommandExecutionStatus;
  pid: number | null;
  exitCode: number | null;
  signal: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type WorkspaceView = {
  id: string;
  slug: string;
  name: string;
};

export type WorkliteUpgradeView = {
  id: string;
  releaseHash: string;
  summary: string;
  phase: string;
  error: string | null;
  updatedAt: string;
  interruptionPolicy: 'cancel_active_work_without_resume';
};

export type WorkliteFixedNavigationTarget =
  | 'home'
  | 'chat'
  | 'skills'
  | 'mcp-servers'
  | 'model-providers'
  | 'logs'
  | 'agents'
  | 'settings-appearance'
  | 'settings-usage'
  | 'settings-audit-log';

// A Workflow editor target addresses one workflow by id, such as `/workflows/wf_...`.
export type WorkliteNavigationTarget = WorkliteFixedNavigationTarget | `/agents/${string}`;

export type WorkspaceSettingsView = {
  appearance: 'system' | 'light' | 'dark';
  updatedAt: string;
};

export type UpdateWorkspaceSettingsRequest = Partial<Pick<WorkspaceSettingsView, 'appearance'>>;

export type WorkliteScriptResult =
  | { type: 'resource'; resourceType: 'provider' | 'skill' | 'mcp-server' | 'workflow'; id: string; route: string }
  | { type: 'navigation'; target: WorkliteNavigationTarget; route: string }
  | { type: 'settings'; appearance: WorkspaceSettingsView['appearance'] }
  | { type: 'dispatch'; submissionId: string; route: string }
  | { type: 'snapshot' };

export type AuditEventView = {
  id: string;
  actor: string;
  action: string;
  resource: string;
  timestamp: string;
  metadata: string;
};

export type UsageRow = {
  model: string;
  tokens: number;
  runs: number;
  cost: number;
};
