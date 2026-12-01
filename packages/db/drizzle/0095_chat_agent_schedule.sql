ALTER TABLE scheduled_agent_tasks ADD COLUMN conversation_id TEXT REFERENCES chat_conversation_sessions(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE scheduled_agent_tasks ADD COLUMN project_directory TEXT;
--> statement-breakpoint
ALTER TABLE scheduled_agent_tasks ADD COLUMN on_completion TEXT NOT NULL DEFAULT 'follow_up';
