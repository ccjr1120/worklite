import { backgroundAgentBinding, backgroundChatQuestions, saveChatTaskProgress } from './chat-background-tasks';
import { conversationState } from './chat-conversation-lifecycle';
import { ConflictException, Inject, Injectable, Optional, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { CHAT_AGENT_ID, CHAT_MESSAGE_MAX_BYTES, SEND_CHAT_MESSAGE_TOOL, chatProgressText, type AgentExecutionEvent, type AgentExecutionEventData, type ChatAgentMessage, type ChatMessageInput } from '@worklite/contracts';
import { chatBackgroundTasks, agentExecutionColumns, agentExecutionEvents, agentExecutions, chatProjectTasks, chatProjectTaskSubscriptions, agents, artifacts, auditLogs, executionUpdates, appendExecutionMessages, type Database, type StoredAgentDisplayMessage } from '@worklite/db';
import { openConversationReportWindow } from '../connections/chat-channel-routing';
import { DATABASE } from '../../infrastructure/database.module';
import { LocalFileArtifactsService } from '../artifacts/local-file-artifacts.service';
import { platformInputIssues } from './platform-failure';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
function contentHash(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item);
  return createHash('sha256').update(canonical ?? '').digest('hex');
}
type DeliveryOptions = { onAccepted: (event: AgentExecutionEvent) => void; questionScope: string };
type Receipt = { status: 'accepted' | 'rejected'; seq: number; reason?: string; messageId?: string; merged?: boolean };
type ChatMessageSource = { workspaceId: string; executionId: string; backgroundTaskId?: string; agentName?: string; seq?: number; projectTaskId?: string; subscriptionId?: string };
/** A server-bound port. Caller input can never select a workspace, execution or conversation. */
@Injectable()
export class ChatMessageChannelService {
  private readonly listeners = new Set<(event: AgentExecutionEvent) => void>();
  private readonly deferredQuestions = new Set<(source: ChatMessageSource) => void>();
  private readonly asking = new Set<string>();
  private readonly waiters = new Map<string, { resolve: (answer: string) => void; promise: Promise<string> }>();
  constructor(@Inject(DATABASE) private readonly db: Database, @Optional() private readonly localFiles?: LocalFileArtifactsService) {}
  subscribe(listener: (event: AgentExecutionEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  subscribeDeferredQuestions(listener: (source: ChatMessageSource) => void) {
    this.deferredQuestions.add(listener);
    return () => this.deferredQuestions.delete(listener);
  }
  private readonly logger = new Logger(ChatMessageChannelService.name);
  private emit(event: AgentExecutionEvent) { for (const listener of this.listeners) { try { listener(event); } catch (error) { this.logger.warn(`Chat subscriber failed: ${String(error)}`); } } }

  private readonly sends = new Map<string, Promise<Receipt>>();
  send(source: ChatMessageSource, raw: unknown, options?: DeliveryOptions): Promise<Receipt> {
    const key = `${source.workspaceId}:${source.executionId}`;
    const previous = this.sends.get(key) ?? Promise.resolve({ status: 'accepted' as const, seq: 0 });
    const next = previous.catch(() => undefined).then(() => this.accept(source, raw, options));
    this.sends.set(key, next);
    void next.finally(() => { if (this.sends.get(key) === next) this.sends.delete(key); }).catch(() => undefined);
    return next;
  }

  private async accept(source: ChatMessageSource, raw: unknown, options?: DeliveryOptions): Promise<Receipt> {
    const hash = contentHash(raw);
    const rejected = (reason: string, seq = 0): Receipt => {
      this.db.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId: source.workspaceId, action: 'chat_message.rejected', resource: source.executionId, metadata: { reason, seq, hash } }).run();
      return { status: 'rejected', reason, seq };
    };
    if (platformInputIssues(raw, SEND_CHAT_MESSAGE_TOOL.inputSchema).length) return rejected('invalid_schema');
    let input = raw as ChatMessageInput;
    const strings = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
    if (strings(input).some((value) => Buffer.byteLength(value, 'utf8') > CHAT_MESSAGE_MAX_BYTES)) return rejected('message_too_large');
    const key = input.dedupeKey ?? contentHash({ format: input.format, payload: input.payload });
    // A question in a new turn must require a new answer, even if the tool reused its wording or key.
    const receiptKey = input.format === 'question' && options ? `${options.questionScope}:${key}` : key;
    const receiptId = `chat_message:${createHash('sha256').update(`${source.workspaceId}:${source.backgroundTaskId ?? source.executionId}:${receiptKey}`).digest('hex')}`;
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
    let deferQuestion = false;
    const receipt = this.db.transaction((tx): Receipt => {
      const previous = tx.select().from(auditLogs).where(eq(auditLogs.id, receiptId)).get();
      if (previous) return previous.metadata.receipt as Receipt;
      const execution = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, source.workspaceId), eq(agentExecutions.id, source.executionId))).get();
      if (!execution) return rejected('execution_unavailable');
      const backgroundTask = source.backgroundTaskId ? tx.select().from(chatBackgroundTasks).where(and(
        eq(chatBackgroundTasks.id, source.backgroundTaskId), eq(chatBackgroundTasks.workspaceId, source.workspaceId), eq(chatBackgroundTasks.executionId, source.executionId))).get() : undefined;
      if (source.backgroundTaskId && !backgroundTask) return rejected('task_unavailable');
      const binding = tx.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, source.workspaceId), eq(auditLogs.resource, source.executionId), eq(auditLogs.action, 'chat_agent.dispatched'))).get();
      const task = source.projectTaskId ? tx.select({ executionId: chatProjectTasks.executionId }).from(chatProjectTasks)
        .where(and(eq(chatProjectTasks.id, source.projectTaskId), eq(chatProjectTasks.workspaceId, source.workspaceId))).get() : undefined;
      if (source.projectTaskId && !task) return rejected('task_unavailable');
      if (source.subscriptionId && !tx.select({ id: chatProjectTaskSubscriptions.id }).from(chatProjectTaskSubscriptions)
        .where(and(eq(chatProjectTaskSubscriptions.id, source.subscriptionId), eq(chatProjectTaskSubscriptions.workspaceId, source.workspaceId), eq(chatProjectTaskSubscriptions.subscriberExecutionId, source.executionId))).get()) return rejected('subscription_unavailable');
      const conversationId = (task && !source.subscriptionId ? task.executionId : undefined) ?? execution.conversationId ?? (execution.agentId === CHAT_AGENT_ID ? execution.id : binding?.metadata.conversationId);
      if (typeof conversationId !== 'string') return rejected('channel_unbound');
      const conversation = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, source.workspaceId), eq(agentExecutions.id, conversationId), eq(agentExecutions.agentId, CHAT_AGENT_ID))).get();
      if (!conversation) return rejected('conversation_unavailable');
      if (conversationState(tx, source.workspaceId, conversationId) !== 'active') return rejected('conversation_closed');
      const late = ['completed', 'failed', 'cancelled'].includes(execution.status) || !!backgroundTask && ['completed', 'failed', 'cancelled'].includes(backgroundTask.status);
      if (late && (input.format === 'result' || input.format === 'question')) return rejected('execution_terminal');
      if (input.format === 'question' && execution.pendingQuestion) return rejected('question_already_pending');
      const last = tx.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, source.workspaceId), eq(auditLogs.resource, source.executionId), eq(auditLogs.action, 'chat_message.sent'))).orderBy(desc(auditLogs.createdAt), desc(auditLogs.id)).all();
      const lastSeq = Math.max(0, ...last.map((row) => Number(row.metadata.seq) || 0));
      if (source.seq !== undefined && source.seq <= lastSeq) return rejected('out_of_order', source.seq);
      const seq = source.seq ?? lastSeq + 1;
      const progressUpdate = input.format === 'progress' ? input.payload : undefined;
      const progressTaskId = progressUpdate && !source.projectTaskId
        ? backgroundTask?.id ?? (execution.agentId !== CHAT_AGENT_ID && binding ? execution.id : undefined)
        : undefined;
      const lastProgress = last.find((row) => row.metadata.format === 'progress' && row.metadata.conversationId === conversationId && row.metadata.backgroundTaskId === source.backgroundTaskId);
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
      if ((input.format === 'result' && !content.trim()) || (input.format === 'question' && !input.payload.question.trim())) return rejected('invalid_schema');
      if (input.format === 'question' && Buffer.byteLength(content) > CHAT_MESSAGE_MAX_BYTES) return rejected('message_too_large');
      const agentName = source.agentName ?? tx.select({ name: agents.name }).from(agents).where(eq(agents.id, execution.agentId)).get()?.name ?? execution.agentId;
      const previousId = merged ? lastProgress!.metadata.messageId as string : undefined;
      const messageId = previousId ?? `msg_${randomUUID()}`;
      const envelope: ChatAgentMessage = { ...input, agentName, executionId: execution.id, ...(progressTaskId ? { backgroundTaskId: progressTaskId } : source.backgroundTaskId ? { backgroundTaskId: source.backgroundTaskId } : {}), seq, late, ...(merged ? { merged: true } : {}) };
      const now = new Date();
      const userMessage = execution.displayMessages.filter((message) => message.role === 'user').at(-1);
      const startedAt = userMessage ? Date.parse(userMessage.createdAt) : execution.id === conversationId ? NaN : execution.createdAt.getTime();
      const replyDurationMs = Number.isFinite(startedAt) ? Math.max(0, now.getTime() - startedAt) : undefined;
      const message: StoredAgentDisplayMessage = { id: messageId, role: 'assistant', content: content.trim(), createdAt: now.toISOString(), replyDurationMs, agentMessage: envelope, ...(input.format === 'progress' ? { progressReport: input.payload } : {}) };
      const existing = conversation.displayMessages.find((item) => item.id === previousId);
      if (existing?.agentMessage && existing.agentMessage.seq >= seq) return rejected('out_of_order', seq);
      if (progressTaskId && progressUpdate) saveChatTaskProgress(tx, source.workspaceId, execution.id, progressTaskId, progressUpdate, now);
      if (input.format === 'question') {
        const question = { id: messageId, chatMessageExecutionId: execution.id, question: input.payload.question, options: input.payload.options ?? [], recovery: input.payload.recovery, createdAt: message.createdAt };
        deferQuestion = execution.id !== conversationId && (binding?.metadata.questionMode === 'chat'
          || !!conversation.pendingQuestion || backgroundChatQuestions(tx, source.workspaceId, [conversationId]).length > 0);
        tx.update(agentExecutions).set({ status: 'waiting_for_input', pendingQuestion: question, updatedAt: now }).where(eq(agentExecutions.id, execution.id)).run();
      }
      if (!deferQuestion) {
        tx.update(agentExecutions).set(executionUpdates(conversationId, { displayMessages: existing ? conversation.displayMessages.map((item) => item.id === messageId ? message : item) : appendExecutionMessages(conversationId, 'display', [message]), updatedAt: now })).where(eq(agentExecutions.id, conversationId)).run();
        const data: AgentExecutionEventData = { kind: 'agent_message', messageId, content: message.content, replyDurationMs, ...envelope };
        emitted = this.recordMessageEvent(tx, conversationId, data);
        openConversationReportWindow(tx, source.workspaceId, conversationId, conversation.displayMessages, messageId, merged ? new Date(Number(lastProgress!.metadata.publishedAt ?? lastProgress!.createdAt.getTime()) + 60_000).toISOString() : undefined, seq);
      }
      const result: Receipt = { status: 'accepted', seq, messageId, ...(merged ? { merged: true } : {}) };
      tx.insert(auditLogs).values({ id: receiptId, createdAt: new Date(), workspaceId: source.workspaceId, action: 'chat_message.sent', resource: execution.id, metadata: { ...(source.backgroundTaskId ? { backgroundTaskId: source.backgroundTaskId } : {}), seq, format: input.format, dedupeKey: key, messageId, conversationId, previousStatus: conversation.status, receipt: result, late, publishedAt: merged ? lastProgress!.metadata.publishedAt ?? lastProgress!.createdAt.getTime() : Date.now() } }).run();
      return result;
    }, { behavior: 'immediate' });
    if (emitted) {
      options?.onAccepted(emitted);
      this.emit(emitted);
    }
    if (deferQuestion) for (const listener of this.deferredQuestions) {
      try { listener(source); } catch (error) { this.logger.warn(`Chat question subscriber failed: ${String(error)}`); }
    }
    return receipt;
  }

  private recordMessageEvent(tx: Transaction, executionId: string, data: Extract<AgentExecutionEventData, { kind: 'agent_message' }>): AgentExecutionEvent {
    const row = tx.insert(agentExecutionEvents).values({ executionId, sequence: sql`coalesce((select max(sequence) from agent_execution_events where execution_id = ${executionId}), 0) + 1`, kind: 'agent_message', data }).returning().get()!;
    return { executionId, sequence: row.sequence, data, createdAt: row.createdAt.toISOString() };
  }

  /** Publish a native question or the decision by Chat to request a human answer. */
  publishBackgroundQuestion(workspaceId: string, executionId: string, questionId: string): void {
    const event = this.db.transaction((tx) => {
      const binding = backgroundAgentBinding(tx, workspaceId, executionId);
      const owner = tx.select(agentExecutionColumns).from(agentExecutions)
        .where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, executionId))).get();
      const question = owner?.pendingQuestion;
      const conversationId = owner?.conversationId ?? binding?.metadata.conversationId;
      if (owner?.status !== 'waiting_for_input' || question?.id !== questionId || typeof conversationId !== 'string'
        || conversationState(tx, workspaceId, conversationId) !== 'active') return;
      const conversation = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId),
        eq(agentExecutions.id, conversationId), eq(agentExecutions.agentId, CHAT_AGENT_ID))).get();
      if (!conversation || conversation.displayMessages.some((message) => message.id === questionId)) return;
      const byChat = binding?.metadata.questionMode === 'chat';
      if (byChat && !question.forwardedByChat) tx.update(agentExecutions).set({ pendingQuestion: { ...question, forwardedByChat: true } }).where(eq(agentExecutions.id, executionId)).run();
      if (conversation.pendingQuestion || backgroundChatQuestions(tx, workspaceId, [conversationId])[0]?.question.id !== questionId) return;
      const agentName = byChat ? 'Chat' : tx.select({ name: agents.name }).from(agents).where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, owner.agentId))).get()?.name ?? owner.agentId;
      const payload = { question: question.question, options: question.options, ...(question.recovery ? { recovery: question.recovery } : {}) };
      const envelope: ChatAgentMessage = { format: 'question', payload, agentName, executionId, seq: 0, late: false };
      const content = [question.question, ...question.options.map((option, index) => `${index + 1}. ${option}`)].join('\n');
      const message: StoredAgentDisplayMessage = { id: questionId, role: 'assistant', content, createdAt: new Date().toISOString(), agentMessage: envelope };
      tx.update(agentExecutions).set(executionUpdates(conversationId, { displayMessages: appendExecutionMessages(conversationId, 'display', [message]) })).where(eq(agentExecutions.id, conversationId)).run();
      openConversationReportWindow(tx, workspaceId, conversationId, conversation.displayMessages, questionId, undefined, envelope.seq);
      return this.recordMessageEvent(tx, conversationId, { kind: 'agent_message', messageId: questionId, content, ...envelope });
    }, { behavior: 'immediate' });
    if (event) this.emit(event);
  }

  /** Track only result receipts accepted through this invocation's bound port. */
  forTurn(source: ChatMessageSource, signal: AbortSignal) {
    let deliveredResult = '';
    const options: DeliveryOptions = {
      questionScope: randomUUID(),
      onAccepted: ({ data }) => {
        // A deduplicated receipt has no new committed message for this turn.
        if (data.kind === 'agent_message' && data.format === 'result') deliveredResult = data.content;
      },
    };
    const execute = (input: unknown) => this.execute(source, input, signal, options);
    return {
      hasDeliveredResult: () => !!deliveredResult,
      deliveredResultText: () => deliveredResult,
      execute,
      ask: async (question: string, options?: string[]): Promise<string> => {
        const reply = JSON.parse(await execute({ format: 'question', payload: { question, ...(options ? { options } : {}) }, dedupeKey: randomUUID() })) as Receipt & { answer?: string };
        if (reply.status !== 'accepted' || reply.answer === undefined) throw new Error(`Unable to deliver the engine question: ${reply.reason ?? 'answer unavailable'}.`);
        return reply.answer;
      },
    };
  }

  async execute(source: ChatMessageSource, input: unknown, signal: AbortSignal, options?: DeliveryOptions): Promise<string> {
    signal.throwIfAborted();
    const asking = (input as ChatMessageInput)?.format === 'question';
    if (asking) this.asking.add(source.executionId);
    let receipt: Receipt;
    try { receipt = await this.send(source, input, options); } finally { if (asking) this.asking.delete(source.executionId); }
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
    const rows = this.db.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), sql`(json_extract(${agentExecutions.pendingQuestion}, '$.chatMessageExecutionId') = ${executionId} or json_extract(${agentExecutions.pendingQuestion}, '$.ownerExecutionId') = ${executionId})`)).all();
    for (const row of rows) {
      if (row.id === executionId || conversationState(this.db, workspaceId, row.id) !== 'active') continue;
      const sent = this.db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), sql`${auditLogs.action} in ('chat_message.sent', 'chat_question.bound')`, sql`coalesce(json_extract(${auditLogs.metadata}, '$.messageId'), json_extract(${auditLogs.metadata}, '$.questionId')) = ${row.pendingQuestion!.id}`)).get();
      this.db.update(agentExecutions).set({ status: (sent?.metadata.previousStatus as (typeof agentExecutions.$inferSelect)['status']) ?? 'completed', pendingQuestion: null, updatedAt: new Date() }).where(eq(agentExecutions.id, row.id)).run();
    }
  }

  answer(workspaceId: string, conversationId: string, questionId: string, answer: string, accept?: (tx: Transaction) => void,
    reviewedOwnerId?: string): void {
    const waiter = this.waiters.get(questionId);
    this.db.transaction((tx) => {
      const conversation = tx.select(agentExecutionColumns).from(agentExecutions)
        .where(and(eq(agentExecutions.id, conversationId), eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.agentId, CHAT_AGENT_ID))).get();
      if (!conversation || conversationState(tx, workspaceId, conversationId) !== 'active') throw new ConflictException('This Chat conversation is closed.');
      const mirrored = conversation.status === 'waiting_for_input' && conversation.pendingQuestion?.id === questionId;
      const ownerId = reviewedOwnerId ?? (mirrored ? conversation.pendingQuestion?.chatMessageExecutionId
        : backgroundChatQuestions(tx, workspaceId, [conversationId]).find(({ question }) => question.id === questionId)?.question.ownerExecutionId);
      if (!ownerId) throw new ConflictException('This question is no longer pending.');
      const owner = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, ownerId))).get();
      if (owner?.status !== 'waiting_for_input' || owner.pendingQuestion?.id !== questionId || owner.pendingQuestion.chatMessageExecutionId !== ownerId) throw new ConflictException('The question owner is no longer waiting.');
      if (reviewedOwnerId) {
        const binding = backgroundAgentBinding(tx, workspaceId, ownerId);
        if (binding?.metadata.questionMode !== 'chat' || (owner.conversationId ?? binding.metadata.conversationId) !== conversationId || owner.pendingQuestion.forwardedByChat) {
          throw new ConflictException('This question is no longer under Chat review.');
        }
      }
      if (!waiter && !this.asking.has(ownerId)) throw new ConflictException('This delivery question has no active Agent session.');
      const now = new Date();
      tx.update(agentExecutions).set(executionUpdates(ownerId, { status: 'running', pendingQuestion: null, updatedAt: now,
        displayMessages: appendExecutionMessages(ownerId, 'display', [{ id: `msg_${randomUUID()}`, role: 'user', content: answer, createdAt: now.toISOString() }]),
      })).where(eq(agentExecutions.id, ownerId)).run();
      if (mirrored && ownerId !== conversationId) {
        const sent = tx.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.resource, ownerId), eq(auditLogs.action, 'chat_message.sent'), sql`json_extract(${auditLogs.metadata}, '$.messageId') = ${questionId}`)).get();
        tx.update(agentExecutions).set({ status: (sent?.metadata.previousStatus as (typeof agentExecutions.$inferSelect)['status']) ?? 'completed', pendingQuestion: null, updatedAt: now }).where(eq(agentExecutions.id, conversationId)).run();
      }
      accept?.(tx);
      tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'chat_message.answered', resource: ownerId,
        metadata: { questionId, answer, answeredBy: reviewedOwnerId ? 'chat' : 'user' } }).run();
    }, { behavior: 'immediate' });
    this.waiters.delete(questionId); waiter?.resolve(answer);
  }
}
