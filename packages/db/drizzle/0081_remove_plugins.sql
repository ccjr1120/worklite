-- Preserve WeChat credentials and connection state.
CREATE TABLE chat_channels (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  wechat_bot_id TEXT NOT NULL DEFAULT '', wechat_bot_token TEXT,
  wechat_base_url TEXT NOT NULL DEFAULT '', wechat_allowed_user_id TEXT NOT NULL DEFAULT '',
  wechat_enabled INTEGER NOT NULL DEFAULT 0, wechat_status TEXT NOT NULL DEFAULT 'disconnected',
  wechat_last_error TEXT, wechat_sync_buf TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
--> statement-breakpoint
INSERT INTO chat_channels
SELECT 'wechat', workspace_id,
  wechat_bot_id, wechat_bot_token, wechat_base_url, wechat_allowed_user_id,
  wechat_enabled, wechat_status, wechat_last_error, wechat_sync_buf, updated_at
FROM plugins WHERE id = 'wechat-bot';
--> statement-breakpoint
DROP TABLE plugins;
--> statement-breakpoint
-- Preserve the retired Agent's conversations as history; it is no longer executable or seeded.
UPDATE agent_executions
SET status = 'failed', pending_question = NULL,
  error = 'Codex CLI Chat has been removed. Start a new execution with a Codex Agent.',
  updated_at = unixepoch() * 1000
WHERE agent_id = 'agt_codex_cli_chat' AND status IN ('running', 'waiting_for_input');
