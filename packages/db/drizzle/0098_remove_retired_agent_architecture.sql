ALTER TABLE chat_channels ADD COLUMN wechat_context_token TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE chat_channels ADD COLUMN wechat_conversation_id TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE chat_channels ADD COLUMN wechat_delivered_sequence INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE chat_channels ADD COLUMN wechat_delivered_fragment INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
DROP TRIGGER agent_messages_delete;
--> statement-breakpoint
DROP TRIGGER agent_event_kind;
--> statement-breakpoint
DROP TRIGGER runtime_usage_materialize;
--> statement-breakpoint
DROP TABLE agent_capability_results;
--> statement-breakpoint
DROP TABLE agent_draft_revisions;
--> statement-breakpoint
DROP TABLE agent_execution_events;
--> statement-breakpoint
DROP TABLE agent_mcp_servers;
--> statement-breakpoint
DROP TABLE agent_pending_actions;
--> statement-breakpoint
DROP TABLE agent_runtime_events;
--> statement-breakpoint
DROP TABLE agent_runtime_interactions;
--> statement-breakpoint
DROP TABLE agent_skills;
--> statement-breakpoint
DROP TABLE agent_sub_sessions;
--> statement-breakpoint
DROP TABLE agent_tool_calls;
--> statement-breakpoint
DROP TABLE agent_versions;
--> statement-breakpoint
DROP TABLE artifacts;
--> statement-breakpoint
DROP TABLE audit_logs;
--> statement-breakpoint
DROP TABLE chat_attachments;
--> statement-breakpoint
DROP TABLE chat_bot_configurations;
--> statement-breakpoint
DROP TABLE chat_memories;
--> statement-breakpoint
DROP TABLE chat_submissions;
--> statement-breakpoint
DROP TABLE chat_task_progress;
--> statement-breakpoint
DROP TABLE coder_documents;
--> statement-breakpoint
DROP TABLE coder_group_events;
--> statement-breakpoint
DROP TABLE coder_group_repositories;
--> statement-breakpoint
DROP TABLE coder_memories;
--> statement-breakpoint
DROP TABLE coder_operations;
--> statement-breakpoint
DROP TABLE coder_pending_inputs;
--> statement-breakpoint
DROP TABLE coder_run_events;
--> statement-breakpoint
DROP TABLE home_board_assignments;
--> statement-breakpoint
DROP TABLE retired_workflow_artifact_files;
--> statement-breakpoint
DROP TABLE scheduled_agent_tasks;
--> statement-breakpoint
DROP TABLE skill_files;
--> statement-breakpoint
DROP TABLE stored_json_items;
--> statement-breakpoint
DROP TABLE wechat_draft_revisions;
--> statement-breakpoint
DROP TABLE wechat_events;
--> statement-breakpoint
DROP TABLE workflow_edit_revisions;
--> statement-breakpoint
DROP TABLE workflow_pending_actions;
--> statement-breakpoint
DROP TABLE workflow_run_events;
--> statement-breakpoint
DROP TABLE workflow_schedules;
--> statement-breakpoint
DROP TABLE agent_publications;
--> statement-breakpoint
DROP TABLE agent_runtime_runs;
--> statement-breakpoint
DROP TABLE coder_repositories;
--> statement-breakpoint
DROP TABLE external_chats;
--> statement-breakpoint
DROP TABLE home_board_categories;
--> statement-breakpoint
DROP TABLE mcp_servers;
--> statement-breakpoint
DROP TABLE skills;
--> statement-breakpoint
DROP TABLE wechat_publications;
--> statement-breakpoint
DROP TABLE workflow_drafts;
--> statement-breakpoint
DROP TABLE agent_runtime_sessions;
--> statement-breakpoint
DROP TABLE wechat_official_accounts;
--> statement-breakpoint
DROP TABLE workflow_node_runs;
--> statement-breakpoint
DROP TABLE agent_executions;
--> statement-breakpoint
DROP TABLE workflow_runs;
--> statement-breakpoint
DROP TABLE agents;
--> statement-breakpoint
DROP TABLE chat_conversation_sessions;
--> statement-breakpoint
DROP TABLE workflow_versions;
--> statement-breakpoint
DROP TABLE workflows;
--> statement-breakpoint
DROP TABLE coder_group_messages;
--> statement-breakpoint
DROP TABLE coder_task_attempts;
--> statement-breakpoint
DROP TABLE coder_runs;
--> statement-breakpoint
DROP TABLE coder_groups;
--> statement-breakpoint
DROP TABLE coder_versions;
--> statement-breakpoint
DROP TABLE coders;
