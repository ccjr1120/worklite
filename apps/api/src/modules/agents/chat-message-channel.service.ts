import { Inject, Injectable, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { CHAT_AGENT_ID, SEND_CHAT_MESSAGE_TOOL, chatProgressText, type AgentExecutionEvent, type AgentExecutionEventData, type ChatAgentMessage, type ChatMessageInput } from '@worklite/contracts';
import { agentExecutionColumns, agentExecutionEvents, agentExecutions, agents, artifacts, auditLogs, chatChannels, chatSubmissions, externalChats, executionUpdates, appendExecutionMessages, type Database, type StoredAgentDisplayMessage } from '@worklite/db';
import { DATABASE } from '../../infrastructure/database.module';
import { LocalFileArtifactsService } from '../artifacts/local-file-artifacts.service';
import { platformInputIssues } from './platform-failure';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
function contentHash(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item);
  return createHash('sha256').update(canonical ?? '').digest('hex');
}
type Receipt = { status: 'accepted' | 'rejected'; seq: number; reason?: string; messageId?: string; merged?: boolean };
export type ChatMessageSource = { workspaceId: string; executionId: string; agentName?: string; seq?: number };
export function openConversationReportWindow(tx: Transaction, workspaceId: string, executionId: string, beforeMessages: StoredAgentDisplayMessage[], agentMessageId?: string, deliverAfter?: string, agentMessageSeq?: number): void {
  const chats = tx.select().from(externalChats).where(and(eq(externalChats.workspaceId, workspaceId), eq(externalChats.executionId, executionId))).all();
  for (const chat of chats) {
    const pending = agentMessageId ? tx.select().from(chatSubmissions).where(and(eq(chatSubmissions.chatId, chat.id), eq(chatSubmissions.executionId, executionId), eq(chatSubmissions.settled, false), sql`json_extract(${chatSubmissions.reference}, '$.agentMessageId') = ${agentMessageId}`)).get() : undefined;
    if (pending?.reference?.kind === 'conversation') {
      tx.update(chatSubmissions).set({ reference: { ...pending.reference, agentMessageSeq, deliverAfter }, updatedAt: new Date() }).where(eq(chatSubmissions.id, pending.id)).run();
      continue;
    }
    tx.insert(chatSubmissions).values({ id: `report_${randomUUID()}`, workspaceId, chatId: chat.id, executionId, message: '', target: { kind: 'conversation' },
      reference: { kind: 'conversation', executionId, afterMessageId: beforeMessages.at(-1)?.id ?? null, afterSequence: 0, ...(agentMessageId ? { agentMessageId, deliverAfter, agentMessageSeq } : {}) },
    }).run();
  }
}

/** A server-bound port. Caller input can never select a workspace, execution or conversation. */
@Injectable()
export class ChatMessageChannelService {
  private readonly listeners = new Set<(event: AgentExecutionEvent) => void>();
  private readonly waiters = new Map<string, { resolve: (answer: string) => void; promise: Promise<string> }>();
  constructor(@Inject(DATABASE) private readonly db: Database, @Optional() private readonly localFiles?: LocalFileArtifactsService) {}
  subscribe(listener: (event: AgentExecutionEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private emit(event: AgentExecutionEvent) { for (const listener of this.listeners) listener(event); }

  private readonly sends = new Map<string, Promise<Receipt>>();
  send(source: ChatMessageSource, raw: unknown): Promise<Receipt> {
    const key = `${source.workspaceId}:${source.executionId}`;
    const previous = this.sends.get(key) ?? Promise.resolve({ status: 'accepted' as const, seq: 0 });
    const next = previous.catch(() => undefined).then(() => this.accept(source, raw));
    this.sends.set(key, next);
    void next.finally(() => { if (this.sends.get(key) === next) this.sends.delete(key); }).catch(() => undefined);
    return next;
  }

  private async accept(source: ChatMessageSource, raw: unknown): Promise<Receipt> {
    const hash = contentHash(raw);
    const rejected = (reason: string, seq = 0): Receipt => {
      this.db.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId: source.workspaceId, action: 'chat_message.rejected', resource: source.executionId, metadata: { reason, seq, hash } }).run();
      return { status: 'rejected', reason, seq };
    };
    if (platformInputIssues(raw, SEND_CHAT_MESSAGE_TOOL.inputSchema).length) return rejected('invalid_schema');
    let input = raw as ChatMessageInput;
    const strings = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
    if (strings(input).some((value) => Buffer.byteLength(value, 'utf8') > 3500)) return rejected('message_too_large');
    const key = input.dedupeKey ?? contentHash({ format: input.format, payload: input.payload });
    const receiptId = `chat_message:${createHash('sha256').update(`${source.workspaceId}:${source.executionId}:${key}`).digest('hex')}`;
    const prior = this.db.select().from(auditLogs).where(eq(auditLogs.id, receiptId)).get();
    if (prior) return prior.metadata.receipt as Receipt;
    const owner = this.db.select({ agentId: agentExecutions.agentId }).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, source.workspaceId), eq(agentExecutions.id, source.executionId))).get();
    if (!owner) return rejected('execution_unavailable');
    if (owner.agentId !== CHAT_AGENT_ID && !this.db.select({ id: auditLogs.id }).from(auditLogs).where(and(eq(auditLogs.workspaceId, source.workspaceId), eq(auditLogs.resource, source.executionId), eq(auditLogs.action, 'chat_agent.dispatched'))).get()) return rejected('channel_unbound');
    let imported: string | undefined;
    // File registration uses the existing checked local-file importer; retries reuse its persisted id.
    if (input.format === 'artifact' && input.payload.path) {
      const registrationId = `${receiptId}:artifact`;
      const saved = this.db.select().from(auditLogs).where(eq(auditLogs.id, registrationId)).get();
      if (saved) imported = saved.metadata.artifactId as string;
      else {
        if (!this.localFiles) return rejected('artifact_import_unavailable');
        try {
          imported = (await this.localFiles.importFiles(source.workspaceId, { files: [{ path: input.payload.path }] })).files[0]!.id;
          this.db.insert(auditLogs).values({ id: registrationId, workspaceId: source.workspaceId, action: 'chat_message.artifact_registered', resource: source.executionId, metadata: { artifactId: imported } }).run();
        } catch { return rejected('artifact_import_failed'); }
      }
    }
    let emitted: AgentExecutionEvent | undefined;
    const receipt = this.db.transaction((tx): Receipt => {
      const previous = tx.select().from(auditLogs).where(eq(auditLogs.id, receiptId)).get();
      if (previous) return previous.metadata.receipt as Receipt;
      const execution = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, source.workspaceId), eq(agentExecutions.id, source.executionId))).get();
      if (!execution) return rejected('execution_unavailable');
      const binding = tx.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, source.workspaceId), eq(auditLogs.resource, source.executionId), eq(auditLogs.action, 'chat_agent.dispatched'))).get();
      const conversationId = execution.agentId === CHAT_AGENT_ID ? execution.id : binding?.metadata.conversationId;
      if (typeof conversationId !== 'string') return rejected('channel_unbound');
      const conversation = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, source.workspaceId), eq(agentExecutions.id, conversationId), eq(agentExecutions.agentId, CHAT_AGENT_ID))).get();
      if (!conversation) return rejected('conversation_unavailable');
      const chats = tx.select().from(externalChats).where(and(eq(externalChats.workspaceId, source.workspaceId), eq(externalChats.executionId, conversationId))).all();
      if (chats.some((chat) => chat.channel === 'wechat' && !chat.contextToken)) return rejected('channel_expired');
      const configuration = tx.select().from(chatChannels).where(eq(chatChannels.workspaceId, source.workspaceId)).get();
      for (const chat of chats) {
        if (configuration && !(chat.channel === 'wechat' ? configuration.wechatEnabled : configuration.feishuEnabled)) return rejected('channel_unbound');
        if (configuration && (chat.channel === 'wechat' ? configuration.wechatStatus : configuration.feishuStatus) === 'error') return rejected('channel_expired');
      }
      const late = ['completed', 'failed', 'cancelled'].includes(execution.status);
      if (late && (input.format === 'result' || input.format === 'question')) return rejected('execution_terminal');
      if (input.format === 'question' && execution.id !== conversation.id && conversation.status === 'running') return rejected('conversation_busy');
      if (input.format === 'question' && (conversation.pendingQuestion || execution.pendingQuestion)) return rejected('question_already_pending');
      const last = tx.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, source.workspaceId), eq(auditLogs.resource, source.executionId), eq(auditLogs.action, 'chat_message.sent'))).orderBy(desc(auditLogs.createdAt), desc(auditLogs.id)).all();
      const lastSeq = Math.max(0, ...last.map((row) => Number(row.metadata.seq) || 0));
      if (source.seq !== undefined && source.seq <= lastSeq) return rejected('out_of_order', source.seq);
      const seq = source.seq ?? lastSeq + 1;
      const lastProgress = last.find((row) => row.metadata.format === 'progress');
      const merged = input.format === 'progress' && !!lastProgress && Date.now() - Number(lastProgress.metadata.publishedAt ?? lastProgress.createdAt.getTime()) < 60_000;
      if (merged && input.format === 'progress') {
        const previous = conversation.displayMessages.find((message) => message.id === lastProgress!.metadata.messageId)?.progressReport;
        const items = new Map((previous?.items ?? []).map((item) => [`${item.kind}:${item.id}`, item]));
        for (const item of input.payload.items) items.set(`${item.kind}:${item.id}`, item);
        input = { ...input, payload: { ...input.payload, items: [...items.values()] } };
      }
      let content = '';
      if (input.format === 'note' || input.format === 'result') content = input.payload.text;
      if (input.format === 'progress') content = chatProgressText(input.payload, new Date().toISOString());
      if (input.format === 'question') content = [input.payload.question, ...(input.payload.options ?? []).map((option, index) => `${index + 1}. ${option}`)].join('\n');
      const ids = input.format === 'artifact' ? [imported ?? input.payload.artifactId!] : input.format === 'result' ? input.payload.attachments ?? [] : [];
      for (const id of ids) {
        const artifact = tx.select().from(artifacts).where(and(eq(artifacts.workspaceId, source.workspaceId), eq(artifacts.id, id))).get();
        if (!artifact) return rejected('artifact_unavailable');
        const name = artifact.name.replace(/[[\]\\\r\n]/g, '_');
        content += `\n\n${artifact.format === 'image' ? '!' : ''}[${name}](/api/artifacts/${artifact.id}/content?download=true)`;
      }
      if (input.format === 'artifact' && input.payload.caption) content = `${input.payload.caption}\n${content.trim()}`;
      if (input.format === 'question' && Buffer.byteLength(content) > 3500) return rejected('message_too_large');
      const agentName = source.agentName ?? tx.select({ name: agents.name }).from(agents).where(eq(agents.id, execution.agentId)).get()?.name ?? execution.agentId;
      const previousId = merged ? lastProgress!.metadata.messageId as string : undefined;
      const messageId = previousId ?? `msg_${randomUUID()}`;
      const envelope: ChatAgentMessage = { ...input, agentName, executionId: execution.id, seq, late, ...(merged ? { merged: true } : {}) };
      const message: StoredAgentDisplayMessage = { id: messageId, role: 'assistant', content: content.trim(), createdAt: new Date().toISOString(), agentMessage: envelope, ...(input.format === 'progress' ? { progressReport: input.payload } : {}) };
      const existing = conversation.displayMessages.find((item) => item.id === previousId);
      if (existing?.agentMessage && existing.agentMessage.seq >= seq) return rejected('out_of_order', seq);
      tx.update(agentExecutions).set(executionUpdates(conversationId, { displayMessages: existing ? conversation.displayMessages.map((item) => item.id === messageId ? message : item) : appendExecutionMessages(conversationId, 'display', [message]), updatedAt: new Date() })).where(eq(agentExecutions.id, conversationId)).run();
      if (input.format === 'question') {
        const question = { id: messageId, chatMessageExecutionId: execution.id, question: input.payload.question, options: input.payload.options ?? [], recovery: input.payload.recovery, createdAt: message.createdAt };
        // Both the event and the pending question/state are committed or rolled back together.
        for (const id of new Set([conversationId, execution.id])) tx.update(agentExecutions).set({ status: 'waiting_for_input', pendingQuestion: question, updatedAt: new Date() }).where(eq(agentExecutions.id, id)).run();
      }
      const data: AgentExecutionEventData = { kind: 'agent_message', messageId, content: message.content, ...envelope };
      const row = tx.insert(agentExecutionEvents).values({ executionId: conversationId, sequence: sql`coalesce((select max(sequence) from agent_execution_events where execution_id = ${conversationId}), 0) + 1`, kind: 'agent_message', data }).returning().get()!;
      emitted = { executionId: conversationId, sequence: row.sequence, data, createdAt: row.createdAt.toISOString() };
      openConversationReportWindow(tx, source.workspaceId, conversationId, conversation.displayMessages, messageId, merged ? new Date(Number(lastProgress!.metadata.publishedAt ?? lastProgress!.createdAt.getTime()) + 60_000).toISOString() : undefined, seq);
      const result: Receipt = { status: 'accepted', seq, messageId, ...(merged ? { merged: true } : {}) };
      tx.insert(auditLogs).values({ id: receiptId, createdAt: new Date(), workspaceId: source.workspaceId, action: 'chat_message.sent', resource: execution.id, metadata: { seq, format: input.format, dedupeKey: key, messageId, conversationId, previousStatus: conversation.status, receipt: result, late, publishedAt: merged ? lastProgress!.metadata.publishedAt ?? lastProgress!.createdAt.getTime() : Date.now() } }).run();
      return result;
    }, { behavior: 'immediate' });
    if (emitted) this.emit(emitted);
    return receipt;
  }

  async execute(source: ChatMessageSource, input: unknown, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const receipt = await this.send(source, input);
    if (receipt.status !== 'accepted' || (input as ChatMessageInput).format !== 'question') return JSON.stringify(receipt);
    const savedAnswer = this.db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, source.workspaceId), eq(auditLogs.resource, source.executionId), eq(auditLogs.action, 'chat_message.answered'), sql`json_extract(${auditLogs.metadata}, '$.questionId') = ${receipt.messageId!}`)).get();
    if (savedAnswer) return JSON.stringify({ ...receipt, answer: savedAnswer.metadata.answer });
    const pending = this.db.select({ question: agentExecutions.pendingQuestion }).from(agentExecutions).where(eq(agentExecutions.id, source.executionId)).get();
    if (pending?.question?.id !== receipt.messageId) return JSON.stringify({ status: 'rejected', reason: 'question_no_longer_pending', seq: receipt.seq });
    let waiter = this.waiters.get(receipt.messageId!);
    if (!waiter) {
      let resolveAnswer!: (answer: string) => void;
      const promise = new Promise<string>((resolve, reject) => {
        resolveAnswer = resolve;
        const abort = () => { this.waiters.delete(receipt.messageId!); reject(signal.reason); };
        resolveAnswer = (answer) => { signal.removeEventListener('abort', abort); resolve(answer); };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      waiter = { resolve: resolveAnswer, promise };
      this.waiters.set(receipt.messageId!, waiter);
    }
    const answer = await waiter.promise;
    return JSON.stringify({ ...receipt, answer });
  }

  retireQuestion(workspaceId: string, executionId: string): void {
    const rows = this.db.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), sql`json_extract(${agentExecutions.pendingQuestion}, '$.chatMessageExecutionId') = ${executionId}`)).all();
    for (const row of rows) {
      if (row.id === executionId) continue;
      const sent = this.db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.action, 'chat_message.sent'), sql`json_extract(${auditLogs.metadata}, '$.messageId') = ${row.pendingQuestion!.id}`)).get();
      this.db.update(agentExecutions).set({ status: (sent?.metadata.previousStatus as (typeof agentExecutions.$inferSelect)['status']) ?? 'completed', pendingQuestion: null, updatedAt: new Date() }).where(eq(agentExecutions.id, row.id)).run();
    }
  }

  answer(workspaceId: string, conversationId: string, questionId: string, answer: string, accept?: (tx: Transaction) => void): void {
    const waiter = this.waiters.get(questionId);
    if (!waiter) throw new Error('This delivery question has no active Agent session.');
    this.db.transaction((tx) => {
      const conversation = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.id, conversationId), eq(agentExecutions.workspaceId, workspaceId))).get();
      const question = conversation?.pendingQuestion;
      if (!question?.chatMessageExecutionId || question.id !== questionId || conversation?.status !== 'waiting_for_input') throw new Error('This question is no longer pending.');
      const sent = tx.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.action, 'chat_message.sent'), sql`json_extract(${auditLogs.metadata}, '$.messageId') = ${questionId}`)).get();
      for (const id of new Set([conversationId, question.chatMessageExecutionId])) tx.update(agentExecutions).set({ status: id !== conversationId || id === question.chatMessageExecutionId ? 'running' : (sent?.metadata.previousStatus as (typeof agentExecutions.$inferSelect)['status'] ?? 'completed'), pendingQuestion: null, updatedAt: new Date() }).where(eq(agentExecutions.id, id)).run();
      accept?.(tx);
      tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'chat_message.answered', resource: question.chatMessageExecutionId, metadata: { questionId, answer } }).run();
    });
    this.waiters.delete(questionId); waiter.resolve(answer);
  }
}
