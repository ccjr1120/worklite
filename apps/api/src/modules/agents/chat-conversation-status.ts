import type { Database } from '@worklite/db';
import type { AgentExecutionStatus } from '@worklite/contracts';
import { activeChatBackgroundTasks } from './chat-background-tasks';

/** Background work is independent of the Chat turn that launched it. Use live owning
 * executions, never launch receipts, report delivery markers or historical invocation states.
 * A paused sub-Agent keeps its owning execution running; restart recovery settles that owner.
 */
export async function activeChatBackgroundExecutionIds(db: Database, workspaceId: string, executionIds: string[]): Promise<Set<string>> {
  if (!executionIds.length) return new Set();
  return new Set(activeChatBackgroundTasks(db, workspaceId, executionIds).map((row) => row.executionId).filter((id): id is string => typeof id === 'string'));
}

export function chatConversationStatus(turnStatus: AgentExecutionStatus, hasActiveBackgroundWork: boolean, hasBackgroundQuestion = false): AgentExecutionStatus {
  // Pending questions and failures remain on the turn, while unfinished background work
  // takes precedence for the whole conversation. This does not change turn controls.
  if (turnStatus === 'waiting_for_input' || hasBackgroundQuestion) return 'waiting_for_input';
  return hasActiveBackgroundWork ? 'running' : turnStatus;
}
