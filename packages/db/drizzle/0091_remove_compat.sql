-- Retired features: Chat project tasks, Chat per-command Shell authorization, the update_plan
-- tool, Skill ID aliases, the API-side provider table and the one-time Agent file import.
DROP TABLE chat_codex_operations;
--> statement-breakpoint
DROP TABLE chat_project_task_subscriptions;
--> statement-breakpoint
DROP TABLE chat_codex_tasks;
--> statement-breakpoint
DELETE FROM stored_json_items WHERE kind = 'activity';
--> statement-breakpoint
ALTER TABLE chat_attachments DROP COLUMN project_task_id;
--> statement-breakpoint
ALTER TABLE agent_executions DROP COLUMN execution_authorization;
--> statement-breakpoint
ALTER TABLE agent_executions DROP COLUMN plan;
--> statement-breakpoint
ALTER TABLE agent_tool_calls DROP COLUMN shell;
--> statement-breakpoint
ALTER TABLE chat_bot_configurations DROP COLUMN runtime;
--> statement-breakpoint
DROP TABLE skill_id_aliases;
--> statement-breakpoint
DROP TABLE model_providers;
--> statement-breakpoint
DROP TABLE agent_file_catalog_migrations;
--> statement-breakpoint
DELETE FROM agent_skills WHERE agent_id = 'agt_system_helper_chat';
--> statement-breakpoint
DELETE FROM agent_mcp_servers WHERE agent_id = 'agt_system_helper_chat';
