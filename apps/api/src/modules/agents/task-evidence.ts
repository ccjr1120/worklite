import { BadRequestException } from '@nestjs/common';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import { agentExecutions, agentToolCalls, auditLogs, type Database } from '@worklite/db';
import { CHAT_AGENT_ID } from '@worklite/contracts';
import type { GatewayToolDefinition } from '@worklite/model-gateway';

export const READ_TASK_EVIDENCE: GatewayToolDefinition = {
  name: 'read_task_evidence',
  description: 'Inspect a background task from this Chat conversation by exact execution ID (aex_). Returns saved execution, invocation and recent tool call statuses and failure evidence.',
  inputSchema: { type: 'object', additionalProperties: false, properties: { executionId: { type: 'string' } }, required: ['executionId'] },
};

export function recentToolCalls(db: Database, workspaceId: string, executionId: string, invocationId?: string) {
  return db.select({ id: agentToolCalls.id, name: agentToolCalls.mcpToolName, kind: agentToolCalls.toolName,
    status: agentToolCalls.status, exitCode: agentToolCalls.exitCode, createdAt: agentToolCalls.createdAt, finishedAt: agentToolCalls.finishedAt,
    invocationId: sql<string | null>`json_extract(${agentToolCalls.input}, '$.__agentRunId')`,
    error: sql<string | null>`case when ${agentToolCalls.status} = 'failed' and ${agentToolCalls.toolName} = 'builtin' then case
      when ${agentToolCalls.mcpToolName} = 'read_result' and ${agentToolCalls.output} in ('Result reference is unavailable in this execution.', 'The result path does not exist.', 'Invalid result page.') then ${agentToolCalls.output}
      when json_valid(${agentToolCalls.output}) then json_extract(${agentToolCalls.output}, '$.failure.code') end end`,
  }).from(agentToolCalls).where(and(eq(agentToolCalls.workspaceId, workspaceId), eq(agentToolCalls.executionId, executionId),
    invocationId ? sql`json_extract(${agentToolCalls.input}, '$.__agentRunId') = ${invocationId}` : undefined))
    .orderBy(desc(agentToolCalls.createdAt), desc(sql`${agentToolCalls}.rowid`)).limit(8).all();
}

export function invocationEvidence(db: Database, workspaceId: string, executionId: string, invocationId?: string) {
  return db.select({ id: auditLogs.id,
    parentId: sql<string | null>`json_extract(${auditLogs.metadata}, '$.parentRunId')`,
    agentName: sql<string | null>`json_extract(${auditLogs.metadata}, '$.agentName')`,
    status: sql<string | null>`json_extract(${auditLogs.metadata}, '$.status')`,
    executor: sql<string | null>`json_extract(${auditLogs.metadata}, '$.executor')`,
    error: sql<string | null>`substr(json_extract(${auditLogs.metadata}, '$.error'), 1, 400)`,
    requestedProjectDirectory: sql<string | null>`json_extract(${auditLogs.metadata}, '$.requestedProjectDirectory')`,
    projectDirectory: sql<string | null>`json_extract(${auditLogs.metadata}, '$.projectDirectory')`,
  }).from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, executionId),
    eq(auditLogs.action, 'agent.invocation'), invocationId ? or(eq(auditLogs.id, invocationId), sql`json_extract(${auditLogs.metadata}, '$.parentRunId') = ${invocationId}`) : undefined))
    .orderBy(...(invocationId ? [sql`${auditLogs.id} = ${invocationId} DESC`] : []), desc(auditLogs.createdAt), desc(auditLogs.id)).limit(12).all();
}

export function readTaskEvidence(db: Database, workspaceId: string, conversationId: string, executionId: string) {
  const execution = db.select({ id: agentExecutions.id, agentId: agentExecutions.agentId, status: agentExecutions.status,
    phase: agentExecutions.phase, error: agentExecutions.error, updatedAt: agentExecutions.updatedAt }).from(agentExecutions)
    .where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.conversationId, conversationId), eq(agentExecutions.id, executionId))).get();
  if (!execution || execution.agentId === CHAT_AGENT_ID) throw new BadRequestException('Background task not found in this conversation.');
  return { execution, invocations: invocationEvidence(db, workspaceId, executionId), calls: recentToolCalls(db, workspaceId, executionId) };
}
