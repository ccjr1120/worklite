CREATE TABLE chat_conversation_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL DEFAULT 'web',
  state TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  terminated_at INTEGER
);
--> statement-breakpoint
INSERT INTO chat_conversation_sessions (id, workspace_id, created_at)
SELECT id, workspace_id, created_at FROM agent_executions WHERE agent_id = 'agt_system_helper_chat';
--> statement-breakpoint
ALTER TABLE agent_executions ADD COLUMN conversation_id TEXT REFERENCES chat_conversation_sessions(id);
--> statement-breakpoint
UPDATE agent_executions SET conversation_id = id WHERE agent_id = 'agt_system_helper_chat';
--> statement-breakpoint
UPDATE agent_executions SET conversation_id = (
  SELECT json_extract(metadata, '$.conversationId') FROM audit_logs
  WHERE action = 'chat_agent.dispatched' AND resource = agent_executions.id
    AND workspace_id = agent_executions.workspace_id
    AND json_extract(metadata, '$.conversationId') IN (SELECT id FROM chat_conversation_sessions)
  ORDER BY created_at DESC LIMIT 1
) WHERE agent_id <> 'agt_system_helper_chat';
--> statement-breakpoint
CREATE INDEX agent_executions_conversation_idx ON agent_executions(conversation_id);
--> statement-breakpoint
ALTER TABLE agent_executions ADD COLUMN definition_snapshot TEXT;
--> statement-breakpoint
UPDATE chat_conversation_sessions SET instance_id = 'wechat'
WHERE id IN (SELECT execution_id FROM external_chats WHERE channel = 'wechat');
