import { backgroundChatQuestions, listChatBackgroundTasks, readChatBackgroundProgress } from './chat-background-tasks';
import { conversationState } from './chat-conversation-lifecycle';
import { displayMessagesColumn, agentExecutionEvents, agentExecutions, chatConversationSessions, chatSubmissions, type Database } from '@worklite/db';

import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNull, lt, lte, sql, type SQL } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Request } from 'express';
import { CHAT_AGENT_ID, type AgentExecutionEventData, type AgentExecutionView, type ChatConversationList, type ChatConversationRecords, type ChatConversation, type ChatConversationView } from '@worklite/contracts';

import { channelReceipts, channelReceiptCount, submissionViews } from '../connections/chat-channel-records';
import { DATABASE } from '../../infrastructure/database.module';
import { WorkspaceService } from '../teams/teams.service';
import { WorkspaceResourcesService } from '../teams/team-resources.service';
import { AgentExecutionsService } from './agent-executions.service';
import { activeChatBackgroundExecutionIds, chatConversationStatus } from './chat-conversation-status';

@Injectable()
export class ChatConversationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly workspaces: WorkspaceService,
    private readonly executions: AgentExecutionsService,
    private readonly resources: WorkspaceResourcesService,
  ) {}

  /** Page persisted conversations and standalone tasks, without consulting channel routes. */
  async list(request: Request, query: { cursor?: string; search?: string }): Promise<ChatConversationList> {
    if (Object.keys(query).some((key) => key !== 'cursor' && key !== 'search')) throw new BadRequestException('Unsupported conversation query field.');
    const workspace = await this.workspaces.getWorkspace(request, 'personal');
    const search = query.search?.trim() || undefined;
    let boundary: { updatedAt: string; id: string } | null = null;
    if (query.cursor) {
      try { boundary = JSON.parse(Buffer.from(query.cursor, 'base64url').toString()) as { updatedAt: string; id: string }; }
      catch { throw new BadRequestException('Invalid conversation cursor.'); }
      if (!boundary || typeof boundary.updatedAt !== 'string' || typeof boundary.id !== 'string') throw new BadRequestException('Invalid conversation cursor.');
    }
    const boundaryMs = boundary ? Date.parse(boundary.updatedAt) : null;
    if (boundaryMs !== null && !Number.isFinite(boundaryMs)) throw new BadRequestException('Invalid conversation cursor.');
    const window = boundary && boundaryMs !== null ? { ms: boundaryMs, id: boundary.id } : null;

    const rows = await pageWindow(window, agentExecutions.updatedAt, true, (bound, limit) => {
      const statement = this.db.select({
        id: agentExecutions.id,
        status: agentExecutions.status,
        state: chatConversationSessions.state,
        title: sql<string>`coalesce(json_extract(${displayMessagesColumn}, '$[0].content'), '')`,
        createdAt: agentExecutions.createdAt,
        updatedAt: agentExecutions.updatedAt,
      }).from(agentExecutions)
        .leftJoin(chatConversationSessions, and(eq(chatConversationSessions.id, agentExecutions.id), eq(chatConversationSessions.workspaceId, agentExecutions.workspaceId)))
        .where(and(eq(agentExecutions.workspaceId, workspace.id), eq(agentExecutions.agentId, CHAT_AGENT_ID),
          search ? sql`${displayMessagesColumn} like ${`%${search}%`}` : undefined,
          bound)).orderBy(desc(agentExecutions.updatedAt), desc(agentExecutions.id));
      return limit === undefined ? statement : statement.limit(limit);
    });
    const activeBackground = await activeChatBackgroundExecutionIds(this.db, workspace.id, rows.map((row) => row.id));
    const waiting = new Set(backgroundChatQuestions(this.db, workspace.id, rows.map((row) => row.id)).map((row) => row.conversationId));
    const items: ChatConversation[] = rows.map((row) => ({
      id: row.id, state: row.state ?? 'active', executionId: row.id, title: row.title, status: chatConversationStatus(row.status, activeBackground.has(row.id), waiting.has(row.id)),
      createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    }));
    const tasks = await pageWindow(window, chatSubmissions.updatedAt, !search, (bound, limit) => {
      const statement = this.db.select().from(chatSubmissions).where(and(eq(chatSubmissions.workspaceId, workspace.id), isNull(chatSubmissions.executionId), isNull(chatSubmissions.chatId), sql`${chatSubmissions.reference} is not null`, bound))
        .orderBy(desc(chatSubmissions.updatedAt), desc(chatSubmissions.id));
      return limit === undefined ? statement : statement.limit(limit);
    });
    for (const task of tasks) {
      if (search && !task.message.toLowerCase().includes(search.toLowerCase())) continue;
      items.push({ id: task.id, executionId: null, title: task.message,
        status: task.error ? 'failed' : 'task', createdAt: task.createdAt.toISOString(), updatedAt: task.updatedAt.toISOString() });
    }
    // The SQL windows only narrow the candidates; this filter and sort decide the page exactly as before.
    const filtered = items.filter((item) => (!boundary ||
      item.updatedAt < boundary.updatedAt || item.updatedAt === boundary.updatedAt && item.id.localeCompare(boundary.id) < 0))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
    const page = filtered.slice(0, 50);
    const last = page.at(-1);
    return { items: page, nextCursor: filtered.length > page.length && last ? Buffer.from(JSON.stringify({ updatedAt: last.updatedAt, id: last.id })).toString('base64url') : null };
  }

  async get(request: Request, id: string): Promise<ChatConversationView> {
    const workspace = await this.workspaces.getWorkspace(request, 'personal');
    const [row] = await this.db.select({ id: agentExecutions.id }).from(agentExecutions).where(and(eq(agentExecutions.id, id), eq(agentExecutions.workspaceId, workspace.id), eq(agentExecutions.agentId, CHAT_AGENT_ID))).limit(1);
    const [standalone] = !row ? await this.db.select().from(chatSubmissions).where(and(eq(chatSubmissions.id, id), eq(chatSubmissions.workspaceId, workspace.id), isNull(chatSubmissions.executionId), isNull(chatSubmissions.chatId))).limit(1) : [];
    if (!row && !standalone) throw new NotFoundException('Chat conversation not found.');
    const execution = row ? await this.executions.get(request, 'personal', CHAT_AGENT_ID, row.id) : null;
    // The conversation read model retains streamed text that an interrupted turn never committed
    // to displayMessages. It does not alter model context or scheduler state, and only an
    // interrupted turn can hold such deltas, so settled and live turns skip the event scan.
    if (execution && (execution.status === 'failed' || execution.status === 'cancelled')) {
      const savedIds = new Set(execution.messages.map((message) => message.id));
      const partial = new Map<string, typeof execution.messages[number]>();
      const deltas = await this.db.select().from(agentExecutionEvents).where(and(eq(agentExecutionEvents.executionId, execution.id), eq(agentExecutionEvents.kind, 'message_delta'))).orderBy(agentExecutionEvents.sequence);
      for (const event of deltas) {
        const data = event.data as AgentExecutionEventData;
        if (data.kind !== 'message_delta' || savedIds.has(data.messageId)) continue;
        const message = partial.get(data.messageId) ?? { id: data.messageId, role: 'assistant' as const, content: '', createdAt: event.createdAt.toISOString() };
        message.content += data.delta;
        if (data.progressReport) message.progressReport = data.progressReport;
        partial.set(message.id, message);
      }
      execution.messages = [...execution.messages, ...partial.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    }
    const pendingReceipts = row ? channelReceipts(this.db, workspace.id, row.id, { pending: true }).reverse()
      .map((receipt) => ({ id: receipt.id, text: receipt.payload.text as string, status: receipt.status as 'queued' | 'failed', error: receipt.error, createdAt: receipt.createdAt })) : [];
    const conversation: ChatConversation = {
      id, ...(execution ? { state: conversationState(this.db, workspace.id, id) } : {}), executionId: execution?.id ?? null,
      title: execution?.messages.find((message) => message.role === 'user')?.content ?? standalone?.message ?? '',
      status: execution?.conversationStatus ?? execution?.status ?? (standalone!.error ? 'failed' : 'task'),
      createdAt: execution?.createdAt ?? standalone!.createdAt.toISOString(), updatedAt: execution?.updatedAt ?? standalone!.updatedAt.toISOString(),
    };
    const submissions = await this.db.select().from(chatSubmissions).where(and(eq(chatSubmissions.workspaceId, workspace.id),
      standalone ? eq(chatSubmissions.id, standalone.id) : eq(chatSubmissions.executionId, row.id),
    )).orderBy(chatSubmissions.createdAt);
    return { conversation, execution, pendingReceipts, submissions: submissionViews(this.db, workspace.id, submissions) };
  }

  async records(request: Request, id: string): Promise<ChatConversationRecords> {
    const workspace = await this.workspaces.getWorkspace(request, 'personal');
    const { conversation, execution, submissions } = await this.get(request, id);
    const receipts = conversation.executionId ? channelReceipts(this.db, workspace.id, conversation.executionId, { limit: RECORD_RECEIPT_LIMIT }).reverse() : [];
    const receiptsTotal = conversation.executionId ? channelReceiptCount(this.db, workspace.id, conversation.executionId) : 0;
    return {
      conversation,
      execution,
      events: conversation.executionId ? await this.executions.recordsEvents(request, 'personal', CHAT_AGENT_ID, conversation.executionId) : [],
      receipts,
      receiptsTotal,
      submissions,
      deliveries: [],
    };
  }

  async backgroundTasks(request: Request, id: string, cursor?: string) {
    const workspace = await this.workspaces.getWorkspace(request, 'personal');
    const conversation = this.db.select({ id: agentExecutions.id }).from(agentExecutions)
      .where(and(eq(agentExecutions.workspaceId, workspace.id), eq(agentExecutions.agentId, CHAT_AGENT_ID), eq(agentExecutions.id, id))).get();
    if (!conversation) throw new NotFoundException('Chat conversation not found.');
    return listChatBackgroundTasks(this.db, workspace.id, id, cursor);
  }

  async backgroundProgress(request: Request, id: string, taskId?: string) {
    const workspace = await this.workspaces.getWorkspace(request, 'personal');
    const conversation = this.db.select({ id: agentExecutions.id }).from(agentExecutions)
      .where(and(eq(agentExecutions.workspaceId, workspace.id), eq(agentExecutions.agentId, CHAT_AGENT_ID), eq(agentExecutions.id, id))).get();
    if (!conversation) throw new NotFoundException('Chat conversation not found.');
    return readChatBackgroundProgress(this.db, workspace.id, id, taskId);
  }

  async summarize(request: Request, id: string): Promise<AgentExecutionView> {
    await this.get(request, id);
    throw new BadRequestException('对话压缩已停用，原始历史保持不变。');
  }

}

const CONVERSATION_PAGE_SIZE = 50;
const RECORD_RECEIPT_LIMIT = 500;

/**
 * Reads the rows of one conversation-list source that can appear on the requested page.
 *
 * The page order compares updatedAt first and then ids with localeCompare, which SQL
 * cannot reproduce, so ids are never compared in SQL. With a cursor, every row sharing the
 * cursor's updatedAt is read and the caller's filter decides among them; below it, one
 * page plus one row is read, and when that cut falls inside a group of equal updatedAt
 * values the whole group is read as well. `bounded` false reads every row at or below the
 * cursor, for sources whose remaining filter runs in JS.
 */
async function pageWindow<T extends { id: string; updatedAt: Date }>(
  window: { ms: number; id: string } | null,
  column: SQLiteColumn,
  bounded: boolean,
  read: (bound: SQL | undefined, limit: number | undefined) => PromiseLike<T[]>,
): Promise<T[]> {
  const at = window ? new Date(window.ms) : null;
  if (!bounded) return read(at ? lte(column, at) : undefined, undefined);
  const rows = [...(at ? await read(eq(column, at), undefined) : [])];
  const below = await read(at ? lt(column, at) : undefined, CONVERSATION_PAGE_SIZE + 1);
  rows.push(...below);
  if (below.length > CONVERSATION_PAGE_SIZE) rows.push(...await read(eq(column, below.at(-1)!.updatedAt), undefined));
  const seen = new Set<string>();
  return rows.filter((row) => !seen.has(row.id) && Boolean(seen.add(row.id)));
}
