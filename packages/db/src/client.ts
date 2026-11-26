import { CHAT_ROLE_PROMPT } from './chat-rules';
import { platformFailure, platformContractHash } from './platform-failure';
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
  // Retention and vacuum run on a separate connection in the maintenance worker.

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
        SELECT id, workspace_id, execution_id, tool_call_id, tool_name, mcp_server_id, mcp_tool_name, skill_id, script_path, command_execution_id, package_files
        FROM agent_tool_calls
        WHERE status = 'running' AND result_appended = 0 AND execution_id IN (SELECT id FROM agent_executions WHERE status = 'running')
        ORDER BY rowid
      `).all() as Array<{ id: string; workspace_id: string; execution_id: string; tool_call_id: string; tool_name: string; mcp_server_id: string | null; mcp_tool_name: string | null; skill_id: string | null; script_path: string | null; command_execution_id: string | null; package_files: string }>
    : [];
  const restartResults = new Map<string, StoredAgentModelMessage[]>();
  for (const execution of staleExecutions) {
    const modelMessages = JSON.parse(execution.model_messages) as StoredAgentModelMessage[];
    const calls = staleToolCalls.filter((call) => call.execution_id === execution.id);
    const closures = calls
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
        UPDATE agent_tool_calls
          SET status = 'failed', output = 'The API restarted before this Agent tool execution completed.', result_appended = 1, finished_at = unixepoch() * 1000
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
    INSERT INTO workspaces (id, slug, name) VALUES ('workspace_personal', 'personal', 'Personal Workspace') ON CONFLICT (slug) DO NOTHING;
    INSERT INTO workspace_settings (workspace_id) SELECT id FROM workspaces WHERE slug = 'personal' ON CONFLICT (workspace_id) DO NOTHING;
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
    INSERT INTO chat_bot_configurations (workspace_id, revision, extension_prompt, provider_id, model, skill_ids, mcp_server_ids)
    SELECT a.workspace_id, 1, '', a.provider_id, a.model,
      json_array(), json_array()
    FROM agents a WHERE a.id = 'agt_system_helper_chat'
      AND NOT EXISTS (SELECT 1 FROM chat_bot_configurations c WHERE c.workspace_id = a.workspace_id);
  `);
}
