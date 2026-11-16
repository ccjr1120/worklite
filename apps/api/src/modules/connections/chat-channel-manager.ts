import { BadRequestException, ConflictException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { CHAT_AGENT_ID, type ChatChannelBinding, type ChatChannelView } from '@worklite/contracts';
import { agentExecutions, chatConversationSessions, externalChats, type Database } from '@worklite/db';

type Reader = Pick<Database, 'select'>;

/** Channel visibility is directional; observing a conversation never creates a delivery route. */
class ChatChannelManager {
  private readonly channels: ReadonlyArray<ChatChannelView & { observes: readonly string[] }> = [
    { id: 'web', name: 'Web', builtIn: true, presentation: ['streaming', 'markdown', 'questions', 'execution records'], observes: ['web', 'wechat', 'cli'] },
    { id: 'wechat', name: '微信', builtIn: false, presentation: ['text messages', 'QR images'], observes: ['wechat'] },
    { id: 'cli', name: 'CLI', builtIn: true, presentation: ['streaming', 'markdown', 'questions'], observes: ['web', 'wechat', 'cli'] },
  ];

  list(): ChatChannelView[] {
    return this.channels.map(({ id, name, builtIn, presentation }) => ({ id, name, builtIn, presentation: [...presentation] }));
  }

  require(channelId: string): void {
    if (!this.channels.some((item) => item.id === channelId)) throw new BadRequestException('Unknown Chat channel.');
  }

  canObserve(channelId: string, source: string): boolean {
    this.require(channelId);
    return this.channels.find((item) => item.id === channelId)!.observes.includes(source);
  }

  source(db: Reader, workspaceId: string, conversationId: string): string {
    const session = db.select({ instanceId: chatConversationSessions.instanceId }).from(chatConversationSessions)
      .where(and(eq(chatConversationSessions.workspaceId, workspaceId), eq(chatConversationSessions.id, conversationId))).get();
    if (session) return session.instanceId;
    // Pre-lifecycle conversations keep their original transport until adopted by Chat.
    const route = db.select({ channel: externalChats.channel }).from(externalChats)
      .where(and(eq(externalChats.workspaceId, workspaceId), eq(externalChats.executionId, conversationId))).get();
    return route?.channel ?? 'web';
  }

  assertInput(db: Reader, workspaceId: string, conversationId: string, channelId: string): void {
    this.require(channelId);
    if (this.source(db, workspaceId, conversationId) !== channelId) throw new ConflictException('This conversation belongs to another Chat instance.');
  }

  observesExecution(db: Reader, channelId: string, executionId: string): boolean {
    const execution = db.select({ workspaceId: agentExecutions.workspaceId, agentId: agentExecutions.agentId, conversationId: agentExecutions.conversationId })
      .from(agentExecutions).where(eq(agentExecutions.id, executionId)).get();
    if (!execution) return false;
    const conversationId = execution.agentId === CHAT_AGENT_ID ? executionId : execution.conversationId;
    return Boolean(conversationId && this.canObserve(channelId, this.source(db, execution.workspaceId, conversationId)));
  }

  bindings(db: Reader, workspaceId: string, conversationId: string): ChatChannelBinding[] {
    const session = db.select({ state: chatConversationSessions.state }).from(chatConversationSessions)
      .where(and(eq(chatConversationSessions.workspaceId, workspaceId), eq(chatConversationSessions.id, conversationId))).get();
    if (session && session.state !== 'active') return [];
    const source = this.source(db, workspaceId, conversationId);
    return db.select({ id: externalChats.id, workspaceId: externalChats.workspaceId, channel: externalChats.channel, externalId: externalChats.externalId })
      .from(externalChats).where(and(eq(externalChats.workspaceId, workspaceId), eq(externalChats.executionId, conversationId))).all()
      .filter((route) => this.canObserve(route.channel, source))
      .map((route) => ({ ...route, conversationId }));
  }
}

// One catalog and routing policy shared by HTTP, Chat ports and durable transport delivery.
export const chatChannelManager = new ChatChannelManager();
