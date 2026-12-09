ALTER TABLE conversation_agent_cursors DROP COLUMN running;
--> statement-breakpoint
CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  trigger_message_id TEXT NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  finished_at INTEGER,
  error TEXT
);
--> statement-breakpoint
CREATE INDEX agent_runs_conversation_idx ON agent_runs (conversation_id, started_at);
--> statement-breakpoint
CREATE INDEX agent_runs_status_idx ON agent_runs (status);
--> statement-breakpoint
CREATE TABLE agent_run_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  parent_step_id TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  input TEXT,
  output TEXT,
  at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX agent_run_steps_sequence_idx ON agent_run_steps (run_id, sequence);
