DROP TABLE `plugin_wechat_conversations`;
--> statement-breakpoint
ALTER TABLE `plugins` DROP COLUMN `wechat_base_url`;
--> statement-breakpoint
ALTER TABLE `plugins` DROP COLUMN `wechat_token`;
--> statement-breakpoint
ALTER TABLE `plugins` DROP COLUMN `wechat_bot_id`;
--> statement-breakpoint
ALTER TABLE `plugins` DROP COLUMN `wechat_status`;
--> statement-breakpoint
ALTER TABLE `plugins` DROP COLUMN `wechat_qr_code`;
--> statement-breakpoint
ALTER TABLE `plugins` DROP COLUMN `wechat_qr_key`;
--> statement-breakpoint
ALTER TABLE `plugins` DROP COLUMN `wechat_cursor`;
--> statement-breakpoint
ALTER TABLE `plugins` DROP COLUMN `wechat_last_error`;
--> statement-breakpoint
CREATE TABLE `chat_submissions` (
  `id` text PRIMARY KEY NOT NULL,
  `workspace_id` text NOT NULL REFERENCES `workspaces`(`id`) ON DELETE CASCADE,
  `execution_id` text,
  `message` text NOT NULL,
  `target` text NOT NULL,
  `reference` text,
  `output_message_id` text,
  `delivery_fingerprint` text,
  `settled` integer DEFAULT 0 NOT NULL,
  `error` text,
  `created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
  `updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
