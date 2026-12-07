import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, ne, or, sql } from 'drizzle-orm';
import type { LoopMessage } from '@worklite/agent-runtime';
import { conversationMessageKinds, type ConversationChannel, type ConversationMessage, type ConversationMessageKind, type ConversationPayloads, type ConversationStreamEvent } from '@worklite/contracts';
import { conversationMessages, conversationModelMessages, conversations, type Database } from '@worklite/db';
import { DATABASE } from '../../infrastructure/database.module';

export type Conversation = typeof conversations.$inferSelect;
type Listener = (conversationId: string, event: ConversationStreamEvent) => void;

const channelMessage = and(
  inArray(conversationMessages.kind, conversationMessageKinds),
  or(ne(conversationMessages.kind, 'result'), inArray(sql`json_extract(${conversationMessages.payload}, '$.status')`, ['completed', 'failed'])),
);

/** Conversations, the ordered messages every channel shows, and Chat's model context. */
@Injectable()
export class ConversationsService {
  private readonly logger = new Logger(ConversationsService.name);
  private readonly listeners = new Set<Listener>();

  constructor(@Inject(DATABASE) private readonly db: Database) {}

  create(channel: ConversationChannel): Conversation {
    const now = new Date();
    return this.db.insert(conversations).values({ createdAt: now, updatedAt: now, id: `conv_${randomUUID().replaceAll('-', '').slice(0, 20)}`, channel }).returning().get();
  }

  get(id: string): Conversation {
    const conversation = this.db.select().from(conversations).where(eq(conversations.id, id)).get();
    if (!conversation) throw new NotFoundException(`会话 ${id} 不存在。`);
    return conversation;
  }

  list(channel?: ConversationChannel): Conversation[] {
    return this.db.select().from(conversations).where(channel ? eq(conversations.channel, channel) : undefined)
      .orderBy(desc(conversations.updatedAt), desc(conversations.id)).all();
  }

  remove(id: string): void {
    this.db.delete(conversations).where(eq(conversations.id, id)).run();
  }

  messages(conversationId: string, afterSequence = 0): ConversationMessage[] {
    return this.db.select().from(conversationMessages)
      .where(and(eq(conversationMessages.conversationId, conversationId), gt(conversationMessages.sequence, afterSequence), channelMessage))
      .orderBy(asc(conversationMessages.sequence)).all()
      .map((row) => ({ id: row.id, conversationId: row.conversationId, sequence: row.sequence, createdAt: row.createdAt.toISOString(), kind: row.kind, payload: row.payload }) as ConversationMessage);
  }

  message(conversationId: string, messageId: string): ConversationMessage {
    const row = this.db.select().from(conversationMessages)
      .where(and(eq(conversationMessages.conversationId, conversationId), eq(conversationMessages.id, messageId), channelMessage)).get();
    if (!row) throw new NotFoundException('消息不存在。');
    return { ...row, createdAt: row.createdAt.toISOString() } as ConversationMessage;
  }

  append<K extends ConversationMessageKind>(conversationId: string, kind: K, payload: ConversationPayloads[K], modelMessage?: LoopMessage): ConversationMessage {
    const message = this.db.transaction((tx) => {
      const { next } = tx.select({ next: sql<number>`coalesce(max(${conversationMessages.sequence}), 0) + 1` })
        .from(conversationMessages).where(eq(conversationMessages.conversationId, conversationId)).get()!;
      const row = tx.insert(conversationMessages).values({
        id: `msg_${randomUUID().replaceAll('-', '').slice(0, 20)}`, conversationId, sequence: next, kind, payload: payload as Record<string, unknown>,
      }).returning().get();
      const title = kind === 'input' ? (payload as ConversationPayloads['input']).text.trim().split('\n')[0].slice(0, 60) : '';
      tx.update(conversations).set({ updatedAt: new Date(), ...(title ? { title: sql`case when ${conversations.title} = '' then ${title} else ${conversations.title} end` } : {}) })
        .where(eq(conversations.id, conversationId)).run();
      if (modelMessage) this.appendModelMessages(conversationId, [modelMessage]);
      return row;
    });
    const view = { id: message.id, conversationId, sequence: message.sequence, createdAt: message.createdAt.toISOString(), kind, payload } as ConversationMessage;
    this.publish(conversationId, { type: 'message', message: view });
    return view;
  }

  modelMessages(conversationId: string): LoopMessage[] {
    return this.db.select().from(conversationModelMessages).where(eq(conversationModelMessages.conversationId, conversationId))
      .orderBy(asc(conversationModelMessages.sequence)).all().map((row) => row.message as LoopMessage);
  }

  appendModelMessages(conversationId: string, messages: readonly LoopMessage[]): void {
    if (!messages.length) return;
    this.db.transaction((tx) => {
      const { next } = tx.select({ next: sql<number>`coalesce(max(${conversationModelMessages.sequence}), 0) + 1` })
        .from(conversationModelMessages).where(eq(conversationModelMessages.conversationId, conversationId)).get()!;
      tx.insert(conversationModelMessages).values(messages.map((message, index) => ({ conversationId, sequence: next + index, message: message as Record<string, unknown> }))).run();
    });
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(conversationId: string, event: ConversationStreamEvent): void {
    for (const listener of this.listeners) {
      try { listener(conversationId, event); }
      catch (error) { this.logger.error(`Conversation listener failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }
}
