ALTER TABLE agent_tool_calls ADD COLUMN dispatch_receipt TEXT;
--> statement-breakpoint
DROP INDEX agent_history_legacy_idx;
