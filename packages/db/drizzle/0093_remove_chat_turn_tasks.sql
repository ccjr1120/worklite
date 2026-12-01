-- Chat turns are no longer background tasks; only dispatched Agent executions are.
DROP TABLE chat_background_tasks;
--> statement-breakpoint
ALTER TABLE agent_executions ADD COLUMN turn_user_message_id TEXT;
--> statement-breakpoint
CREATE TABLE chat_task_progress_next (
  execution_id TEXT PRIMARY KEY NOT NULL REFERENCES agent_executions(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  items TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO chat_task_progress_next (execution_id, workspace_id, items, updated_at)
SELECT execution_id, workspace_id, items, updated_at FROM chat_task_progress WHERE task_id = execution_id;
--> statement-breakpoint
DROP TABLE chat_task_progress;
--> statement-breakpoint
ALTER TABLE chat_task_progress_next RENAME TO chat_task_progress;
