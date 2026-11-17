import { CHAT_ROLE_PROMPT } from './chat-rules';
import { migrateCodexProviders } from './migrate-codex-providers';
import { migrateNativeChat } from './migrate-native-chat';
import { migrateCodersToAgents } from './migrate-coders-to-agents';
import { platformFailure, platformContractHash } from './platform-failure';
import { migrateWorkflowsToAgents } from './migrate-workflows-to-agents';
import { existsSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, resolve } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { insertAgentToolResults } from './agent-model-messages';
import { applyWalSizeLimit, databaseMaintenanceSettings } from './maintenance';
import { installStoredArrayStorage } from './stored-arrays';
import { unpackJson } from './packed-json';
import * as schema from './schema';
import type { StoredAgentModelMessage } from './schema';

const CHAT_PROMPT = CHAT_ROLE_PROMPT;
export { platformSkillPackageFiles } from './platform-skills';

export function createDb(filePath: string) {
  const path = filePath === ':memory:' ? filePath : (isAbsolute(filePath) ? filePath : resolve(process.cwd(), filePath));
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const client = new BetterSqlite3(path);
  // WAL keeps readers off the writer's lock; rollback mode made every read wait behind
  // the continuous event-stream writes. busy_timeout turns lock contention into a wait
  // instead of an immediate SQLITE_BUSY error.
  if ((client.pragma('page_count', { simple: true }) as number) === 0) client.pragma('auto_vacuum = INCREMENTAL');
  client.pragma('journal_mode = WAL');
  client.pragma('busy_timeout = 5000');
  client.pragma('foreign_keys = ON');
  applyWalSizeLimit(client, databaseMaintenanceSettings());
  client.function('worklite_unpack_json', (value: string | null) => value?.startsWith('worklite:z1:') ? JSON.stringify(unpackJson(value)) : value);
  client.function('worklite_runtime_kind', (value: string | null) => value ? unpackJson<{ agent?: { runtime?: { kind?: string } } }>(value).agent?.runtime?.kind ?? null : null);
  return drizzle(client, { schema });
}

export type Database = ReturnType<typeof createDb>;

type RestartAgentToolCall = {
  tool_name: string;
  mcp_server_id: string | null;
  mcp_tool_name: string | null;
};

function restartModelToolName(call: RestartAgentToolCall): string {
  if (call.tool_name === 'builtin') return call.mcp_tool_name ?? 'builtin';
  if (call.tool_name === 'mcp' && call.mcp_server_id && call.mcp_tool_name) return `mcp_${call.mcp_server_id}_${call.mcp_tool_name}`;
  if (call.tool_name === 'skill_script') return call.mcp_tool_name ?? 'skill_script';
  return call.tool_name;
}

export async function initializeDatabase(db: Database): Promise<void> {
  const migrationsFolder = [
    resolve(process.cwd(), 'packages/db/drizzle'),
    resolve(process.cwd(), '../../packages/db/drizzle'),
  ].find((candidate) => existsSync(candidate));
  if (!migrationsFolder) throw new Error('Drizzle migrations folder could not be located.');
  migrate(db, { migrationsFolder });
  installStoredArrayStorage(db.$client);
  migrateNativeChat(db.$client);
  // Retention and vacuum run on a separate connection in the maintenance worker.

  const workflowRows = db.$client.prepare('SELECT id, workspace_id FROM workflows').all() as Array<{ id: string; workspace_id: string }>;
  const workflowVersionQuery = db.$client.prepare(`
    SELECT id, nodes, definition, schema_version
    FROM workflow_versions
    WHERE workflow_id = ?
    ORDER BY published ASC, version DESC
    LIMIT 1
  `);
  const draftInsert = db.$client.prepare(`
    INSERT OR IGNORE INTO workflow_drafts (id, workspace_id, workflow_id, current_revision_id, definition)
    VALUES (?, ?, ?, ?, ?)
  `);
  const revisionInsert = db.$client.prepare(`
    INSERT OR IGNORE INTO workflow_edit_revisions (id, workspace_id, workflow_id, draft_id, parent_revision_id, source, source_instruction, operations, snapshot)
    VALUES (?, ?, ?, ?, NULL, 'migration', 'Imported from the legacy workflow version snapshot.', '[]', ?)
  `);
  const versionDefinitionUpdate = db.$client.prepare('UPDATE workflow_versions SET definition = COALESCE(definition, ?), published_at = CASE WHEN published = 1 AND published_at IS NULL THEN created_at ELSE published_at END WHERE id = ?');
  for (const workflow of workflowRows) {
    const draftId = `wfd_${workflow.id}`;
    const revisionId = `wfr_migration_${workflow.id}`;
    const existingDraft = db.$client.prepare('SELECT id FROM workflow_drafts WHERE workflow_id = ? LIMIT 1').get(workflow.id) as { id: string } | undefined;
    if (existingDraft) continue;
    const version = workflowVersionQuery.get(workflow.id) as { id: string; nodes: string; definition: string | null; schema_version: number } | undefined;
    let definition = schema.emptyWorkflowDefinition;
    if (version?.definition) {
      try {
        definition = JSON.parse(version.definition) as typeof definition;
      } catch {
        definition = schema.emptyWorkflowDefinition;
      }
    } else if (version?.nodes) {
      try {
        definition = { ...schema.emptyWorkflowDefinition, schemaVersion: version.schema_version, nodes: JSON.parse(version.nodes) as schema.StoredWorkflowNode[] };
      } catch {
        definition = schema.emptyWorkflowDefinition;
      }
    }
    if (version) versionDefinitionUpdate.run(JSON.stringify(definition), version.id);
    draftInsert.run(draftId, workflow.workspace_id, workflow.id, revisionId, JSON.stringify(definition));
    revisionInsert.run(revisionId, workflow.workspace_id, workflow.id, draftId, JSON.stringify(definition));
  }

  if (process.env.WORKLITE_PREFLIGHT !== '1') { migrateCodersToAgents(db.$client); migrateWorkflowsToAgents(db.$client); }

  const retiredShellQuestions = db.$client.prepare(`
    SELECT e.id, e.workspace_id, CASE WHEN e.model_messages <> '[]' THEN e.model_messages ELSE coalesce((SELECT json_group_array(json(value)) FROM (SELECT value FROM stored_json_items WHERE owner_id = e.id AND kind = 'model' ORDER BY position)), '[]') END AS model_messages, c.id AS call_id, c.tool_call_id
    FROM agent_executions e
    JOIN agent_tool_calls c ON c.id = json_extract(e.pending_question, '$.shellCallId') AND c.execution_id = e.id
    WHERE e.agent_id = 'agt_system_helper_chat' AND e.status = 'waiting_for_input'
      AND json_extract(e.pending_question, '$.commands') = 1
      AND c.tool_name = 'builtin' AND c.mcp_tool_name = 'bash' AND c.status = 'running'
      AND c.command_execution_id IS NULL AND c.result_appended = 0
      AND json_extract(c.shell, '$.state') = 'awaiting_authorization'
  `).all() as Array<{ id: string; workspace_id: string; model_messages: string; call_id: string; tool_call_id: string }>;
  for (const execution of retiredShellQuestions) {
    const output = '逐条命令授权提问已失效，本轮已取消；该命令未执行。';
    const modelMessages = [...JSON.parse(execution.model_messages), { role: 'tool', content: [{ type: 'tool-result', toolCallId: execution.tool_call_id, toolName: 'bash', output: { type: 'error-text', value: output } }] }];
    db.$client.transaction(() => {
      const now = Date.now();
      db.$client.prepare(`UPDATE agent_tool_calls SET status = 'cancelled', shell = json_set(shell, '$.state', 'settled'), output = ?, result_appended = 1, finished_at = ? WHERE id = ?`).run(output, now, execution.call_id);
      db.$client.prepare(`UPDATE agent_executions SET status = 'cancelled', pending_question = NULL, execution_authorization = NULL, model_messages = ?, error = NULL, error_code = NULL, updated_at = ? WHERE id = ?`).run(JSON.stringify(modelMessages), now, execution.id);
      db.insert(schema.auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId: execution.workspace_id, action: 'chat_execution.question_retired', resource: execution.id, metadata: { agentId: 'agt_system_helper_chat', executionId: execution.id, toolCallId: execution.call_id, commandExecutionId: null, commandStarted: false } }).run();
    })();
  }

  // Chat delivery questions suspend a live native runner. Once that process is gone,
  // route them through normal interrupted-tool recovery; never leave an unanswerable job.
  db.$client.exec(`
    UPDATE agent_executions SET status = 'running', pending_question = NULL
    WHERE agent_id = 'agt_system_helper_chat' AND status = 'waiting_for_input'
      AND json_extract(pending_question, '$.chatMessageExecutionId') = id
      AND id IN (SELECT execution_id FROM chat_background_tasks WHERE status = 'waiting_for_input');
  `);

  const staleExecutions = db.$client.prepare(`
    SELECT id, workspace_id, agent_id, CASE WHEN model_messages <> '[]' THEN model_messages ELSE coalesce((SELECT json_group_array(json(value)) FROM (SELECT value FROM stored_json_items WHERE owner_id = agent_executions.id AND kind = 'model' ORDER BY position)), '[]') END AS model_messages,
      EXISTS (SELECT 1 FROM agent_sub_sessions WHERE agent_sub_sessions.execution_id = agent_executions.id) AS has_sub_session
    FROM agent_executions
    WHERE status = 'running'
  `).all() as Array<{ id: string; workspace_id: string; agent_id: string; model_messages: string; has_sub_session: number }>;
  const staleToolCalls = staleExecutions.length > 0
    ? db.$client.prepare(`
        SELECT id, workspace_id, execution_id, tool_call_id, tool_name, mcp_server_id, mcp_tool_name, shell, skill_id, script_path, command_execution_id, package_files
        FROM agent_tool_calls
        WHERE status = 'running' AND result_appended = 0 AND execution_id IN (SELECT id FROM agent_executions WHERE status = 'running')
        ORDER BY rowid
      `).all() as Array<{ id: string; workspace_id: string; execution_id: string; tool_call_id: string; tool_name: string; mcp_server_id: string | null; mcp_tool_name: string | null; shell: unknown; skill_id: string | null; script_path: string | null; command_execution_id: string | null; package_files: string }>
    : [];
  const restartResults = new Map<string, StoredAgentModelMessage[]>();
  for (const execution of staleExecutions) {
    const modelMessages = JSON.parse(execution.model_messages) as StoredAgentModelMessage[];
    const calls = staleToolCalls.filter((call) => call.execution_id === execution.id);
    const closures = calls
      .filter((call) => call.shell === null && !(call.tool_name === 'builtin' && call.mcp_tool_name === 'project_task'))
      .filter((call) => !modelMessages.some((message) => message?.role === 'tool' && message.content.some((result) => result.toolCallId === call.tool_call_id)))
      .map((call) => ({
        type: 'tool-result' as const,
        toolCallId: call.tool_call_id,
        toolName: restartModelToolName(call),
        output: { type: 'error-text' as const, value: call.tool_name === 'skill_script' ? JSON.stringify({ failure: platformFailure('execution', 'PLATFORM_API_RESTARTED', 'unknown'), commandExecutionId: call.command_execution_id }) : 'The API restarted before this Agent tool execution completed. Outcome unknown; inspect effects before retrying.' },
      }));
    if (closures.length > 0) restartResults.set(execution.id, insertAgentToolResults(modelMessages, closures));
  }
  if (staleExecutions.length > 0) {
    db.$client.transaction(() => {
      db.$client.prepare(`
        UPDATE agent_tool_calls SET shell = json_set(shell, '$.state', 'uncertain')
          WHERE status = 'running' AND shell IS NOT NULL AND command_execution_id IS NOT NULL
            AND execution_id IN (SELECT id FROM agent_executions WHERE status = 'running')
      `).run();
      db.$client.prepare(`
        UPDATE agent_tool_calls
          SET status = 'failed', output = 'The API restarted before this Agent tool execution completed.', result_appended = CASE WHEN mcp_tool_name = 'project_task' OR shell IS NOT NULL THEN 0 ELSE 1 END, finished_at = unixepoch() * 1000
          WHERE status = 'running' AND result_appended = 0 AND execution_id IN (SELECT id FROM agent_executions WHERE status = 'running')
      `).run();
      for (const call of staleToolCalls.filter((item) => item.tool_name === 'skill_script')) {
        const failure = platformFailure('execution', 'PLATFORM_API_RESTARTED', 'unknown');
        db.$client.prepare('UPDATE agent_tool_calls SET output = ? WHERE id = ?').run(JSON.stringify({ failure, commandExecutionId: call.command_execution_id }), call.id);
        db.insert(schema.auditLogs).values({ id: `failure_${call.id}`, workspaceId: call.workspace_id, action: 'platform.tool_failure', resource: call.id, metadata: { executionId: call.execution_id, toolCallId: call.tool_call_id, skillId: call.skill_id, scriptPath: call.script_path, commandExecutionId: call.command_execution_id, contractHash: platformContractHash(unpackJson<Array<{ path: string; content: string }>>(call.package_files)), failure } }).onConflictDoNothing().run();
      }
      db.$client.prepare(`
        UPDATE command_executions
          SET status = 'failed', signal = 'SIGHUP', finished_at = unixepoch() * 1000
          WHERE status IN ('queued', 'running', 'cancelling')
            AND id IN (SELECT command_execution_id FROM agent_tool_calls WHERE execution_id IN (SELECT id FROM agent_executions WHERE status = 'running'))
      `).run();
      db.$client.prepare(`
        UPDATE agent_sub_sessions
          SET unread = 1, updated_at = unixepoch() * 1000
          WHERE execution_id IN (SELECT id FROM agent_executions WHERE status = 'running')
      `).run();
      db.$client.prepare(`
        UPDATE agent_executions
          SET status = 'failed', phase = 'recovery', error_code = 'restarted', error = 'The API restarted before this Agent turn completed.', updated_at = unixepoch() * 1000
          WHERE status = 'running'
      `).run();
      const modelMessagesUpdate = db.$client.prepare('UPDATE agent_executions SET model_messages = ? WHERE id = ?');
      for (const [executionId, modelMessages] of restartResults) modelMessagesUpdate.run(JSON.stringify(modelMessages), executionId);
      for (const execution of staleExecutions) {
        db.insert(schema.auditLogs).values({
          id: `audit_${randomUUID()}`,
          workspaceId: execution.workspace_id,
          action: 'agent_execution.restarted',
          resource: execution.id,
          metadata: { agentId: execution.agent_id, executionId: execution.id, phase: 'recovery', errorCode: 'restarted', hasSubSession: Boolean(execution.has_sub_session) },
        }).run();
      }
    })();
  }

  // Job outcomes are independent history. Reconcile only unfinished jobs after execution
  // recovery so old completed/cancelled tasks can never be overwritten by a later turn.
  db.$client.exec(`
    UPDATE chat_background_tasks
    SET status = (SELECT status FROM agent_executions WHERE id = execution_id),
        phase = (SELECT phase FROM agent_executions WHERE id = execution_id),
        error_code = (SELECT error_code FROM agent_executions WHERE id = execution_id),
        error = (SELECT error FROM agent_executions WHERE id = execution_id),
        finished_at = unixepoch() * 1000, updated_at = unixepoch() * 1000
    WHERE status IN ('queued', 'running', 'waiting_for_input')
      AND execution_id IN (SELECT id FROM agent_executions WHERE status IN ('completed', 'failed', 'cancelled'));
  `);

  const staleWorkflowRuns = db.$client.prepare(`
    SELECT id, workspace_id, workflow_id
    FROM workflow_runs
    WHERE status IN ('queued', 'running')
  `).all() as Array<{ id: string; workspace_id: string; workflow_id: string }>;
  if (staleWorkflowRuns.length > 0) {
    db.$client.exec(`
      UPDATE workflow_node_runs
        SET status = 'failed', error = 'The API restarted before this Workflow node completed.', finished_at = unixepoch() * 1000
        WHERE status IN ('queued', 'running')
          AND run_id IN (SELECT id FROM workflow_runs WHERE status IN ('queued', 'running'));
      INSERT INTO workflow_run_events (run_id, sequence, type, payload)
        SELECT workflow_runs.id,
          COALESCE((SELECT MAX(sequence) + 1 FROM workflow_run_events WHERE workflow_run_events.run_id = workflow_runs.id), 1),
          'run.status',
          '{"status":"failed","error":"The API restarted before this Workflow run completed."}'
        FROM workflow_runs
        WHERE status IN ('queued', 'running');
      UPDATE workflow_runs
        SET status = 'failed', current_node_id = NULL,
          result = '{"error":"The API restarted before this Workflow run completed."}',
          finished_at = unixepoch() * 1000, updated_at = unixepoch() * 1000
        WHERE status IN ('queued', 'running');
    `);
    for (const run of staleWorkflowRuns) {
      db.insert(schema.auditLogs).values({
        id: `audit_${randomUUID()}`,
        workspaceId: run.workspace_id,
        action: 'workflow_run.restarted',
        resource: run.id,
        metadata: { workflowId: run.workflow_id, runId: run.id, errorCode: 'restarted' },
      }).run();
    }
  }

  db.$client.exec(`
    UPDATE workflow_pending_actions
      SET status = 'expired', qr_code = NULL, updated_at = unixepoch() * 1000
      WHERE status = 'pending' AND run_id IN (SELECT id FROM workflow_runs WHERE status = 'waiting_for_input');
    UPDATE wechat_official_accounts
      SET status = CASE WHEN encrypted_storage_state IS NULL THEN 'disconnected' ELSE status END,
          qr_code = NULL, qr_expires_at = NULL, updated_at = unixepoch() * 1000
      WHERE status = 'qr_pending';
  `);


  db.$client.exec(`
    UPDATE chat_codex_operations SET status = 'uncertain', failure_reason = 'API restarted before effect completion.', updated_at = unixepoch() * 1000 WHERE status = 'reserved';
    UPDATE chat_codex_tasks SET status = 'failed', error = 'API 已重启，任务被中断且未重放；请先检查项目的实际状态。', reported_at = unixepoch() * 1000, updated_at = unixepoch() * 1000 WHERE status = 'running';
    -- A Claude Agent SDK session is in-process state: it cannot survive an API restart, so a task
    -- left waiting_for_input on a Claude launch was waiting on a live session that no longer
    -- exists, not on durable state the way a Codex (deny-and-rerun) question is. It is marked
    -- interrupted the same as a running task; its activities and pending question are kept as
    -- evidence (view() reports pendingQuestion regardless of status), and answering it is refused
    -- by status, never silently resumed into a new session or replayed.
    UPDATE chat_codex_tasks SET status = 'failed', error = 'API 已重启，等待回答的 Claude 会话已中断且未重放；请先检查项目的实际状态，再创建新任务。', reported_at = unixepoch() * 1000, updated_at = unixepoch() * 1000
      WHERE status = 'waiting_for_input' AND json_extract(worklite_unpack_json(snapshot), '$.launch.executor') = 'claude';
  `);

  db.$client.exec(`
    DELETE FROM agents WHERE id = 'agt_agent_chat';
    INSERT INTO workspaces (id, slug, name) VALUES ('workspace_personal', 'personal', 'Personal Workspace') ON CONFLICT (slug) DO NOTHING;
    INSERT INTO workspace_settings (workspace_id) SELECT id FROM workspaces WHERE slug = 'personal' ON CONFLICT (workspace_id) DO NOTHING;
    INSERT INTO model_providers (id, workspace_id, name, protocol, status, masked_key, models)
      SELECT 'gateway-provider', workspaces.id, 'WorkLite Gateway Provider', 'openai/chat', 'connected', '', '[]'
      FROM workspaces WHERE workspaces.slug = 'personal'
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, protocol = excluded.protocol;
    INSERT INTO chat_channels (id, workspace_id)
      SELECT 'wechat', id FROM workspaces WHERE slug = 'personal'
      ON CONFLICT (id) DO NOTHING;
    INSERT INTO wechat_official_accounts (id, workspace_id, display_name)
      SELECT 'wechat_official_account_personal', workspaces.id, 'Personal Official Account'
      FROM workspaces WHERE workspaces.slug = 'personal'
      ON CONFLICT (id) DO NOTHING;
    INSERT INTO agents (id, workspace_id, kind, name, responsibility, system_prompt, model)
      SELECT 'agt_system_helper_chat', workspaces.id, 'system', 'Chat', 'Handle dialogue and delegate tasks to Agents', '${CHAT_PROMPT.replaceAll("'", "''")}', ''
      FROM workspaces WHERE workspaces.slug = 'personal'
      ON CONFLICT (id) DO UPDATE SET kind = 'system', name = 'Chat', responsibility = 'Handle dialogue and delegate tasks to Agents';
  `);

  db.$client.exec(`
    INSERT INTO skill_files (skill_id, path, content)
      SELECT id, 'SKILL.md', instructions FROM skills WHERE true
      ON CONFLICT (skill_id, path) DO NOTHING;
    INSERT INTO chat_bot_configurations (workspace_id, revision, extension_prompt, provider_id, model, skill_ids, mcp_server_ids)
    SELECT a.workspace_id, 1, '', a.provider_id, a.model,
      json_array(), json_array()
    FROM agents a WHERE a.id = 'agt_system_helper_chat'
      AND NOT EXISTS (SELECT 1 FROM chat_bot_configurations c WHERE c.workspace_id = a.workspace_id);
  `);
  migrateCodexProviders(db.$client);
  migrateNativeChat(db.$client);
}
