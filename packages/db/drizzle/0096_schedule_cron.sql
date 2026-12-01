ALTER TABLE scheduled_agent_tasks ADD COLUMN schedule_cron TEXT;
--> statement-breakpoint
ALTER TABLE scheduled_agent_tasks ADD COLUMN schedule_timezone TEXT;
