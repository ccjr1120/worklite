import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { CHAT_AGENT_ID, type AgentRunActivityView, type ChatCoder, type TransferChatCoderRequest } from '@worklite/contracts';
import { agentExecutions, agents, agentRuntimeEvents, agentRuntimeRuns, agentToolCalls, auditLogs, chatConversationSessions, chatProjectTasks, chatProjectTaskSubscriptions, displayMessagesColumn, type Database } from '@worklite/db';
import { appendRuntimeActivity, runtimeCurrentActivity } from './agent-runtime-activity';
import { conversationState } from './chat-conversation-lifecycle';

/** Workspace discovery over the existing execution/task owners; no separate coder registry. */
export function listChatCoders(db: Database, workspaceId: string): ChatCoder[] {
  const executions = db.select({ id: agentExecutions.id, agentId: agentExecutions.agentId, conversationId: agentExecutions.conversationId,
    name: agents.name, status: agentExecutions.status, stage: agentExecutions.phase, updatedAt: agentExecutions.updatedAt,
    task: sql<string>`coalesce(json_extract(${displayMessagesColumn}, '$[0].content'), '')` })
    .from(agentExecutions).innerJoin(agents, eq(agents.id, agentExecutions.agentId))
    .where(and(eq(agentExecutions.workspaceId, workspaceId), ne(agentExecutions.agentId, CHAT_AGENT_ID))).orderBy(desc(agentExecutions.updatedAt)).all();
  const conversations = new Map(db.select({ id: agentExecutions.id, title: sql<string>`coalesce(json_extract(${displayMessagesColumn}, '$[0].content'), '')` })
    .from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.agentId, CHAT_AGENT_ID))).all().map((row) => [row.id, row.title]));
  const activeIds = executions.filter((row) => row.status === 'running').map((row) => row.id);
  const activities = new Map<string, AgentRunActivityView[]>();
  if (activeIds.length) {
    const events = db.select({ executionId: agentRuntimeRuns.sessionId, runId: agentRuntimeRuns.id, data: agentRuntimeEvents.data }).from(agentRuntimeEvents)
      .innerJoin(agentRuntimeRuns, eq(agentRuntimeEvents.runId, agentRuntimeRuns.id))
      .where(and(inArray(agentRuntimeRuns.sessionId, activeIds), eq(agentRuntimeRuns.status, 'running'))).orderBy(agentRuntimeEvents.sequence).all();
    for (const event of events) {
      if (event.data.kind !== 'activity') continue;
      const entries = activities.get(event.executionId) ?? [];
      appendRuntimeActivity(entries, event.data, event.runId); activities.set(event.executionId, entries);
    }
  }
  const calls = activeIds.length ? db.select({ executionId: agentToolCalls.executionId, tool: agentToolCalls.mcpToolName, name: agentToolCalls.toolName })
    .from(agentToolCalls).where(and(eq(agentToolCalls.workspaceId, workspaceId), inArray(agentToolCalls.executionId, activeIds), eq(agentToolCalls.status, 'running'))).all() : [];
  const invocations = activeIds.length ? db.select({ executionId: auditLogs.resource, metadata: auditLogs.metadata }).from(auditLogs)
    .where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.action, 'agent.invocation'), inArray(auditLogs.resource, activeIds))).orderBy(desc(auditLogs.createdAt)).all() : [];
  const result: ChatCoder[] = executions.map((row) => {
    const runtime = activities.get(row.id);
    const tools = calls.filter((call) => call.executionId === row.id);
    const invocation = invocations.find((entry) => entry.executionId === row.id && !entry.metadata.parentRunId);
    const activity = invocation?.metadata.currentActivity as ChatCoder['currentActivity'];
    return { ...row, kind: 'execution', conversationTitle: conversations.get(row.conversationId ?? '') ?? '', updatedAt: row.updatedAt.toISOString(),
      ...(row.status === 'running' ? { currentActivity: runtime ? runtimeCurrentActivity(runtime) ?? undefined : tools.length ? { phase: 'tool', toolName: tools.map((call) => call.tool || call.name).join(', ') } : activity } : {}) };
  });
  const tasks = db.select({ id: chatProjectTasks.id, conversationId: chatProjectTasks.executionId, task: chatProjectTasks.goal, status: chatProjectTasks.status, updatedAt: chatProjectTasks.updatedAt })
    .from(chatProjectTasks).where(eq(chatProjectTasks.workspaceId, workspaceId)).orderBy(desc(chatProjectTasks.updatedAt)).all();
  for (const task of tasks) result.push({ ...task, kind: 'project_task', name: 'Coder', agentId: null, conversationTitle: conversations.get(task.conversationId) ?? '', updatedAt: task.updatedAt.toISOString() });
  return result.sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

/** Historical messages and launch calls stay put. Only the live report owner changes. */
export function transferChatCoder(db: Database, workspaceId: string, id: string, input: TransferChatCoderRequest) {
  if (!input || !['execution', 'project_task'].includes(input.kind) || typeof input.conversationId !== 'string' || !input.conversationId.trim()
    || !(input.expectedConversationId === null || typeof input.expectedConversationId === 'string')) throw new BadRequestException('kind, conversationId and expectedConversationId are required.');
  return db.transaction((tx) => {
    const target = tx.select({ id: agentExecutions.id }).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, input.conversationId), eq(agentExecutions.agentId, CHAT_AGENT_ID))).get();
    if (!target) throw new NotFoundException('Target Chat conversation not found.');
    if (conversationState(tx, workspaceId, target.id) !== 'active') throw new ConflictException('Target Chat conversation is closed.');
    const execution = input.kind === 'execution' ? tx.select({ conversationId: agentExecutions.conversationId, status: agentExecutions.status, agentId: agentExecutions.agentId, pendingQuestion: agentExecutions.pendingQuestion })
      .from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, id), ne(agentExecutions.agentId, CHAT_AGENT_ID))).get() : undefined;
    const task = input.kind === 'project_task' ? tx.select({ conversationId: chatProjectTasks.executionId, status: chatProjectTasks.status, pendingQuestion: chatProjectTasks.pendingQuestion }).from(chatProjectTasks)
      .where(and(eq(chatProjectTasks.workspaceId, workspaceId), eq(chatProjectTasks.id, id))).get() : undefined;
    const owner = execution ?? task;
    if (!owner) throw new NotFoundException('Coder execution not found.');
    if (owner.conversationId === target.id) return { id, kind: input.kind, previousConversationId: owner.conversationId, conversationId: target.id };
    if (owner.conversationId !== input.expectedConversationId) throw new ConflictException('Coder ownership changed. Refresh the coder list before transferring.');
    if (owner.status !== 'running' || owner.pendingQuestion) throw new ConflictException('Only running coders can be transferred. Answer pending questions first.');
    tx.insert(chatConversationSessions).values({ id: target.id, workspaceId }).onConflictDoNothing().run();
    if (execution) {
      tx.update(agentExecutions).set({ conversationId: target.id }).where(eq(agentExecutions.id, id)).run();
      const bindings = tx.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, id), eq(auditLogs.action, 'chat_agent.dispatched'))).all();
      for (const binding of bindings) tx.update(auditLogs).set({ metadata: { ...binding.metadata, dispatchConversationId: binding.metadata.dispatchConversationId ?? binding.metadata.conversationId, conversationId: target.id } }).where(eq(auditLogs.id, binding.id)).run();
      if (!bindings.length) {
        const root = tx.select({ id: auditLogs.id }).from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, id), eq(auditLogs.action, 'agent.invocation'), sql`json_extract(${auditLogs.metadata}, '$.parentRunId') is null`)).get();
        tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'chat_agent.dispatched', resource: id, metadata: { conversationId: target.id, agentId: execution.agentId, invocationId: root?.id ?? id } }).run();
      }
    } else {
      tx.update(chatProjectTasks).set({ executionId: target.id }).where(eq(chatProjectTasks.id, id)).run();
      // Transfer replaces the old chat's one-shot subscription too.
      tx.delete(chatProjectTaskSubscriptions).where(and(eq(chatProjectTaskSubscriptions.taskId, id), inArray(chatProjectTaskSubscriptions.subscriberExecutionId, [owner.conversationId!, target.id]))).run();
    }
    tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, resource: id, action: 'chat_coder.transferred', metadata: { kind: input.kind, from: owner.conversationId, to: target.id } }).run();
    return { id, kind: input.kind, previousConversationId: owner.conversationId, conversationId: target.id };
  }, { behavior: 'immediate' });
}
