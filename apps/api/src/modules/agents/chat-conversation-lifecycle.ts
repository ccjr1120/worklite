import { ConflictException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { chatConversationSessions, type Database } from '@worklite/db';

type Reader = Pick<Database, 'select'>;
export function conversationState(db: Reader, workspaceId: string, conversationId: string) {
  return db.select().from(chatConversationSessions).where(and(eq(chatConversationSessions.id, conversationId), eq(chatConversationSessions.workspaceId, workspaceId))).get()?.state ?? 'active';
}

/** A conversation without a lifecycle row has not been mutated yet and is active. */
export function assertConversationActive(db: Reader, workspaceId: string, executionId: string): void {
  if (conversationState(db, workspaceId, executionId) !== 'active') throw new ConflictException('This Chat conversation is closed and its history is read-only.');
}
