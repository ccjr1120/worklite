-- Retire the external adapter; execution messages remain independent of its routes.
DROP TABLE feishu_deliveries;
--> statement-breakpoint
DROP TABLE feishu_events;
--> statement-breakpoint
DROP TABLE feishu_registrations;
--> statement-breakpoint
DELETE FROM external_chats WHERE channel = 'feishu';
--> statement-breakpoint
DELETE FROM chat_channels WHERE id = 'feishu';
--> statement-breakpoint
ALTER TABLE chat_channels DROP COLUMN feishu_app_id;
--> statement-breakpoint
ALTER TABLE chat_channels DROP COLUMN feishu_app_secret;
--> statement-breakpoint
ALTER TABLE chat_channels DROP COLUMN feishu_allowed_user_id;
--> statement-breakpoint
ALTER TABLE chat_channels DROP COLUMN feishu_enabled;
--> statement-breakpoint
ALTER TABLE chat_channels DROP COLUMN feishu_status;
--> statement-breakpoint
ALTER TABLE chat_channels DROP COLUMN feishu_last_error;
--> statement-breakpoint
ALTER TABLE chat_submissions DROP COLUMN rendered_card;
--> statement-breakpoint
ALTER TABLE chat_submissions DROP COLUMN rendered_task_cards;
