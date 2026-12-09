DROP TABLE bg_tasks;
--> statement-breakpoint
ALTER TABLE conversation_messages ADD COLUMN author TEXT NOT NULL DEFAULT 'chat';
--> statement-breakpoint
ALTER TABLE conversation_model_messages RENAME TO conversation_model_messages_old;
--> statement-breakpoint
CREATE TABLE conversation_model_messages (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  message TEXT NOT NULL,
  PRIMARY KEY (conversation_id, agent, sequence)
);
--> statement-breakpoint
INSERT INTO conversation_model_messages (conversation_id, agent, sequence, message)
SELECT conversation_id, 'chat', sequence, message FROM conversation_model_messages_old;
--> statement-breakpoint
DROP TABLE conversation_model_messages_old;
--> statement-breakpoint
CREATE TABLE conversation_agent_cursors (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  last_sequence INTEGER NOT NULL DEFAULT 0,
  working_directory TEXT NOT NULL DEFAULT '',
  running INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, agent)
);
