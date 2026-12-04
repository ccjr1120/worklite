CREATE TABLE conversations (
  id TEXT PRIMARY KEY NOT NULL,
  channel TEXT NOT NULL,
  title TEXT DEFAULT '' NOT NULL,
  created_at INTEGER DEFAULT (unixepoch() * 1000) NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX conversations_updated_idx ON conversations (updated_at);
--> statement-breakpoint
CREATE TABLE conversation_messages (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX conversation_messages_sequence_idx ON conversation_messages (conversation_id, sequence);
--> statement-breakpoint
CREATE TABLE conversation_model_messages (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  message TEXT NOT NULL,
  PRIMARY KEY (conversation_id, sequence)
);
--> statement-breakpoint
CREATE TABLE bg_tasks (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  title TEXT NOT NULL,
  requirement TEXT NOT NULL,
  constraints TEXT DEFAULT '' NOT NULL,
  working_directory TEXT NOT NULL,
  directory TEXT NOT NULL,
  status TEXT DEFAULT 'pending' NOT NULL,
  progress TEXT DEFAULT '' NOT NULL,
  result TEXT,
  error TEXT,
  engine TEXT,
  engine_session_id TEXT,
  created_at INTEGER DEFAULT (unixepoch() * 1000) NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX bg_tasks_conversation_idx ON bg_tasks (conversation_id);
