import { and, eq, inArray, isNotNull, notInArray, sql } from 'drizzle-orm';
import { chatBackgroundTasks, chatProjectTasks, chatSubmissions, coderRuns, workflowRuns, type Database } from '@worklite/db';
import type { AgentExecutionStatus } from '@worklite/contracts';
import { activeChatAgentBackgroundTasks } from './chat-background-tasks';

/** Background work is independent of the Chat turn that launched it. Use live owning
 * executions, never launch receipts, report delivery markers or historical invocation states.
 * A paused sub-Agent keeps its owning execution running; restart recovery settles that owner.
 */
export async function activeChatBackgroundExecutionIds(db: Database, workspaceId: string, executionIds: string[]): Promise<Set<string>> {
  if (!executionIds.length) return new Set();
  const [tasks, teamRuns, workflows, agentRuns, chatJobs] = await Promise.all([
    db.select({ executionId: chatProjectTasks.executionId }).from(chatProjectTasks)
      .where(and(eq(chatProjectTasks.workspaceId, workspaceId), inArray(chatProjectTasks.executionId, executionIds), inArray(chatProjectTasks.status, ['running', 'waiting_for_input']))),
    db.select({ executionId: chatSubmissions.executionId }).from(chatSubmissions)
      .innerJoin(coderRuns, and(eq(coderRuns.workspaceId, chatSubmissions.workspaceId), sql`${coderRuns.id} = json_extract(${chatSubmissions.reference}, '$.runId')`))
      .where(and(eq(chatSubmissions.workspaceId, workspaceId), inArray(chatSubmissions.executionId, executionIds), isNotNull(chatSubmissions.executionId),
        sql`json_extract(${chatSubmissions.reference}, '$.kind') = 'coder'`, notInArray(coderRuns.status, ['succeeded', 'failed', 'cancelled']))),
    db.select({ executionId: chatSubmissions.executionId }).from(chatSubmissions)
      .innerJoin(workflowRuns, and(eq(workflowRuns.workspaceId, chatSubmissions.workspaceId), sql`${workflowRuns.id} = json_extract(${chatSubmissions.reference}, '$.runId')`))
      .where(and(eq(chatSubmissions.workspaceId, workspaceId), inArray(chatSubmissions.executionId, executionIds), isNotNull(chatSubmissions.executionId),
        sql`json_extract(${chatSubmissions.reference}, '$.kind') = 'workflow'`, notInArray(workflowRuns.status, ['succeeded', 'failed', 'cancelled', 'timed_out']))),
    activeChatAgentBackgroundTasks(db, workspaceId, executionIds),
    db.select({ executionId: chatBackgroundTasks.executionId }).from(chatBackgroundTasks)
      .where(and(eq(chatBackgroundTasks.workspaceId, workspaceId), inArray(chatBackgroundTasks.executionId, executionIds), inArray(chatBackgroundTasks.status, ['queued', 'running', 'waiting_for_input']))),
  ]);
  return new Set([...tasks, ...teamRuns, ...workflows, ...agentRuns, ...chatJobs].map((row) => row.executionId).filter((id): id is string => typeof id === 'string'));
}

export function chatConversationStatus(turnStatus: AgentExecutionStatus, hasActiveBackgroundWork: boolean, hasBackgroundQuestion = false): AgentExecutionStatus {
  // Pending questions and failures remain on the turn, while unfinished background work
  // takes precedence for the whole conversation. This does not change turn controls.
  if (turnStatus === 'waiting_for_input' || hasBackgroundQuestion) return 'waiting_for_input';
  return hasActiveBackgroundWork ? 'running' : turnStatus;
}
