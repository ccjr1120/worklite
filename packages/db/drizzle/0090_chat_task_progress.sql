CREATE TABLE chat_task_progress (
  task_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL REFERENCES agent_executions(id) ON DELETE CASCADE,
  items TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
-- The transcript preserves structured reports after old live events are compacted
-- or pruned. Read both historical inline arrays and incremental display storage.
WITH messages AS (
  SELECT conversation.id AS conversation_id, conversation.workspace_id, stored.value
  FROM agent_executions conversation
  JOIN stored_json_items stored ON stored.owner_id = conversation.id AND stored.kind = 'display'
  WHERE conversation.agent_id = 'agt_system_helper_chat' AND conversation.display_messages = '[]'
    AND json_extract(stored.value, '$.agentMessage.format') = 'progress'
  UNION ALL
  SELECT conversation.id, conversation.workspace_id, message.value
  FROM agent_executions conversation, json_each(conversation.display_messages) message
  WHERE conversation.agent_id = 'agt_system_helper_chat'
    AND json_extract(message.value, '$.agentMessage.format') = 'progress'
), reports AS (
  SELECT source.workspace_id, source.id AS execution_id,
    coalesce(job.id, source.id) AS task_id,
    cast(round(unixepoch(json_extract(message.value, '$.createdAt'), 'subsec') * 1000) AS integer) AS created_at,
    json_extract(message.value, '$.agentMessage.seq') AS sequence,
    cast(item.key AS integer) AS position, item.value AS item
  FROM messages message
  JOIN agent_executions source ON source.id = json_extract(message.value, '$.agentMessage.executionId')
    AND source.workspace_id = message.workspace_id
  LEFT JOIN chat_background_tasks job ON job.id = json_extract(message.value, '$.agentMessage.backgroundTaskId')
    AND job.execution_id = source.id AND job.workspace_id = source.workspace_id
  JOIN json_each(message.value, '$.agentMessage.payload.items') item
  WHERE unixepoch(json_extract(message.value, '$.createdAt')) IS NOT NULL
    AND (job.id IS NOT NULL OR (source.id <> message.conversation_id AND EXISTS (
      SELECT 1 FROM audit_logs binding WHERE binding.workspace_id = source.workspace_id
        AND binding.action = 'chat_agent.dispatched' AND binding.resource = source.id
    )))
), latest AS (
  SELECT *, row_number() OVER (PARTITION BY task_id, json_extract(item, '$.kind'), json_extract(item, '$.id')
    ORDER BY created_at DESC, sequence DESC, position DESC) AS version
  FROM reports
), ranked AS (
  SELECT *, row_number() OVER (PARTITION BY task_id ORDER BY created_at DESC, sequence DESC, position DESC) AS recency
  FROM latest WHERE version = 1
)
INSERT INTO chat_task_progress (task_id, workspace_id, execution_id, items, updated_at)
SELECT task_id, workspace_id, execution_id, json_group_array(json(item) ORDER BY recency DESC), max(created_at)
FROM ranked WHERE recency <= 100
GROUP BY task_id, workspace_id, execution_id;
