CREATE TABLE chat_background_tasks (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL REFERENCES agent_executions(id) ON DELETE CASCADE,
  user_message_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  phase TEXT NOT NULL DEFAULT 'model',
  error_code TEXT,
  error TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  started_at INTEGER,
  finished_at INTEGER
);
--> statement-breakpoint
CREATE INDEX chat_background_tasks_execution_idx ON chat_background_tasks(execution_id, created_at);
--> statement-breakpoint
CREATE UNIQUE INDEX chat_background_tasks_active_idx ON chat_background_tasks(execution_id)
WHERE status IN ('queued', 'running', 'waiting_for_input');
