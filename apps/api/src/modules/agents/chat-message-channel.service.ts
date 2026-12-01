import { reportsTaskProgress, saveChatTaskProgress } from './chat-background-tasks';
import { conversationState } from './chat-conversation-lifecycle';
import { ConflictException, Inject, Injectable, Optional, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { CHAT_AGENT_ID, CHAT_MESSAGE_MAX_BYTES, REPORT_BACKGROUND_TASK_TOOL, chatProgressText, taskProgressLine, type AgentExecutionEvent, type AgentExecutionEventData, type ChatAgentMessage, type ChatMessageInput } from '@worklite/contracts';
import { agentExecutionColumns, agentExecutionEvents, agentExecutions, agents, artifacts, auditLogs, executionUpdates, appendExecutionMessages, type Database, type StoredAgentDisplayMessage } from '@worklite/db';
import { closeTaskProgressWindows, openConversationReportWindow, queueTaskProgressWindow } from '../connections/chat-channel-routing';
import { DATABASE } from '../../infrastructure/database.module';
import { LocalFileArtifactsService } from '../artifacts/local-file-artifacts.service';
import { platformInputIssues } from './platform-failure';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
function contentHash(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item);
  return createHash('sha256').update(canonical ?? '').digest('hex');
}
type DeliveryOptions = { onAccepted?: (event: AgentExecutionEvent) => void; questionScope: string; chatQuestion?: true };
type Receipt = { status: 'accepted' | 'rejected'; seq: number; reason?: string; messageId?: string; merged?: boolean };
type ChatMessageSource = { workspaceId: string; executionId: string; agentName?: string; seq?: number };
/** Reports belong to the bound task execution. Only a Chat-owned question can enter the conversation. */
@Injectable()
export class ChatMessageChannelService {
  private readonly listeners = new Set<(event: AgentExecutionEvent) => void>();
  private readonly asking = new Set<string>();
  private readonly waiters = new Map<string, { resolve: (answer: string) => void; promise: Promise<string> }>();
  constructor(@Inject(DATABASE) private readonly db: Database, @Optional() private readonly localFiles?: LocalFileArtifactsService) {}
  subscribe(listener: (event: AgentExecutionEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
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
    const auditAction = options?.chatQuestion ? 'chat_message.sent' : 'background_task.reported';
    const hash = contentHash(raw);
    const rejected = (reason: string, seq = 0): Receipt => {
      this.db.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId: source.workspaceId, action: options?.chatQuestion ? 'chat_message.rejected' : 'background_task.report_rejected', resource: source.executionId, metadata: { reason, seq, hash } }).run();
      return { status: 'rejected', reason, seq };
    };
    if (platformInputIssues(raw, REPORT_BACKGROUND_TASK_TOOL.inputSchema).length) return rejected('invalid_schema');
    let input = raw as ChatMessageInput;
    const strings = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
    if (strings(input).some((value) => Buffer.byteLength(value, 'utf8') > CHAT_MESSAGE_MAX_BYTES)) return rejected('message_too_large');
    const key = input.dedupeKey ?? contentHash({ format: input.format, payload: input.payload });
    // A question in a new turn must require a new answer, even if the tool reused its wording or key.
    const receiptKey = input.format === 'question' && options ? `${options.questionScope}:${key}` : key;
    const owner = this.db.select({ agentId: agentExecutions.agentId, turnId: agentExecutions.turnUserMessageId }).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, source.workspaceId), eq(agentExecutions.id, source.executionId))).get();
    if (!owner) return rejected('execution_unavailable');
    const identity = JSON.stringify([source.workspaceId, source.executionId, owner.turnId, receiptKey]);
    const receiptId = `${options?.chatQuestion ? 'chat_message' : 'task_report'}:${createHash('sha256').update(identity).digest('hex')}`;
    if (owner.agentId === CHAT_AGENT_ID ? !options?.chatQuestion || input.format !== 'question' : options?.chatQuestion) {
      return rejected('invalid_execution_scope');
    }
    const prior = this.db.select().from(auditLogs).where(eq(auditLogs.id, receiptId)).get();
    if (prior) return prior.metadata.receipt as Receipt;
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
          this.db.insert(auditLogs).values({ id: registrationId, workspaceId: source.workspaceId, action: 'background_task.artifact_registered', resource: source.executionId, metadata: { artifactId: imported } }).run();
        } catch { return rejected('artifact_import_failed'); }
      }
    }
    let emitted: AgentExecutionEvent | undefined;
    const receipt = this.db.transaction((tx): Receipt => {
      const previous = tx.select().from(auditLogs).where(eq(auditLogs.id, receiptId)).get();
      if (previous) return previous.metadata.receipt as Receipt;
      const execution = tx.select(agentExecutionColumns).from(agentExecutions).where(and(eq(agentExecutions.workspaceId, source.workspaceId), eq(agentExecutions.id, source.executionId))).get();
      if (!execution) return rejected('execution_unavailable');
      if (execution.turnUserMessageId !== owner.turnId) return rejected('turn_changed');
      const isChat = execution.agentId === CHAT_AGENT_ID;
      const conversationId = execution.conversationId ?? (isChat ? execution.id : null);
      const canDeliver = conversationId && conversationState(tx, source.workspaceId, conversationId) === 'active';
      if (isChat && !canDeliver) return rejected('conversation_closed');
      const late = ['completed', 'failed', 'cancelled'].includes(execution.status);
      if (late && (input.format === 'result' || input.format === 'question')) return rejected('execution_terminal');
      if (input.format === 'question' && execution.pendingQuestion) return rejected('question_already_pending');
      const scope = and(eq(auditLogs.workspaceId, source.workspaceId), eq(auditLogs.resource, source.executionId), eq(auditLogs.action, auditAction));
      const latestSeq = sql<number>`json_extract(${auditLogs.metadata}, '$.seq')`;
      const lastSeq = tx.select({ seq: latestSeq }).from(auditLogs).where(scope).orderBy(desc(latestSeq)).limit(1).get()?.seq ?? 0;
      if (source.seq !== undefined && source.seq <= lastSeq) return rejected('out_of_order', source.seq);
      const seq = source.seq ?? lastSeq + 1;
      const progressUpdate = input.format === 'progress' ? input.payload : undefined;
      const progressTaskId = progressUpdate && !isChat ? execution.id : undefined;
      const lastProgress = progressUpdate ? tx.select().from(auditLogs).where(and(scope,
        sql`json_extract(${auditLogs.metadata}, '$.format') = 'progress'`,
        sql`json_extract(${auditLogs.metadata}, '$.turnId') is ${owner.turnId}`,
      )).orderBy(desc(latestSeq)).limit(1).get() : undefined;
      const merged = input.format === 'progress' && !!lastProgress && Date.now() - Number(lastProgress.metadata.publishedAt ?? lastProgress.createdAt.getTime()) < 60_000;
      if (merged && input.format === 'progress') {
        const previous = execution.displayMessages.find((message) => message.id === lastProgress!.metadata.messageId)?.progressReport;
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
      const envelope: ChatAgentMessage = { ...input, agentName, executionId: execution.id, ...(progressTaskId ? { backgroundTaskId: progressTaskId } : {}), seq, late, ...(merged ? { merged: true } : {}) };
      const now = new Date();
      const userMessage = execution.displayMessages.filter((message) => message.role === 'user').at(-1);
      const startedAt = userMessage ? Date.parse(userMessage.createdAt) : isChat ? NaN : execution.createdAt.getTime();
      const replyDurationMs = Number.isFinite(startedAt) ? Math.max(0, now.getTime() - startedAt) : undefined;
      const message: StoredAgentDisplayMessage = { id: messageId, role: 'assistant', content: content.trim(), createdAt: now.toISOString(), replyDurationMs, agentMessage: envelope, ...(input.format === 'progress' ? { progressReport: input.payload } : {}) };
      const existing = execution.displayMessages.find((item) => item.id === previousId);
      if (existing?.agentMessage && existing.agentMessage.seq >= seq) return rejected('out_of_order', seq);
      if (progressTaskId && progressUpdate) saveChatTaskProgress(tx, source.workspaceId, execution.id, progressUpdate, now);
      if (progressUpdate && canDeliver && execution.status === 'running' && reportsTaskProgress(tx, source.workspaceId, execution.id)) {
        const text = `@${agentName}\n${taskProgressLine(progressUpdate.items.at(-1)!)}`;
        queueTaskProgressWindow(tx, source.workspaceId, conversationId, { taskId: execution.id, turnId: owner.turnId, text }, seq, now);
      }
      if (!isChat && conversationId && input.format === 'question') closeTaskProgressWindows(tx, source.workspaceId, conversationId, execution.id);
      const pending = input.format === 'question'
        ? { id: messageId, chatMessageExecutionId: execution.id, question: input.payload.question, options: input.payload.options ?? [], recovery: input.payload.recovery, createdAt: message.createdAt }
        : undefined;
      const displayMessages = existing ? execution.displayMessages.map((item) => item.id === messageId ? message : item)
        : appendExecutionMessages(execution.id, 'display', [message]);
      tx.update(agentExecutions).set(executionUpdates(execution.id, {
        displayMessages, updatedAt: now, ...(pending ? { status: 'waiting_for_input', pendingQuestion: pending } : {}),
      })).where(eq(agentExecutions.id, execution.id)).run();
      emitted = this.recordMessageEvent(tx, execution.id, { kind: 'agent_message', messageId, content: message.content, replyDurationMs, ...envelope });
      if (isChat) openConversationReportWindow(tx, source.workspaceId, execution.id, execution.displayMessages, messageId, undefined, seq);
      const result: Receipt = { status: 'accepted', seq, messageId, ...(merged ? { merged: true } : {}) };
      tx.insert(auditLogs).values({ id: receiptId, createdAt: new Date(), workspaceId: source.workspaceId, action: auditAction, resource: execution.id, metadata: { seq, turnId: owner.turnId, format: input.format, dedupeKey: key, messageId, ...(isChat ? { conversationId } : {}), receipt: result, late, publishedAt: merged ? lastProgress!.metadata.publishedAt ?? lastProgress!.createdAt.getTime() : Date.now() } }).run();
      return result;
    }, { behavior: 'immediate' });
    if (emitted) {
      options?.onAccepted?.(emitted);
      this.emit(emitted);
    }
    return receipt;
  }

  private recordMessageEvent(tx: Transaction, executionId: string, data: Extract<AgentExecutionEventData, { kind: 'agent_message' }>): AgentExecutionEvent {
    const row = tx.insert(agentExecutionEvents).values({ executionId, sequence: sql`coalesce((select max(sequence) from agent_execution_events where execution_id = ${executionId}), 0) + 1`, kind: 'agent_message', data }).returning().get()!;
    return { executionId, sequence: row.sequence, data, createdAt: row.createdAt.toISOString() };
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

  askChat(source: ChatMessageSource, payload: { question: string; options?: string[] }, questionScope: string, signal: AbortSignal): Promise<string> {
    return this.execute(source, { format: 'question', payload }, signal, { chatQuestion: true, questionScope });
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

  answer(workspaceId: string, executionId: string, questionId: string, answer: string, accept?: (tx: Transaction) => void): void {
    const waiter = this.waiters.get(questionId);
    this.db.transaction((tx) => {
      const owner = tx.select(agentExecutionColumns).from(agentExecutions)
        .where(and(eq(agentExecutions.workspaceId, workspaceId), eq(agentExecutions.id, executionId))).get();
      if (owner?.status !== 'waiting_for_input' || owner.pendingQuestion?.id !== questionId || owner.pendingQuestion.chatMessageExecutionId !== executionId) {
        throw new ConflictException('This execution is no longer waiting for that question.');
      }
      const conversationId = owner.conversationId ?? executionId;
      if (owner.agentId === CHAT_AGENT_ID && conversationState(tx, workspaceId, conversationId) !== 'active') throw new ConflictException('This Chat conversation is closed.');
      if (!waiter && !this.asking.has(executionId)) throw new ConflictException('This question has no active Agent session.');
      const now = new Date();
      tx.update(agentExecutions).set(executionUpdates(executionId, { status: 'running', pendingQuestion: null, updatedAt: now,
        displayMessages: appendExecutionMessages(executionId, 'display', [{ id: `msg_${randomUUID()}`, role: 'user', content: answer, createdAt: now.toISOString() }]),
      })).where(eq(agentExecutions.id, executionId)).run();
      accept?.(tx);
      tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId, action: 'chat_message.answered', resource: executionId,
        metadata: { questionId, answer } }).run();
    }, { behavior: 'immediate' });
    this.waiters.delete(questionId); waiter?.resolve(answer);
  }
}
