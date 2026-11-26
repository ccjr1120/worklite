import { latestChatBackgroundTask } from './chat-background-tasks';
import { chatChannelManager } from '../connections/chat-channel-manager';
import { assertConversationActive } from './chat-conversation-lifecycle';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Request } from 'express';
import type { ChatInboundEnvelope, ChatTaskReference, DispatchChatRequest, DispatchChatResponse } from '@worklite/contracts';
import { auditLogs, agentExecutionEvents, agentExecutions, chatConversationSessions, chatSubmissions, type Database } from '@worklite/db';
import { DATABASE } from '../../infrastructure/database.module';
import { WorkspaceService } from '../teams/teams.service';
import { AgentExecutionsService } from './agent-executions.service';

export const CHAT_AGENT_ID = 'agt_system_helper_chat';
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

@Injectable()
export class ChatDispatchService {
  private readonly logger = new Logger(ChatDispatchService.name);
  private readonly pending = new Map<string, Promise<DispatchChatResponse>>();

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly workspaces: WorkspaceService,
    private readonly executions: AgentExecutionsService,
  ) {}

  /** Channel ports share canonical messages; the manager limits each output subscription. */
  registerChannel(instanceId: string) {
    chatChannelManager.require(instanceId);
    return {
      dispatch: (request: Request, input: DispatchChatRequest) => this.dispatch(request, input, instanceId),
      receive: (request: Request, conversationId: string, input: ChatInboundEnvelope) => this.receive(request, conversationId, input, instanceId),
      create: (request: Request) => this.executions.createConversation(request, 'personal', instanceId),
      terminate: (request: Request, conversationId: string) => this.executions.terminateConversation(request, 'personal', conversationId),
      subscribe: (listener: Parameters<AgentExecutionsService['subscribe']>[0]) => this.executions.subscribe((event) => {
        if (chatChannelManager.observesExecution(this.db, instanceId, event.executionId)) listener(event);
      }),
    };
  }

  async receive(request: Request, conversationId: string, envelope: ChatInboundEnvelope, instanceId = 'web'): Promise<DispatchChatResponse> {
    if (!envelope || typeof envelope.id !== 'string' || !envelope.id.trim() || typeof envelope.text !== 'string' || !['message', 'answer', 'authorization_result', 'reconnect_result'].includes(envelope.kind)) throw new BadRequestException('Invalid Chat input envelope.');
    if (envelope.kind !== 'message' && (typeof envelope.questionId !== 'string' || !envelope.questionId.trim())) throw new BadRequestException('A questionId is required for an answer or recovery result.');
    let message = envelope.text;
    if (envelope.kind === 'message' && envelope.attachments) {
      if (!Array.isArray(envelope.attachments) || envelope.attachments.some((item) => !item || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.url !== 'string' || !['image', 'file'].includes(item.kind) || !/^\/api\/(?:chat\/attachments|artifacts)\//.test(item.url))) throw new BadRequestException('Invalid Chat attachment reference.');
      for (const item of envelope.attachments) message += `\n\n${item.kind === 'image' ? '!' : ''}[${item.name.replace(/[[\]\\\r\n]/g, '_')}](${item.url})`;
    }
    const response = await this.dispatch(request, { submissionId: envelope.id, executionId: conversationId, message, target: { kind: 'conversation' }, ...(envelope.kind === 'message' ? {} : { questionId: envelope.questionId }), ...('recoveryDecision' in envelope ? { recoveryDecision: envelope.recoveryDecision } : {}) }, instanceId);
    const workspace = await this.workspaces.getWorkspace(request, 'personal');
    this.db.insert(auditLogs).values({ id: `chat_input:${instanceId}:${envelope.id}`, workspaceId: workspace.id, action: 'chat.input', resource: conversationId, metadata: { instanceId, envelope } }).onConflictDoNothing().run();
    return response;
  }

  dispatch(request: Request, input: DispatchChatRequest, instanceId = 'web'): Promise<DispatchChatResponse> {
    chatChannelManager.require(instanceId);
    const current = this.pending.get(`${instanceId}:${input?.submissionId}`);
    if (current) return current;
    const task = this.accept(request, input, instanceId).finally(() => this.pending.delete(`${instanceId}:${input.submissionId}`));
    this.pending.set(`${instanceId}:${input.submissionId}`, task);
    return task;
  }

  private async accept(request: Request, input: DispatchChatRequest, instanceId: string): Promise<DispatchChatResponse> {
    const workspace = await this.workspaces.getWorkspace(request, 'personal');
    if (!input?.submissionId?.trim() || typeof input.message !== 'string' || !input.target) throw new BadRequestException('A stable submission id, message and target are required.');
    if (input.target.kind === 'workflow' || input.target.kind === 'coder') throw new BadRequestException('Workflow and Coding Team tasks have moved to Agents. Use inspect_agents and run_agent.');
    if (input.target.kind !== 'conversation') throw new BadRequestException('Unknown conversation target.');
    if (input.executionId) {
      const [execution] = await this.db.select({ id: agentExecutions.id }).from(agentExecutions)
        .where(and(eq(agentExecutions.id, input.executionId), eq(agentExecutions.workspaceId, workspace.id), eq(agentExecutions.agentId, CHAT_AGENT_ID))).limit(1);
      if (!execution) throw new NotFoundException('Chat conversation not found.');
      assertConversationActive(this.db, workspace.id, input.executionId);
      chatChannelManager.assertInput(this.db, workspace.id, input.executionId, instanceId);
    }
    await this.db.insert(chatSubmissions).values({ id: input.submissionId, workspaceId: workspace.id, executionId: input.executionId, message: input.message, target: input.target }).onConflictDoNothing();
    const [submission] = await this.db.select().from(chatSubmissions).where(eq(chatSubmissions.id, input.submissionId)).limit(1);
    if (submission.workspaceId !== workspace.id || submission.message !== input.message || JSON.stringify(submission.target) !== JSON.stringify(input.target)) throw new ConflictException('The submission id already belongs to another request.');
    if (input.executionId && submission.executionId && submission.executionId !== input.executionId) throw new ConflictException('The submission id already belongs to another conversation.');
    if (submission.reference?.kind === 'conversation') {
      chatChannelManager.assertInput(this.db, workspace.id, submission.reference.executionId, instanceId);
    }
    if (submission.reference) return { submissionId: submission.id, reference: submission.reference };
    const bind = (transaction: Transaction, reference: ChatTaskReference) => {
      transaction.update(chatSubmissions).set({ reference, error: null, updatedAt: new Date() }).where(eq(chatSubmissions.id, submission.id)).run();
    };

    try {
      if (input.target.kind === 'conversation') {
        const current = input.executionId ? await this.executions.get(request, 'personal', CHAT_AGENT_ID, input.executionId) : null;
        const accept = (transaction: Transaction, executionId: string, previous = current, backgroundAnswer?: true) => {
          const afterMessageId = input.newConversation ? null : previous?.messages.at(-1)?.id ?? null;
          if (backgroundAnswer) {
            const boundary = transaction.select({ sequence: sql<number>`coalesce(max(${agentExecutionEvents.sequence}), 0)` }).from(agentExecutionEvents).where(eq(agentExecutionEvents.executionId, executionId)).get();
            bind(transaction, { kind: 'conversation', executionId, afterMessageId, afterSequence: boundary?.sequence ?? 0 });
            transaction.update(chatSubmissions).set({ settled: true }).where(eq(chatSubmissions.id, submission.id)).run();
            return;
          }
          // Freeze the previous turn before appending another user message to the same execution.
          if (current) {
            const previousSubmissions = transaction.select().from(chatSubmissions).where(eq(chatSubmissions.executionId, current.id)).all();
            for (const row of previousSubmissions) {
              if (row.reference?.kind !== 'conversation' || row.reference.completionStatus) continue;
              transaction.update(chatSubmissions).set({ reference: { ...row.reference, untilMessageId: previous?.messages.at(-1)?.id ?? null, completionStatus: previous?.status === 'waiting_for_input' ? 'completed' : previous?.status ?? current.status, completionError: previous?.error ?? null }, settled: false, deliveryFingerprint: null }).where(eq(chatSubmissions.id, row.id)).run();
            }
          }
          transaction.update(chatConversationSessions).set({ instanceId }).where(eq(chatConversationSessions.id, executionId)).run();
          transaction.update(chatSubmissions).set({ executionId }).where(eq(chatSubmissions.id, submission.id)).run();
          const boundary = transaction.select({ sequence: sql<number>`coalesce(max(${agentExecutionEvents.sequence}), 0)` }).from(agentExecutionEvents).where(eq(agentExecutionEvents.executionId, executionId)).get();
          bind(transaction, { kind: 'conversation', executionId, backgroundTaskId: latestChatBackgroundTask(transaction, workspace.id, executionId)?.id, afterMessageId, afterSequence: boundary?.sequence ?? 0 });
        };
        if (input.newConversation) {
          if (!current || !input.questionId) throw new ConflictException('A bound new-conversation question is required.');
          await this.executions.startNewConversation(request, 'personal', current.id, input.questionId, accept);
        }
        else if (!current) await this.executions.create(request, 'personal', CHAT_AGENT_ID, { message: input.message }, accept);
        else if (input.questionId) await this.executions.answer(request, 'personal', CHAT_AGENT_ID, current.id, { questionId: input.questionId, answer: input.message, recoveryDecision: input.recoveryDecision }, accept);
        else if (current.status === 'waiting_for_input') throw new ConflictException('A pending answer required before queued messages can continue.');
        else await this.executions.continue(request, 'personal', CHAT_AGENT_ID, current.id, { message: input.message }, accept);
      }
      const [accepted] = await this.db.select().from(chatSubmissions).where(eq(chatSubmissions.id, submission.id)).limit(1);
      if (!accepted.reference) throw new Error('Conversation dispatch did not commit a task reference.');
      return { submissionId: submission.id, reference: accepted.reference };
    } catch (error) {
      // A busy conversation is retryable: the channel adapters keep the inbound message queued
      // and redeliver it once the turn settles. Recording it as a failed submission would push a
      // spurious "请求失败" reply to WeChat while the message is still waiting to run.
      const retryable = error instanceof ConflictException && /already running|pending answer required/.test(error.message);
      if (!retryable) {
        const message = error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException
          ? error.message : '任务提交失败，请查看关联执行记录。';
        await this.db.update(chatSubmissions).set({ error: message, updatedAt: new Date() })
          .where(and(eq(chatSubmissions.id, submission.id), isNull(chatSubmissions.reference)));
      }
      throw error;
    }
  }
}
