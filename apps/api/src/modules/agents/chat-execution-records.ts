import { BadRequestException } from '@nestjs/common';
import { and, desc, eq, gte, inArray, lt, ne, sql } from 'drizzle-orm';
import { CHAT_AGENT_ID } from '@worklite/contracts';
import { agentExecutions, agentToolCalls, agents, auditLogs, displayMessagesColumn, type Database } from '@worklite/db';
import type { GatewayToolDefinition } from '@worklite/model-gateway';
import { readBackgroundReports } from './chat-background-tasks';
import { invocationEvidence } from './task-evidence';

const instant = { type: 'string', minLength: 20, maxLength: 35, pattern: '^\\d{4}-\\d{2}-\\d{2}T.*(Z|[+-]\\d{2}:\\d{2})$' };
const STATUSES = ['running', 'waiting_for_input', 'completed', 'failed', 'cancelled'] as const;
const LIST_DEFAULT = 5;
const LIST_MAX = 20;
const TEXT_LIMIT = 400;

export const LIST_AGENT_EXECUTIONS: GatewayToolDefinition = {
  name: 'list_agent_executions',
  description: 'List saved background Agent execution records in the workspace, newest start first. Use for “latest run / recent failures of an Agent”. Filter by agentId (exact ID or Agent name), status and an absolute time range on the start time. Each item has status, phase, errorCode, a truncated error, start/end times and a task summary. Read one record in full with read_agent_execution.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    agentId: { type: 'string', minLength: 1, maxLength: 128 }, status: { type: 'string', enum: [...STATUSES] },
    from: instant, to: instant, limit: { type: 'integer', minimum: 1, maximum: LIST_MAX },
  } },
};

export const READ_AGENT_EXECUTION: GatewayToolDefinition = {
  name: 'read_agent_execution',
  description: 'Read one saved background Agent execution by exact executionId (aex_): status, phase, errorCode, truncated error, start and end times, task summary, current turn’s reported result, child Agent invocations and diagnostic messages from failed tools. Compare the reported deliverable with the execution status. Credentials are redacted and long text is truncated.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['executionId'], properties: { executionId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' } } },
};

const SECRET = /(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[a-z]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+)|(\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{8,}|((?:api[_-]?key|token|secret|password|passwd|authorization)["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?)[^\s"',;]{4,}/gi;

/** Truncate and redact credential-looking values from free text. */
export function safeText(value: string | null | undefined, limit = TEXT_LIMIT): string | null {
  if (!value) return null;
  const redacted = value.replace(SECRET, (_match, token, scheme, key) => token ? '[redacted]' : `${scheme ?? key}[redacted]`);
  return redacted.length > limit ? `${redacted.slice(0, limit - 1)}…` : redacted;
}

function failureReason(output: string): string | null {
  const text = output.trim().replace(/^Private tool exited with code -?\d+:\s*/, '');
  // Structured failures can include whole request bodies. Select diagnostic text only.
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const data = JSON.parse(text);
      const reason = [data?.error?.message, data?.error, data?.failure?.message, data?.message, data?.stderr]
        .find((field) => typeof field === 'string' && field.trim());
      return safeText(reason);
    } catch { return null; }
  }
  return safeText(text);
}

const taskSummary = sql<string | null>`substr(json_extract(${displayMessagesColumn}, '$[0].content'), 1, ${TEXT_LIMIT})`;
const view = (row: { id: string; agentId: string; agentName: string | null; status: string; phase: string; errorCode: string | null; error: string | null;
  createdAt: Date; updatedAt: Date; conversationId: string | null; task: string | null }) => ({
  executionId: row.id, agentId: row.agentId, agentName: row.agentName, status: row.status, phase: row.phase, errorCode: row.errorCode,
  error: safeText(row.error), startedAt: row.createdAt.toISOString(),
  endedAt: ['completed', 'failed', 'cancelled'].includes(row.status) ? row.updatedAt.toISOString() : null,
  conversationId: row.conversationId, task: safeText(row.task),
});

const columns = {
  id: agentExecutions.id, agentId: agentExecutions.agentId, agentName: agents.name, status: agentExecutions.status, phase: agentExecutions.phase,
  errorCode: agentExecutions.errorCode, error: agentExecutions.error, createdAt: agentExecutions.createdAt, updatedAt: agentExecutions.updatedAt,
  conversationId: agentExecutions.conversationId, task: taskSummary,
};

function parseInstant(value: string | undefined, name: string): Date | undefined {
  if (value === undefined) return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new BadRequestException(`Invalid ${name} time.`);
  return new Date(time);
}

export function listAgentExecutions(db: Database, workspaceId: string, input: { agentId?: string; status?: typeof STATUSES[number]; from?: string; to?: string; limit?: number }) {
  const from = parseInstant(input.from, 'from');
  const to = parseInstant(input.to, 'to');
  if (from && to && from >= to) throw new BadRequestException('Provide a valid absolute time range.');
  const limit = Math.min(input.limit ?? LIST_DEFAULT, LIST_MAX);
  const matching = input.agentId ? db.select({ id: agents.id }).from(agents).where(and(eq(agents.workspaceId, workspaceId),
    sql`(${agents.id} = ${input.agentId} or ${agents.name} = ${input.agentId} collate nocase)`)) : undefined;
  const rows = db.select(columns).from(agentExecutions).leftJoin(agents, and(eq(agents.id, agentExecutions.agentId), eq(agents.workspaceId, workspaceId)))
    .where(and(eq(agentExecutions.workspaceId, workspaceId), ne(agentExecutions.agentId, CHAT_AGENT_ID),
      matching ? inArray(agentExecutions.agentId, matching) : undefined, input.status ? eq(agentExecutions.status, input.status) : undefined,
      from ? gte(agentExecutions.createdAt, from) : undefined, to ? lt(agentExecutions.createdAt, to) : undefined))
    .orderBy(desc(agentExecutions.createdAt), desc(sql`${agentExecutions}.rowid`)).limit(limit + 1).all();
  return { items: rows.slice(0, limit).map(view), hasMore: rows.length > limit };
}

export function readAgentExecution(db: Database, workspaceId: string, executionId: string) {
  const row = db.select(columns).from(agentExecutions).leftJoin(agents, and(eq(agents.id, agentExecutions.agentId), eq(agents.workspaceId, workspaceId)))
    .where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, executionId), ne(agentExecutions.agentId, CHAT_AGENT_ID))).get();
  if (!row) throw new BadRequestException('Agent execution not found in this workspace.');
  const invocations = invocationEvidence(db, workspaceId, executionId).map((entry) => ({
    ...entry, error: safeText(entry.error), requestedProjectDirectory: safeText(entry.requestedProjectDirectory, 200), projectDirectory: safeText(entry.projectDirectory, 200) }));
  const toolFailures = db.select({ id: auditLogs.id, toolCallId: auditLogs.resource, createdAt: auditLogs.createdAt,
    stage: sql<string | null>`json_extract(${auditLogs.metadata}, '$.failure.stage')`,
    code: sql<string | null>`json_extract(${auditLogs.metadata}, '$.failure.code')`,
    effect: sql<string | null>`json_extract(${auditLogs.metadata}, '$.failure.effect')`,
    retry: sql<string | null>`json_extract(${auditLogs.metadata}, '$.failure.retry')`,
  }).from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.action, 'platform.tool_failure'),
    sql`json_extract(${auditLogs.metadata}, '$.executionId') = ${executionId}`)).orderBy(desc(auditLogs.createdAt)).limit(8).all();
  const failedCalls = db.select({ id: agentToolCalls.id, name: agentToolCalls.mcpToolName, kind: agentToolCalls.toolName, exitCode: agentToolCalls.exitCode,
    finishedAt: agentToolCalls.finishedAt, output: agentToolCalls.output,
    code: sql<string | null>`case when json_valid(${agentToolCalls.output}) then json_extract(${agentToolCalls.output}, '$.failure.code') end`,
  }).from(agentToolCalls).where(and(eq(agentToolCalls.workspaceId, workspaceId), eq(agentToolCalls.executionId, executionId), eq(agentToolCalls.status, 'failed')))
    .orderBy(desc(agentToolCalls.createdAt), desc(sql`${agentToolCalls}.rowid`)).limit(8).all();
  const { reports, finalReply } = readBackgroundReports(db, workspaceId, executionId);
  const result = reports?.filter((report) => report.format === 'result').at(-1);
  return { ...view(row), invocations, toolFailures,
    reportedResult: safeText(result?.content ?? finalReply, 1800), outcome: result?.outcome,
    failedToolCalls: failedCalls.map(({ output, ...call }) => ({ ...call, reason: failureReason(output) })) };
}
