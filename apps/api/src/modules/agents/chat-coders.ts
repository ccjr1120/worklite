import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { CHAT_AGENT_ID, type AgentExecutionMessage, type AgentRunActivityView, type ChatCoder, type TransferChatCoderRequest } from '@worklite/contracts';
import { agentExecutions, agents, agentRuntimeEvents, agentRuntimeRuns, agentRuntimeSessions, agentToolCalls, auditLogs, chatConversationSessions, chatProjectTasks, chatProjectTaskSubscriptions, chatTaskProgress, displayMessagesColumn, projectTaskColumns, type Database } from '@worklite/db';
import { appendRuntimeActivity, runtimeCurrentActivity } from './agent-runtime-activity';
import { conversationState } from './chat-conversation-lifecycle';
import { deriveTaskStage } from './chat-project-tasks.service';
import type { ProjectExecutorActivity } from './project-executor.types';

// Codex usage is cumulative across resumed turns; Claude/Antigravity activity usage is per call.
function accumulateTokens(previous: number | undefined, phase: string, total: unknown): number | undefined {
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return previous;
  if (phase === 'codex.usage') return Math.max(previous ?? 0, total);
  if (phase === 'claude.usage' || phase === 'antigravity.usage') return (previous ?? 0) + total;
  return previous;
}

/** Workspace discovery over the existing execution/task owners; no separate coder registry. */
export function listChatCoders(db: Database, workspaceId: string): ChatCoder[] {
  const executions = db.select({ id: agentExecutions.id, agentId: agentExecutions.agentId, conversationId: agentExecutions.conversationId,
    name: agents.name, status: agentExecutions.status, error: agentExecutions.error, stage: agentExecutions.phase, createdAt: agentExecutions.createdAt, updatedAt: agentExecutions.updatedAt,
    task: sql<string>`coalesce(json_extract(${displayMessagesColumn}, '$[0].content'), '')` })
    .from(agentExecutions).innerJoin(agents, eq(agents.id, agentExecutions.agentId))
    .where(and(eq(agentExecutions.workspaceId, workspaceId), ne(agentExecutions.agentId, CHAT_AGENT_ID))).orderBy(desc(agentExecutions.updatedAt)).all();
  const conversationRows = db.select({ id: agentExecutions.id,
    reports: sql<string>`(select coalesce(json_group_array(json(value)), '[]') from json_each(${displayMessagesColumn}) where json_extract(value, '$.progressReport') is not null)`, title: sql<string>`coalesce(json_extract(${displayMessagesColumn}, '$[0].content'), '')` })
    .from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.agentId, CHAT_AGENT_ID))).all();
  const conversations = new Map(conversationRows.map((row) => [row.id, row.title]));
  const reports = new Map(conversationRows.map((row) => [row.id, JSON.parse(row.reports) as AgentExecutionMessage[]]));
  const executionIds = executions.map((row) => row.id);
  const taskProgress = new Map(db.select({ taskId: chatTaskProgress.taskId, items: chatTaskProgress.items }).from(chatTaskProgress)
    .innerJoin(agentExecutions, eq(agentExecutions.id, chatTaskProgress.taskId))
    .where(eq(chatTaskProgress.workspaceId, workspaceId)).all().map((block) => [block.taskId, block.items]));
  const sessions = new Map(db.select({ id: agentRuntimeSessions.id, launch: agentRuntimeSessions.launch }).from(agentRuntimeSessions)
    .where(eq(agentRuntimeSessions.workspaceId, workspaceId)).all().map((row) => [row.id, row.launch]));
  const totals = new Map<string, number>();
  const activeIds = executions.filter((row) => row.status === 'running').map((row) => row.id);
  const activities = new Map<string, AgentRunActivityView[]>();
  if (executionIds.length) {
    const events = db.select({ executionId: agentRuntimeRuns.sessionId, runId: agentRuntimeRuns.id, status: agentRuntimeRuns.status, data: agentRuntimeEvents.data }).from(agentRuntimeEvents)
      .innerJoin(agentRuntimeRuns, eq(agentRuntimeEvents.runId, agentRuntimeRuns.id))
      .where(and(inArray(agentRuntimeRuns.sessionId, executionIds), or(eq(agentRuntimeRuns.status, 'running'), sql`json_extract(${agentRuntimeEvents.data}, '$.usage') is not null`))).orderBy(agentRuntimeRuns.createdAt, agentRuntimeRuns.id, agentRuntimeEvents.sequence).all();
    const antigravityRunTotals = new Map<string, number>();
    for (const event of events) {
      if (event.data.kind !== 'activity') continue;
      const rawTotal = event.data.usage?.totalTokens;
      if (event.data.phase === 'antigravity.usage' && typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= 0) {
        // AgentRuntimeService records cumulative Antigravity usage within each runId and resets per resumed runId.
        const previousRunTotal = antigravityRunTotals.get(event.runId) ?? 0;
        const nextRunTotal = Math.max(previousRunTotal, rawTotal);
        antigravityRunTotals.set(event.runId, nextRunTotal);
        totals.set(event.executionId, (totals.get(event.executionId) ?? 0) - previousRunTotal + nextRunTotal);
      } else {
        const total = accumulateTokens(totals.get(event.executionId), event.data.phase, rawTotal);
        if (total !== undefined) totals.set(event.executionId, total);
      }
      if (!activeIds.includes(event.executionId) || event.status !== 'running') continue;
      const entries = activities.get(event.executionId) ?? [];
      appendRuntimeActivity(entries, event.data, event.runId); activities.set(event.executionId, entries);
    }
  }
  const calls = activeIds.length ? db.select({ executionId: agentToolCalls.executionId, tool: agentToolCalls.mcpToolName, name: agentToolCalls.toolName })
    .from(agentToolCalls).where(and(eq(agentToolCalls.workspaceId, workspaceId), inArray(agentToolCalls.executionId, activeIds), eq(agentToolCalls.status, 'running'))).all() : [];
  const invocations = executionIds.length ? db.select({ executionId: auditLogs.resource, metadata: auditLogs.metadata }).from(auditLogs)
    .where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.action, 'agent.invocation'), inArray(auditLogs.resource, executionIds), sql`json_extract(${auditLogs.metadata}, '$.parentRunId') is null`)).orderBy(desc(auditLogs.createdAt)).all() : [];
  const result: ChatCoder[] = executions.map((row) => {
    const runtime = activities.get(row.id);
    const tools = calls.filter((call) => call.executionId === row.id);
    const invocation = invocations.find((entry) => entry.executionId === row.id && !entry.metadata.parentRunId);
    const runId = typeof invocation?.metadata.id === 'string' ? invocation.metadata.id : row.id;
    const pushed = taskProgress.get(row.id)?.slice().reverse();
    const matching = (item: NonNullable<AgentExecutionMessage['progressReport']>['items'][number]) =>
      item.runId === row.id || item.runId === runId || item.id === row.id;
    const progress = pushed?.find(matching) ?? pushed?.find((item) => item.progress || item.stage) ?? (reports.get(row.conversationId ?? '') ?? []).flatMap((message) => {
      const items = message.progressReport?.items ?? [];
      return items.filter((item) => matching(item) || (message.agentMessage?.executionId === row.id && items.length === 1));
    }).at(-1);
    const model = sessions.get(row.id)?.model || (typeof invocation?.metadata.model === 'string' ? invocation.metadata.model : undefined);
    const usage = invocation?.metadata.usage as { totalTokens?: number | null } | undefined;
    const totalTokens = sessions.has(row.id) ? totals.get(row.id) : usage?.totalTokens;
    const activity = invocation?.metadata.currentActivity as ChatCoder['currentActivity'];
    return { ...row, kind: 'execution', ...(progress ? { progress: progress.progress, stage: progress.stage || row.stage } : {}), ...(model ? { model } : {}),
      ...(typeof totalTokens === 'number' && Number.isSafeInteger(totalTokens) && totalTokens >= 0 ? { totalTokens } : {}), conversationTitle: conversations.get(row.conversationId ?? '') ?? '',
      createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
      ...(row.status === 'running' ? { currentActivity: runtime ? runtimeCurrentActivity(runtime) ?? undefined : tools.length ? { phase: 'tool', toolName: tools.map((call) => call.tool || call.name).join(', ') } : activity } : {}) };
  });
  const tasks = db.select({ id: chatProjectTasks.id, conversationId: chatProjectTasks.executionId, task: chatProjectTasks.goal, model: chatProjectTasks.model, activities: projectTaskColumns.activities, status: chatProjectTasks.status, error: chatProjectTasks.error, createdAt: chatProjectTasks.createdAt, updatedAt: chatProjectTasks.updatedAt })
    .from(chatProjectTasks).where(eq(chatProjectTasks.workspaceId, workspaceId)).orderBy(desc(chatProjectTasks.updatedAt)).all();
  for (const task of tasks) {
    const { activities: recorded, ...row } = task;
    const activity: AgentRunActivityView[] = [];
    let totalTokens: number | undefined;
    for (const entry of recorded) {
      if (typeof entry.phase !== 'string') continue;
      appendRuntimeActivity(activity, entry as ProjectExecutorActivity, task.id);
      const usage = entry.usage as { totalTokens?: unknown } | undefined;
      totalTokens = accumulateTokens(totalTokens, entry.phase, usage?.totalTokens);
    }
    const progress = [...recorded].reverse().find((entry) => typeof entry.text === 'string')?.text;
    const currentActivity = task.status === 'running' && activity.length ? runtimeCurrentActivity(activity) ?? undefined : undefined;
    result.push({ ...row, kind: 'project_task', name: 'Coder', agentId: null, stage: currentActivity?.phase === 'tool' ? 'working' : deriveTaskStage({ status: task.status, activities: recorded }),
      ...(typeof progress === 'string' ? { progress } : {}), ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(currentActivity ? { currentActivity } : {}),
      conversationTitle: conversations.get(task.conversationId) ?? '', createdAt: task.createdAt.toISOString(), updatedAt: task.updatedAt.toISOString() });
  }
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
