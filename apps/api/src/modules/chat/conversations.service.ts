import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { LoopMessage } from '@worklite/agent-runtime';
import { conversationMessageKinds, GROUP_AGENTS, type ConversationAuthor, type ConversationChannel, type ConversationMessage, type ConversationMessageKind, type ConversationPayloads, type ConversationStreamEvent, type GroupAgentId } from '@worklite/contracts';
import { conversationAgentCursors, conversationMessages, conversationModelMessages, conversations, type Database } from '@worklite/db';
import { DATABASE } from '../../infrastructure/database.module';

export type Conversation = typeof conversations.$inferSelect;
type Listener = (conversationId: string, event: ConversationStreamEvent) => void;

const channelMessage = inArray(conversationMessages.kind, conversationMessageKinds);

type AgentCursor = { lastSequence: number; workingDirectory: string };

/** Conversations, the ordered messages every channel shows, and each member's model context. */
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
      .map((row) => ({ id: row.id, conversationId: row.conversationId, sequence: row.sequence, createdAt: row.createdAt.toISOString(), author: row.author, kind: row.kind, payload: row.payload }) as ConversationMessage);
  }

  /** The newest channel message of a conversation, or undefined when it has none. */
  latestMessage(conversationId: string): ConversationMessage | undefined {
    const row = this.db.select().from(conversationMessages)
      .where(and(eq(conversationMessages.conversationId, conversationId), channelMessage))
      .orderBy(desc(conversationMessages.sequence)).limit(1).get();
    return row && ({ ...row, createdAt: row.createdAt.toISOString() } as ConversationMessage);
  }

  message(conversationId: string, messageId: string): ConversationMessage {
    const row = this.db.select().from(conversationMessages)
      .where(and(eq(conversationMessages.conversationId, conversationId), eq(conversationMessages.id, messageId), channelMessage)).get();
    if (!row) throw new NotFoundException('消息不存在。');
    return { ...row, createdAt: row.createdAt.toISOString() } as ConversationMessage;
  }

  append<K extends ConversationMessageKind>(conversationId: string, author: ConversationAuthor, kind: K, payload: ConversationPayloads[K]): ConversationMessage {
    const message = this.db.transaction((tx) => {
      const { next } = tx.select({ next: sql<number>`coalesce(max(${conversationMessages.sequence}), 0) + 1` })
        .from(conversationMessages).where(eq(conversationMessages.conversationId, conversationId)).get()!;
      const row = tx.insert(conversationMessages).values({
        id: `msg_${randomUUID().replaceAll('-', '').slice(0, 20)}`, conversationId, sequence: next, author, kind, payload: payload as Record<string, unknown>,
      }).returning().get();
      const title = kind === 'input' ? (payload as ConversationPayloads['input']).text.trim().split('\n')[0].slice(0, 60) : '';
      tx.update(conversations).set({ updatedAt: new Date(), ...(title ? { title: sql`case when ${conversations.title} = '' then ${title} else ${conversations.title} end` } : {}) })
        .where(eq(conversations.id, conversationId)).run();
      return row;
    });
    const view = { id: message.id, conversationId, sequence: message.sequence, createdAt: message.createdAt.toISOString(), author, kind, payload } as ConversationMessage;
    this.publish(conversationId, { type: 'message', message: view });
    return view;
  }

  /**
   * The group messages `agent` has not been given yet, from every other author, as one user message.
   * Moves the member's cursor past everything that exists now.
   */
  takeUnread(conversationId: string, agent: GroupAgentId): string {
    return this.db.transaction((tx) => {
      const { lastSequence } = this.cursor(conversationId, agent);
      const rows = tx.select().from(conversationMessages)
        .where(and(eq(conversationMessages.conversationId, conversationId), gt(conversationMessages.sequence, lastSequence)))
        .orderBy(asc(conversationMessages.sequence)).all();
      const last = rows.at(-1)?.sequence;
      if (last !== undefined) this.updateCursor(conversationId, agent, { lastSequence: last });
      return rows.flatMap((row) => {
        if (row.author === agent) return [];
        const payload = row.payload as { text?: string; target?: GroupAgentId };
        if (typeof payload.text !== 'string' || (row.kind !== 'input' && row.kind !== 'note' && row.kind !== 'handoff')) return [];
        if (row.author === 'user') return [payload.text];
        if (row.author === 'router') return [];
        const name = GROUP_AGENTS[row.author];
        return [`[${name}${row.kind === 'handoff' && payload.target ? ` 对${GROUP_AGENTS[payload.target]}` : ''}] ${payload.text}`];
      }).join('\n\n');
    });
  }

  /** The newest `limit` group messages with text, oldest first, as Fast Router reads them. Its own messages are left out. */
  recentTexts(conversationId: string, limit: number): Array<{ from: 'user' | GroupAgentId; text: string }> {
    return this.db.select().from(conversationMessages)
      .where(and(eq(conversationMessages.conversationId, conversationId), channelMessage))
      .orderBy(desc(conversationMessages.sequence)).limit(limit * 2).all()
      .flatMap((row) => {
        const text = (row.payload as { text?: unknown }).text;
        return row.author === 'router' || (row.kind !== 'input' && row.kind !== 'note' && row.kind !== 'handoff') || typeof text !== 'string'
          ? [] : [{ from: row.author, text }];
      }).slice(0, limit).reverse();
  }

  cursor(conversationId: string, agent: GroupAgentId): AgentCursor {
    const row = this.db.select().from(conversationAgentCursors)
      .where(and(eq(conversationAgentCursors.conversationId, conversationId), eq(conversationAgentCursors.agent, agent))).get();
    return { lastSequence: row?.lastSequence ?? 0, workingDirectory: row?.workingDirectory ?? '' };
  }

  updateCursor(conversationId: string, agent: GroupAgentId, change: Partial<AgentCursor>): void {
    this.db.insert(conversationAgentCursors).values({ conversationId, agent, ...change })
      .onConflictDoUpdate({ target: [conversationAgentCursors.conversationId, conversationAgentCursors.agent], set: change }).run();
  }

  modelMessages(conversationId: string, agent: GroupAgentId): LoopMessage[] {
    return this.db.select().from(conversationModelMessages)
      .where(and(eq(conversationModelMessages.conversationId, conversationId), eq(conversationModelMessages.agent, agent)))
      .orderBy(asc(conversationModelMessages.sequence)).all().map((row) => row.message as LoopMessage);
  }

  appendModelMessages(conversationId: string, agent: GroupAgentId, messages: readonly LoopMessage[]): void {
    if (!messages.length) return;
    this.db.transaction((tx) => {
      const { next } = tx.select({ next: sql<number>`coalesce(max(${conversationModelMessages.sequence}), 0) + 1` })
        .from(conversationModelMessages)
        .where(and(eq(conversationModelMessages.conversationId, conversationId), eq(conversationModelMessages.agent, agent))).get()!;
      tx.insert(conversationModelMessages).values(messages.map((message, index) => ({ conversationId, agent, sequence: next + index, message: message as Record<string, unknown> }))).run();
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
