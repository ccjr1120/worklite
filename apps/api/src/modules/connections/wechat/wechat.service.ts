import { chatChannelManager } from '../chat-channel-manager';
import { chatProgressText, chatTerminalSummary } from '@worklite/contracts';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { Request } from 'express';
import type { WechatLoginView } from '@worklite/contracts';
import { agentPendingActions, artifacts, chatSubmissions, externalChats, wechatEvents, type Database } from '@worklite/db';
import { DATABASE } from '../../../infrastructure/database.module';
import { assertRuntimeAdmission, runtimeAdmissionClosed, runtimeWritesFrozen, upgradePhase } from '../../../infrastructure/runtime-upgrade-state';
import { AgentExecutionsService } from '../../agents/agent-executions.service';
import { CHAT_AGENT_ID, ChatDispatchService } from '../../agents/chat-dispatch.service';
import { ChatAttachmentsService } from '../../agents/chat-attachments.service';
import { ArtifactStorageService } from '../../artifacts/artifact-storage.service';
import { readArtifactImageContent } from '../../artifacts/artifact-image-content';
import { readArtifactFileContent } from '../../artifacts/artifact-file-content';
import { MAX_LOCAL_FILE_BYTES, readLocalFile, safeFileName } from '../../artifacts/local-file';
import { inspectWechatFile, inspectWechatImage, wechatFileFailureText, wechatImageFailureText, type WechatReplyImage } from '../../artifacts/wechat-reply-images';
import { UpgradesService } from '../../upgrades/upgrades.service';
import { encryptSecret } from '../connection-secrets';
import { ChatChannelConfigurationService } from '../chat-channel-configuration.service';
import { fetchBotQrCode, fetchTypingTicket, getUpdates, ILINK_DEFAULT_BASE_URL, ILINK_STALE_TOKEN_ERRCODE, ILinkApiError, mediaLabel, parseInboundMessage, pollQrCodeStatus, sendFileMessage, sendImageMessage, sendTextMessage, sendTyping, uploadFileToCdn, uploadImageToCdn, MESSAGE_TYPE_USER, type FetchLike, type ILinkInboundMessage, type ILinkRawMessage } from './ilink';
import { backgroundChatQuestions } from '../../agents/chat-background-tasks';
import { formatWechatReply } from './wechat-reply-format';

type Json = Record<string, unknown>;
type Submission = typeof chatSubmissions.$inferSelect;
// WeChat plain-text answers only bind to Chat conversation questions; Coder/Workflow controls
// stay on their authoritative surfaces and are announced as text notifications.
type WechatAction = { kind: 'agent_answer'; executionId: string; questionId: string; answer?: string; newConversation?: boolean; recoveryDecision?: 'adopt_command' | 'mark_failed' };
type LoginSession = {
  id: string;
  status: 'pending' | 'scanned' | 'confirmed' | 'expired' | 'error';
  qrcode: string;
  qrCodeUrl: string | null;
  error: string | null;
  host: string;
  refreshes: number;
  abort: AbortController;
  startedAt: number;
};

const request = {} as Request;
const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const string = (value: unknown): string => typeof value === 'string' ? value : '';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const onAbort = () => { clearTimeout(timer); resolve(); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
});

const LOGIN_TTL_MS = 5 * 60_000;
const MAX_QR_REFRESHES = 2;
// While a managed upgrade freezes runtime writes the monitor rechecks the phase on this
// cadence instead of exiting, so the channel recovers by itself when the upgrade settles.
const WECHAT_MONITOR_FROZEN_RECHECK_MS = 1_000;
// A brief outage shows as a recovering "connecting"; only a sustained outage earns "error",
// so the channel never sits in a false perpetual connecting state.
export const WECHAT_CONNECT_FAILURE_ESCALATION_MS = 10 * 60_000;

export function monitorFailureState(failures: number, failingForMs: number): { status: 'connecting' | 'error'; reason: string } | null {
  if (failures < 3) return null;
  if (failingForMs >= WECHAT_CONNECT_FAILURE_ESCALATION_MS) return { status: 'error', reason: '微信连接持续失败，请检查网络或重新扫码登录。' };
  return { status: 'connecting', reason: '微信连接暂时失败，正在自动重试。' };
}

// The text-only channel's one adapter-owned command. Matching is deliberately exact (after
// trimming) rather than semantic: a message is either the command or an ordinary request, so
// the adapter can start a new conversation without ever handing the command to the model.
const NEW_CONVERSATION_COMMANDS = new Set(['新对话', '/新对话', '／新对话']);
export const WECHAT_NEW_CONVERSATION_REPLY = '旧会话已关闭，已开启新对话。';
export function isWechatNewConversationCommand(text: string): boolean {
  return NEW_CONVERSATION_COMMANDS.has(text.trim());
}
// Mirrors the reference iLink client's getconfig cache window; refetching every poll would
// be wasteful since the ticket outlives any single turn.
const TYPING_TICKET_TTL_MS = 60 * 60_000;
@Injectable()
export class WechatService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WechatService.name);
  private readonly fetchImpl: FetchLike = ((input, init) => fetch(input, init)) as FetchLike;
  private timer?: ReturnType<typeof setInterval>;
  private monitorAbort?: AbortController;
  private chatInstance?: ReturnType<ChatDispatchService['registerChannel']>;
  private busy = false;
  private stopped = false;
  private generation = 0;
  private unsubscribers: Array<() => void> = [];
  private allowedUserId = '';
  private token = '';
  private workspaceId = '';
  private baseUrl = ILINK_DEFAULT_BASE_URL;
  private login: LoginSession | null = null;
  // getconfig's typing_ticket has its own validity window independent of the bot token;
  // cache it per user instead of fetching before every typing signal.
  private readonly typingTickets = new Map<string, { ticket: string; fetchedAt: number }>();

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly configuration: ChatChannelConfigurationService,
    private readonly dispatches: ChatDispatchService,
    private readonly executions: AgentExecutionsService,
    private readonly upgrades: UpgradesService,
    private readonly attachments: ChatAttachmentsService,
    private readonly artifactStorage: ArtifactStorageService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (process.env.WORKLITE_PREFLIGHT === '1') return;
    this.chatInstance = this.dispatches.registerChannel('wechat');
    await this.connect();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.unsubscribers.forEach((unsubscribe) => unsubscribe());
    this.generation += 1;
    this.monitorAbort?.abort();
    this.login?.abort.abort();
    if (this.timer) clearInterval(this.timer);
  }

  loginView(): WechatLoginView | null {
    const session = this.login;
    if (!session) return null;
    if ((session.status === 'pending' || session.status === 'scanned') && Date.now() - session.startedAt > LOGIN_TTL_MS) {
      session.status = 'expired';
      session.abort.abort();
    }
    return {
      id: session.id,
      status: session.status,
      qrCodeUrl: session.status === 'pending' || session.status === 'scanned' ? session.qrCodeUrl : null,
      error: session.error,
    };
  }

  async startLogin(): Promise<WechatLoginView> {
    assertRuntimeAdmission();
    const current = this.loginView();
    if (current && (current.status === 'pending' || current.status === 'scanned')) return current;
    this.login?.abort.abort();
    const session: LoginSession = {
      id: `wlogin_${randomUUID()}`, status: 'pending', qrcode: '', qrCodeUrl: null, error: null,
      host: ILINK_DEFAULT_BASE_URL, refreshes: 0, abort: new AbortController(), startedAt: Date.now(),
    };
    this.login = session;
    try {
      const qr = await fetchBotQrCode(this.fetchImpl);
      if (this.login !== session) return this.loginView()!;
      session.qrcode = qr.qrcode;
      session.qrCodeUrl = qr.qrCodeUrl;
      void this.pollLogin(session);
    } catch {
      session.status = 'error';
      session.error = '无法获取微信登录二维码，请稍后重试。';
    }
    return this.loginView()!;
  }

  async cancelLogin(): Promise<void> {
    if (this.login && (this.login.status === 'pending' || this.login.status === 'scanned')) {
      this.login.abort.abort();
      this.login = null;
    }
  }

  private async pollLogin(session: LoginSession): Promise<void> {
    let failures = 0;
    while (this.login === session && (session.status === 'pending' || session.status === 'scanned')) {
      try {
        const result = await pollQrCodeStatus(this.fetchImpl, session.qrcode, session.host, session.abort.signal);
        if (this.login !== session || session.abort.signal.aborted) return;
        failures = 0;
        if (result.status === 'wait') continue;
        if (result.status === 'scaned') { session.status = 'scanned'; continue; }
        if (result.status === 'scaned_but_redirect') { if (result.redirectHost) session.host = `https://${result.redirectHost}`; continue; }
        if (result.status === 'expired') {
          if (session.refreshes < MAX_QR_REFRESHES) {
            // The platform expires a QR quickly; replace it in place so the visible flow heals itself.
            const qr = await fetchBotQrCode(this.fetchImpl);
            if (this.login !== session) return;
            session.qrcode = qr.qrcode;
            session.qrCodeUrl = qr.qrCodeUrl;
            session.refreshes += 1;
            session.status = 'pending';
            continue;
          }
          session.status = 'expired';
          return;
        }
        if (result.status === 'need_verifycode' || result.status === 'verify_code_blocked') {
          session.status = 'error';
          session.error = '微信要求额外安全验证，请稍后在微信中完成验证后重新扫码。';
          return;
        }
        if (result.status === 'binded_redirect') {
          session.status = 'error';
          session.error = '该微信账号已在其他位置登录，请先退出后重新扫码。';
          return;
        }
        await this.completeLogin(session, result);
        return;
      } catch {
        if (this.login !== session || session.abort.signal.aborted) return;
        failures += 1;
        if (failures >= 3) {
          session.status = 'error';
          session.error = '微信登录状态查询失败，请重新获取二维码。';
          return;
        }
        await sleep(2_000);
      }
    }
  }

  private async completeLogin(session: LoginSession, result: { botToken: string; botId: string; baseUrl: string; userId: string }): Promise<void> {
    if (!result.botToken || !result.botId) {
      session.status = 'error';
      session.error = '微信登录确认缺少凭据，请重新扫码。';
      return;
    }
    const config = await this.configuration.wechatSecret().catch(() => null);
    await this.configuration.updateWechat({
      wechatBotId: result.botId,
      wechatBotToken: encryptSecret(result.botToken),
      wechatBaseUrl: result.baseUrl || ILINK_DEFAULT_BASE_URL,
      // The scanning user becomes the allowed user.
      ...(result.userId ? { wechatAllowedUserId: result.userId } : {}),
      wechatEnabled: true, wechatStatus: 'connecting', wechatLastError: null, wechatSyncBuf: '',
    });
    if (!result.userId && !config?.wechatAllowedUserId) await this.configuration.updateWechat({ wechatLastError: '登录成功，但未获得用户标识；请在渠道设置中手动填写允许的用户。' });
    session.status = 'confirmed';
    void this.connect();
  }

  async connect(): Promise<void> {
    const generation = ++this.generation;
    this.monitorAbort?.abort();
    this.monitorAbort = undefined;
    if (this.timer) clearInterval(this.timer);
    const config = await this.configuration.wechatSecret();
    if (!config.wechatEnabled || !config.botToken) {
      this.token = '';
      await this.configuration.updateWechat({ wechatStatus: 'disconnected', wechatLastError: null });
      return;
    }
    await this.retireSupersededQueues();
    this.stopped = false;
    this.allowedUserId = config.wechatAllowedUserId;
    this.workspaceId = config.workspaceId;
    this.token = config.botToken;
    this.baseUrl = config.wechatBaseUrl || ILINK_DEFAULT_BASE_URL;
    const state = async (status: 'connecting' | 'connected' | 'error', reason: string | null = null) => {
      if (generation === this.generation && !this.stopped) await this.configuration.updateWechat({ wechatStatus: status, wechatLastError: reason });
    };
    await state('connecting');
    this.timer = setInterval(() => { void this.work(); }, 2_000);
    void this.monitor(generation, config.wechatSyncBuf, state);
  }

  async disconnect() {
    this.generation += 1;
    this.monitorAbort?.abort();
    this.monitorAbort = undefined;
    this.token = '';
    if (this.timer) clearInterval(this.timer);
    return this.configuration.updateWechat({ wechatEnabled: false, wechatStatus: 'disconnected', wechatLastError: null });
  }

  async freezeForUpgrade(): Promise<void> {
    this.stopped = true;
    this.generation += 1;
    this.monitorAbort?.abort();
    this.login?.abort.abort();
    if (this.timer) clearInterval(this.timer);
  }

  // The long-poll loop owns ingress. The sync cursor is persisted only after its messages are
  // recorded, so a restart redelivers at most the tail of the last batch and the idempotent
  // receipt insert absorbs the duplicates.
  private async monitor(generation: number, initialBuf: string, state: (status: 'connecting' | 'connected' | 'error', reason?: string | null) => Promise<void>): Promise<void> {
    let syncBuf = initialBuf;
    let failures = 0;
    let firstFailureAt = 0;
    let frozenRechecks = 0;
    let timeoutMs = 35_000;
    while (generation === this.generation && !this.stopped) {
      if (runtimeWritesFrozen()) {
        // A managed upgrade freezes writes before switching processes; exiting here left
        // the monitor permanently dead. Wait out the freeze so polling resumes by itself.
        frozenRechecks += 1;
        if (frozenRechecks === 1 || frozenRechecks % 30 === 0) {
          this.logger.warn(`WeChat monitor paused by a runtime upgrade freeze (phase=${upgradePhase() ?? 'unknown'}, recheck=${frozenRechecks}); polling resumes automatically when the upgrade settles.`);
        }
        const wait = new AbortController();
        this.monitorAbort = wait;
        await sleep(WECHAT_MONITOR_FROZEN_RECHECK_MS, wait.signal);
        continue;
      }
      if (frozenRechecks > 0) {
        this.logger.log(`WeChat monitor resumed after ${frozenRechecks} upgrade-freeze rechecks.`);
        frozenRechecks = 0;
      }
      const abort = new AbortController();
      this.monitorAbort = abort;
      try {
        const updates = await getUpdates(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, syncBuf, timeoutMs, signal: abort.signal });
        if (generation !== this.generation || this.stopped) break;
        failures = 0;
        firstFailureAt = 0;
        if (updates.longpollingTimeoutMs) timeoutMs = updates.longpollingTimeoutMs;
        for (const raw of updates.msgs) await this.receiveMessage(raw);
        if (updates.getUpdatesBuf !== syncBuf) {
          syncBuf = updates.getUpdatesBuf;
          await this.configuration.updateWechat({ wechatSyncBuf: syncBuf });
        }
        await state('connected');
        void this.work();
      } catch (error) {
        if (abort.signal.aborted || generation !== this.generation || this.stopped) break;
        if (error instanceof ILinkApiError && (error.errcode === ILINK_STALE_TOKEN_ERRCODE || error.ret === ILINK_STALE_TOKEN_ERRCODE)) {
          // A stale token cannot recover by retrying; the user re-logins by QR.
          await state('error', '微信登录已过期，请重新扫码登录。');
          break;
        }
        failures += 1;
        if (!firstFailureAt) firstFailureAt = Date.now();
        const failingForMs = Date.now() - firstFailureAt;
        const failure = monitorFailureState(failures, failingForMs);
        if (failure) {
          await state(failure.status, failure.reason);
          if (failure.status === 'error') {
            const summary = error instanceof Error ? error.message : typeof error;
            this.logger.warn(`WeChat connection failing for ${Math.round(failingForMs / 1_000)}s (attempt ${failures}): ${summary}`);
          }
        }
        await sleep(failures >= 3 ? 30_000 : 2_000);
      }
    }
  }

  private async receiveMessage(raw: ILinkRawMessage): Promise<void> {
    const messageType = typeof raw.message_type === 'number' ? raw.message_type : Number(raw.message_type);
    if (messageType !== MESSAGE_TYPE_USER) return;
    const message = parseInboundMessage(raw);
    if (!message) return;
    if (message.groupId) return; // Group chat is outside the first version.
    if (message.fromUserId !== this.allowedUserId) {
      this.logger.warn(`WeChat message rejected: sender mismatch, messageId=${message.messageId}, sender=${digest(message.fromUserId).slice(0, 12)}.`);
      return;
    }
    const chatId = `wechat:${message.fromUserId}`;
    await this.db.insert(externalChats).values({ id: chatId, workspaceId: 'workspace_personal', channel: 'wechat', externalId: message.fromUserId, userId: message.fromUserId, contextToken: message.contextToken || null }).onConflictDoNothing();
    if (message.contextToken) await this.db.update(externalChats).set({ contextToken: message.contextToken, updatedAt: new Date() }).where(eq(externalChats.id, chatId));
    const [chat] = await this.db.select().from(externalChats).where(eq(externalChats.id, chatId)).limit(1);
    // Adapter-owned command short-circuit. It runs before any pending-question binding, chat
    // submission, execution creation or dispatch, so the text never reaches the Chat runtime.
    if (isWechatNewConversationCommand(message.text)) {
      await this.startNewConversationFromCommand(chat, message);
      return;
    }
    const execution = chat.executionId ? await this.executions.get(request, 'personal', CHAT_AGENT_ID, chat.executionId) : undefined;
    let boundAction: WechatAction | undefined;
    if (execution?.pendingQuestion && (!execution.pendingQuestion.background
      || await this.deliveryReceipt(`question:${chatId}:${execution.pendingQuestion.id}:part:0`))) {
      const question = execution.pendingQuestion;
      const startNewConversation = question.action === 'new_conversation' && isWechatNewConversationCommand(message.text);
      // Recovery decisions have no buttons here; the two exact texts map to the domain decision.
      const recoveryDecision = question.recovery
        ? message.text === '采用已有命令结果' ? 'adopt_command' as const : message.text === '标记操作失败' ? 'mark_failed' as const : undefined
        : undefined;
      boundAction = {
        kind: 'agent_answer', executionId: execution.id, questionId: question.id,
        ...(startNewConversation ? { newConversation: true } : {}),
        ...(recoveryDecision ? { recoveryDecision } : {}),
      };
    }
    const eventId = `message:${message.messageId}`;
    this.db.transaction((transaction) => {
      const receipt = transaction.insert(wechatEvents).values({
        id: eventId, chatId,
        payload: {
          text: message.text,
          context: {
            messageId: message.messageId, createTimeMs: message.createTimeMs,
            ...(message.mediaKind ? { mediaKind: message.mediaKind } : {}),
            ...(message.contextToken ? { contextToken: message.contextToken } : {}),
          },
          ...(boundAction ? { action: boundAction, form: { answer: message.text } } : {}),
        },
      }).onConflictDoNothing().run();
      if (receipt.changes > 0 && message.text && !boundAction) transaction.insert(chatSubmissions).values({ id: eventId, workspaceId: chat.workspaceId, chatId, executionId: chat.executionId, message: message.text, target: { kind: 'conversation' } }).run();
    });
    void this.work();
  }

  // Repair windows left open by versions that only detached the execution binding.
  private async retireSupersededQueues(): Promise<void> {
    // Retire legacy tool-start chatter too; actual messages and task dispatches keep their windows.
    await this.db.update(chatSubmissions).set({ settled: true, updatedAt: new Date() }).where(and(
      eq(chatSubmissions.settled, false), sql`(substr(${chatSubmissions.id}, 1, 10) = 'toolstart_' or substr(${chatSubmissions.id}, 1, 13) = 'toolprogress_')`,
    ));
    await this.db.update(chatSubmissions).set({ settled: true, updatedAt: new Date() }).where(and(
      eq(chatSubmissions.settled, false),
      sql`exists (select 1 from wechat_events reset where reset.chat_id = ${chatSubmissions.chatId}
        and json_extract(reset.payload, '$.command') = 'new_conversation'
        and (case when json_type(reset.payload, '$.submissionBoundary') = 'integer'
          then chat_submissions.rowid <= json_extract(reset.payload, '$.submissionBoundary')
          else reset.created_at >= ${chatSubmissions.createdAt} + 1000 end))`,
    ));
    await this.db.update(wechatEvents).set({ status: 'done' }).where(and(
      eq(wechatEvents.status, 'queued'),
      sql`exists (select 1 from wechat_events reset where reset.chat_id = ${wechatEvents.chatId}
        and json_extract(reset.payload, '$.command') = 'new_conversation' and reset.rowid > wechat_events.rowid)`,
    ));
  }

  // WeChat has one session slot: stop the entire old session before releasing its route.
  private async startNewConversationFromCommand(chat: typeof externalChats.$inferSelect, message: ILinkInboundMessage): Promise<void> {
    const eventId = `message:${message.messageId}`;
    if (this.db.select({ id: wechatEvents.id }).from(wechatEvents).where(eq(wechatEvents.id, eventId)).get()) return;
    if (chat.executionId) await this.executions.terminateConversation(request, 'personal', chat.executionId);
    let accepted = false;
    this.db.transaction((transaction) => {
      const boundary = transaction.select({ value: sql<number>`coalesce(max(chat_submissions.rowid), 0)` }).from(chatSubmissions).where(eq(chatSubmissions.chatId, chat.id)).get()!.value;
      const receipt = transaction.insert(wechatEvents).values({
        id: eventId, chatId: chat.id, status: 'done', createdAt: new Date(),
        payload: {
          command: 'new_conversation',
          submissionBoundary: boundary,
          text: message.text,
          context: {
            messageId: message.messageId, createTimeMs: message.createTimeMs,
            ...(message.mediaKind ? { mediaKind: message.mediaKind } : {}),
            ...(message.contextToken ? { contextToken: message.contextToken } : {}),
          },
        },
      }).onConflictDoNothing().run();
      if (receipt.changes === 0) return;
      accepted = true;
      // A channel reset also retires its pending inbox and outbox. Keeping those windows
      // open replays the old conversation as soon as a fresh context token becomes available.
      transaction.update(chatSubmissions).set({ settled: true, updatedAt: new Date() })
        .where(and(eq(chatSubmissions.chatId, chat.id), eq(chatSubmissions.settled, false))).run();
      transaction.update(wechatEvents).set({ status: 'done' })
        .where(and(eq(wechatEvents.chatId, chat.id), eq(wechatEvents.status, 'queued'))).run();
      if (!chat.executionId) return;
      const unbound = transaction.update(externalChats).set({ executionId: null, updatedAt: new Date() }).where(and(eq(externalChats.id, chat.id), eq(externalChats.executionId, chat.executionId))).run();
      if (unbound.changes === 0) throw new ConflictException('This WeChat conversation is no longer bound to that Agent execution.');
    }, { behavior: 'immediate' });
    if (accepted) await this.confirmNewConversation(chat, eventId);
  }

  // The conversation switch already committed, so a transient confirmation failure must not
  // break the monitor's long-poll loop; the outbound record keeps the failure inspectable.
  private async confirmNewConversation(chat: typeof externalChats.$inferSelect, eventId: string): Promise<void> {
    if (!this.token) return;
    const text = WECHAT_NEW_CONVERSATION_REPLY;
    const clientId = digest(`wechat:${eventId}:new-conversation`).slice(0, 32);
    const key = `new-conversation:${eventId}`;
    try {
      const result = await sendTextMessage(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, toUserId: chat.externalId, text, contextToken: chat.contextToken ?? '', clientId });
      await this.recordDelivery(chat.id, key, 'done', { operation: 'message.send', clientId, messageId: result.messageId || null, text });
    } catch (error) {
      const reason = error instanceof ILinkApiError ? error.message : '微信消息发送暂时失败。';
      this.logger.warn(`WeChat new-conversation confirmation failed (non-fatal): ${reason}`);
      await this.recordDelivery(chat.id, key, 'failed', { operation: 'message.send', clientId, text }, reason).catch(() => undefined);
    }
  }

  private async work(): Promise<void> {
    if (this.busy || this.stopped || runtimeWritesFrozen() || !this.token) return;
    this.busy = true;
    try {
      const events = await this.db.select().from(wechatEvents).where(eq(wechatEvents.status, 'queued')).orderBy(asc(wechatEvents.createdAt), sql`wechat_events.rowid`);
      const blocked = new Set<string>();
      for (const event of events) {
        if (runtimeAdmissionClosed()) break;
        if (blocked.has(event.chatId) && !event.payload.action) continue;
        const [owner] = await this.db.select({ userId: externalChats.userId, channel: externalChats.channel }).from(externalChats).where(eq(externalChats.id, event.chatId)).limit(1);
        if (owner?.channel !== 'wechat' || owner.userId !== this.allowedUserId) continue;
        if (!event.payload.action) {
          const [placeholder] = await this.db.select().from(chatSubmissions).where(eq(chatSubmissions.id, event.id)).limit(1);
          if (placeholder && !placeholder.reference && !placeholder.error) {
            try { await this.deliver(placeholder); }
            catch { await this.configuration.updateWechat({ wechatLastError: '微信消息投递失败，恢复后自动继续投递。' }); }
          }
        }
        try {
          await this.processEvent(event);
          await this.db.update(wechatEvents).set({ status: 'done', error: null }).where(eq(wechatEvents.id, event.id));
        } catch (error) {
          if (error instanceof ConflictException && /already running|pending answer required/.test(error.message)) { blocked.add(event.chatId); continue; }
          const reason = error instanceof BadRequestException || error instanceof ConflictException ? error.message : '无法处理此请求，请重试或在 WorkLite 查看任务详情。';
          const [submission] = await this.db.select().from(chatSubmissions).where(eq(chatSubmissions.id, event.id)).limit(1);
          if (!submission) await this.db.insert(chatSubmissions).values({ id: event.id, workspaceId: 'workspace_personal', chatId: event.chatId, message: '', target: { kind: 'conversation' }, error: reason }).onConflictDoNothing();
          else await this.db.update(chatSubmissions).set({ error: reason }).where(eq(chatSubmissions.id, event.id));
          await this.db.update(wechatEvents).set({ status: 'failed', error: reason }).where(eq(wechatEvents.id, event.id));
        }
      }
      const submissions = await this.db.select().from(chatSubmissions).where(and(eq(chatSubmissions.workspaceId, 'workspace_personal'), eq(chatSubmissions.settled, false))).orderBy(asc(chatSubmissions.createdAt));
      for (const submission of submissions) {
        if (!submission.chatId) continue;
        const [owner] = await this.db.select({ userId: externalChats.userId, channel: externalChats.channel }).from(externalChats).where(eq(externalChats.id, submission.chatId)).limit(1);
        if (owner?.channel !== 'wechat' || owner.userId !== this.allowedUserId) continue;
        try { await this.deliver(submission); }
        catch { await this.configuration.updateWechat({ wechatLastError: '微信消息投递失败，恢复后自动继续投递。' }); }
      }
    } catch {
      await this.configuration.updateWechat({ wechatLastError: '微信消息处理暂时失败，已接收的消息会在恢复后继续处理。' }).catch(() => undefined);
    } finally { this.busy = false; }
  }

  private async processEvent(event: typeof wechatEvents.$inferSelect): Promise<void> {
    // work() may have captured this receipt before a reset retired the queue.
    const [current] = await this.db.select({ status: wechatEvents.status }).from(wechatEvents).where(eq(wechatEvents.id, event.id)).limit(1);
    if (current?.status !== 'queued') return;
    const [chat] = await this.db.select().from(externalChats).where(eq(externalChats.id, event.chatId)).limit(1);
    const payload = event.payload;
    if (payload.action) {
      await this.applyAction(event.id, chat.id, payload.action as WechatAction, record(payload.form));
      return;
    }
    const text = string(payload.text);
    if (!text) throw new BadRequestException(`目前支持文字消息；${string(record(payload.context).mediaKind) ? `收到的${mediaLabel(record(payload.context).mediaKind as 'image' | 'voice' | 'file' | 'video')}无法处理，` : ''}请直接发送文字。`);
    const [received] = await this.db.select({ executionId: chatSubmissions.executionId }).from(chatSubmissions).where(eq(chatSubmissions.id, event.id)).limit(1);
    await this.dispatchFromChannel({ submissionId: event.id, message: text, target: { kind: 'conversation' }, executionId: received?.executionId ?? chat.executionId }, chat.id);
  }

  private async dispatchFromChannel(input: import('@worklite/contracts').DispatchChatRequest, chatId: string) {
    const [chat] = await this.db.select().from(externalChats).where(eq(externalChats.id, chatId)).limit(1);
    await this.db.insert(chatSubmissions).values({ id: input.submissionId, workspaceId: chat.workspaceId, chatId, executionId: input.executionId, message: input.message, target: input.target }).onConflictDoNothing();
    if (!await this.deliveryOpen(input.submissionId)) return;
    const result = await (this.chatInstance ??= this.dispatches.registerChannel('wechat')).dispatch(request, input);
    if (result.reference.kind === 'conversation') {
      const executionId = result.reference.executionId;
      this.db.transaction((transaction) => {
        const bound = transaction.update(externalChats).set({ executionId, updatedAt: new Date() }).where(and(eq(externalChats.id, chatId), sql`exists (select 1 from chat_submissions where id = ${input.submissionId} and settled = 0)`, input.executionId ? eq(externalChats.executionId, input.executionId) : isNull(externalChats.executionId))).run();
        if (bound.changes > 0) transaction.update(chatSubmissions).set({ executionId }).where(and(eq(chatSubmissions.chatId, chatId), isNull(chatSubmissions.executionId))).run();
      });
    }
    return result;
  }

  private async applyAction(eventId: string, chatId: string, action: WechatAction, form: Json): Promise<void> {
    const answer = string(form.answer).trim();
    const [accepted] = await this.db.select({ reference: chatSubmissions.reference }).from(chatSubmissions).where(eq(chatSubmissions.id, eventId)).limit(1);
    if (accepted?.reference) {
      if (action.newConversation && accepted.reference.kind === 'conversation') await this.db.update(externalChats).set({ executionId: accepted.reference.executionId, updatedAt: new Date() }).where(and(eq(externalChats.id, chatId), eq(externalChats.executionId, action.executionId)));
      return;
    }
    const current = await this.executions.get(request, 'personal', CHAT_AGENT_ID, action.executionId);
    const chat = this.db.select({ workspaceId: externalChats.workspaceId }).from(externalChats).where(eq(externalChats.id, chatId)).get()!;
    if (current.pendingQuestion?.id !== action.questionId && !backgroundChatQuestions(this.db, chat.workspaceId, [action.executionId])
      .some(({ question }) => question.id === action.questionId)) throw new ConflictException('该问题已失效，请直接发送新的请求。');
    await this.dispatchFromChannel({ submissionId: eventId, message: action.answer ?? answer, target: { kind: 'conversation' }, executionId: action.executionId, questionId: action.questionId, recoveryDecision: action.recoveryDecision, newConversation: action.newConversation }, chatId);
    if (action.newConversation) {
      const [acceptedAnswer] = await this.db.select({ reference: chatSubmissions.reference }).from(chatSubmissions).where(eq(chatSubmissions.id, eventId)).limit(1);
      if (acceptedAnswer?.reference?.kind === 'conversation') await this.db.update(externalChats).set({ executionId: acceptedAnswer.reference.executionId, updatedAt: new Date() }).where(and(eq(externalChats.id, chatId), eq(externalChats.executionId, action.executionId)));
    }
  }

  private async replyMediaKind(chat: typeof externalChats.$inferSelect, reference: WechatReplyImage): Promise<'image' | 'file'> {
    if (reference.asFile) return 'file';
    if (reference.kind === 'artifact') {
      const [artifact] = await this.db.select({ format: artifacts.format }).from(artifacts)
        .where(and(eq(artifacts.id, reference.id), eq(artifacts.workspaceId, chat.workspaceId))).limit(1);
      return artifact && artifact.format !== 'image' ? 'file' : 'image';
    }
    return this.attachments.open(chat.workspaceId, reference.id).attachment.mimeType.startsWith('image/') ? 'image' : 'file';
  }

  // Resolve registered bytes within the conversation workspace; never follow supplied URLs.
  private async sendReplyMedia(chat: typeof externalChats.$inferSelect, reference: WechatReplyImage, key: string, kind: 'image' | 'file', submissionId: string): Promise<{ messageId: string; mimeType: string; size: number } | null> {
    const clientId = digest(`wechat:${key}`).slice(0, 32);
    if (kind === 'file') {
      let file: { content: Buffer; fileName: string; mimeType: string };
      if (reference.kind === 'artifact') file = await readArtifactFileContent(this.db, this.artifactStorage, chat.workspaceId, reference.id);
      else {
        const { attachment, path } = this.attachments.open(chat.workspaceId, reference.id);
        file = { content: await readLocalFile(path, MAX_LOCAL_FILE_BYTES), fileName: safeFileName(attachment.fileName), mimeType: attachment.mimeType };
      }
      inspectWechatFile(file.content);
      const uploaded = await uploadFileToCdn(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, toUserId: chat.externalId, content: file.content });
      if (!await this.deliveryOpen(submissionId)) return null;
      const result = await sendFileMessage(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, toUserId: chat.externalId, file: uploaded, fileName: file.fileName, contextToken: chat.contextToken ?? '', clientId });
      return { messageId: result.messageId || clientId, mimeType: file.mimeType, size: file.content.length };
    }
    const image = reference.kind === 'artifact'
      ? (await readArtifactImageContent(this.db, this.artifactStorage, chat.workspaceId, reference.id)).content
      : await readLocalFile(this.attachments.open(chat.workspaceId, reference.id).path, MAX_LOCAL_FILE_BYTES, '图片');
    const { mimeType } = await inspectWechatImage(image);
    const uploaded = await uploadImageToCdn(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, toUserId: chat.externalId, image });
    if (!await this.deliveryOpen(submissionId)) return null;
    const result = await sendImageMessage(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, toUserId: chat.externalId, image: uploaded, contextToken: chat.contextToken ?? '', clientId });
    return { messageId: result.messageId || clientId, mimeType, size: image.length };
  }

  // WeChat delivers whole text messages; there is no editable card or typewriter channel.
  // The fingerprint therefore covers only deliverable states — acceptance, a pending question,
  // a task status change, or the terminal reply — so ordinary model deltas never send.
  private readonly deliveries = new Map<string, Promise<void>>();
  private deliver(submission: Submission): Promise<void> {
    const key = submission.chatId ?? submission.id;
    const previous = this.deliveries.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.deliverNow(submission));
    this.deliveries.set(key, next);
    void next.finally(() => { if (this.deliveries.get(key) === next) this.deliveries.delete(key); }).catch(() => undefined);
    return next;
  }

  private async deliverNow(submission: Submission): Promise<void> {
    if (!await this.deliveryOpen(submission.id)) return;
    const chatId = submission.chatId!;
    const reference = submission.reference;
    if (reference?.kind === 'conversation' && reference.deliverAfter && Date.parse(reference.deliverAfter) > Date.now()) return;
    let text: string | null = null;
    let terminal = false;
    let deliveredAgentSeq: number | undefined;
    let questionId: string | undefined;
    if (submission.error) {
      text = `请求失败：${submission.error}`;
      terminal = true;
    } else if (reference?.kind === 'upgrade') {
      const job = this.upgrades.view(reference.jobId);
      const statuses: Record<string, string> = { proposed: '等待重新部署指令', authorized: '部署已启动', preflighting: '正在预检', draining: '正在交接任务', frozen: '即将切换', switching: '正在切换', recovering: '正在恢复旧版本', succeeded: '部署完成', rolled_back: '已恢复旧版本', failed: '部署未完成' };
      text = `【WorkLite 部署】${statuses[job.phase] ?? job.phase}\n版本：${job.releaseHash.slice(0, 12)}${job.error ? `\n${job.error}` : ''}`;
      terminal = ['proposed', 'succeeded', 'rolled_back', 'failed'].includes(job.phase);
    } else if (reference?.kind === 'conversation' && reference.agentMessageId) {
      const execution = await this.executions.get(request, 'personal', CHAT_AGENT_ID, reference.executionId);
      const message = execution.messages.find((item) => item.id === reference.agentMessageId);
      if (!message) throw new Error('Agent message is unavailable.');
      deliveredAgentSeq = message.agentMessage?.seq;
      if (message.agentMessage?.format === 'question') {
        if (execution.pendingQuestion?.id !== message.id) {
          const stillPending = backgroundChatQuestions(this.db, submission.workspaceId, [execution.id])
            .some(({ question }) => question.id === message.id);
          if (!stillPending) this.db.update(chatSubmissions).set({ settled: true }).where(eq(chatSubmissions.id, submission.id)).run();
          return;
        }
        questionId = message.id;
      }
      text = message.progressReport ? chatProgressText(message.progressReport, message.createdAt) : `${message.agentMessage ? `@${message.agentMessage.agentName}\n` : ''}${message.content}`;
      terminal = true;
    } else if (reference?.kind === 'conversation' && reference.dispatchNotice !== undefined) {
      // This closed window is committed with the launch, independent of the Chat turn's
      // state or later replies. It uses the ordinary receipts/retry path below.
      if (typeof reference.dispatchNotice !== 'string' || !reference.dispatchNotice.trim()) {
        await this.db.update(chatSubmissions).set({ settled: true }).where(and(eq(chatSubmissions.id, submission.id), eq(chatSubmissions.settled, false), deliveredAgentSeq === undefined ? undefined : sql`json_extract(${chatSubmissions.reference}, '$.agentMessageSeq') = ${deliveredAgentSeq}`));
        return;
      }
      text = reference.dispatchNotice;
      terminal = true;
    } else if (reference?.kind === 'conversation' && reference.authorizationNotice) {
      const notice = reference.authorizationNotice;
      const action = this.db.select().from(agentPendingActions).where(and(eq(agentPendingActions.id, notice.actionId), eq(agentPendingActions.workspaceId, submission.workspaceId))).get();
      // A delayed delivery must not send an expired or replaced QR image.
      if (action?.status === 'pending' && action.expiresAt && action.expiresAt.getTime() > Date.now() && action.expiresAt.toISOString() === notice.expiresAt) {
        text = `${notice.markdown}\n\n二维码有效期至 ${action.expiresAt.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' })}。`;
      } else if (action?.status === 'completed' || action?.status === 'cancelled' || !action) {
        await this.db.update(chatSubmissions).set({ settled: true }).where(and(eq(chatSubmissions.id, submission.id), eq(chatSubmissions.settled, false), deliveredAgentSeq === undefined ? undefined : sql`json_extract(${chatSubmissions.reference}, '$.agentMessageSeq') = ${deliveredAgentSeq}`));
        return;
      } else text = notice.scanUrl === 'https://mp.weixin.qq.com/' ? '公众号登录等待已过期，请在对话中重新发起登录。' : `二维码已过期，可打开授权页面刷新：${notice.scanUrl}`;
      terminal = true;
    } else if (reference?.kind === 'conversation') {
      const execution = await this.executions.get(request, 'personal', CHAT_AGENT_ID, reference.executionId);
      const start = reference.afterMessageId ? execution.messages.findIndex((message) => message.id === reference.afterMessageId) + 1 : 0;
      const end = reference.untilMessageId ? execution.messages.findIndex((message) => message.id === reference.untilMessageId) + 1 : undefined;
      const messages = execution.messages.slice(start, end);
      const replies = messages.filter((message) => message.role === 'assistant' && !message.agentMessage)
        .map((message) => message.progressReport ? chatProgressText(message.progressReport, message.createdAt) : message.content).filter(Boolean);
      // A finished Chat reply is ready even while other work keeps the conversation running.
      const waitingOnBackground = !replies.length && ['running', 'waiting_for_input'].includes(execution.conversationStatus ?? '');
      const executionStatus = reference.completionStatus ?? (execution.status === 'completed' && waitingOnBackground ? 'running' : execution.status);
      terminal = ['completed', 'failed', 'cancelled'].includes(executionStatus);
      if (terminal && !reference.completionStatus) await this.db.update(chatSubmissions).set({ reference: { ...reference, untilMessageId: execution.messages.at(-1)?.id ?? null, completionStatus: execution.status, completionError: execution.error } }).where(and(eq(chatSubmissions.id, submission.id), eq(chatSubmissions.settled, false)));
      if (terminal) {
        // Other Agents' reports only replace the empty completion notice. A legacy Chat
        // result for this turn already carries its own final reply.
        const alreadyReported = messages.some(({ agentMessage }) => {
          if (!agentMessage) return false;
          if (!replies.length) return agentMessage.format === 'result' || agentMessage.format === 'question' || agentMessage.dedupeKey?.startsWith('platform:');
          return agentMessage.format === 'result' && agentMessage.executionId === reference.executionId
            && (!reference.backgroundTaskId || !agentMessage.backgroundTaskId || agentMessage.backgroundTaskId === reference.backgroundTaskId);
        });
        if (executionStatus === 'completed' && alreadyReported) {
          await this.db.update(chatSubmissions).set({ settled: true }).where(and(eq(chatSubmissions.id, submission.id), eq(chatSubmissions.settled, false)));
          return;
        }
        const failure = reference.completionError || (!reference.completionStatus ? execution.error : null);
        if (executionStatus === 'failed') text = `失败：${execution.errorCode ?? 'internal'}${failure ? ` · ${failure}` : ''}${replies.length ? `\n\n${replies.join('\n\n')}` : ''}`;
        else if (executionStatus === 'cancelled') text = `本轮对话已取消。${replies.length ? `\n\n${replies.join('\n\n')}` : ''}`;
        else if (replies.length) text = replies.join('\n\n');
        else {
          text = chatTerminalSummary(executionStatus, execution.errorCode);
        }
      } else if (execution.status === 'waiting_for_input' && execution.pendingQuestion) {
        const question = execution.pendingQuestion;
        // Agent questions already have a durable message report. Keep this turn window
        // open for settlement, but never send the same question through a second route.
        if (execution.messages.some((message) => message.id === question.id && message.agentMessage?.format === 'question')) return;
        questionId = question.id;
        if (question.action === 'new_conversation') {
          text = '请回复「新对话」开始新对话。';
        } else {
          text = question.question;
          if (question.options.length) text += `\n\n${question.options.map((option, index) => `${index + 1}. ${option}`).join('\n')}`;
          if (question.recovery) text += `\n\n请回复「采用已有命令结果」或「标记操作失败」。${question.recovery.commandExecutionId ? '也可回复其他内容说明处理方式。' : ''}`;
          else text += '\n\n请直接回复你的答案。';
        }
      } else if (execution.contextCompaction) {
        const progress = execution.contextCompaction;
        if (progress.status === 'running') {
          // Send the start immediately, then at most one intermediate update per 30 seconds.
          // Completion/failure bypass this throttle and use the durable receipt path below.
          if (submission.deliveryFingerprint && progress.completed > 0 && Date.now() - submission.updatedAt.getTime() < 30_000) return;
          text = `正在压缩对话历史（第 ${progress.round} 轮，${progress.completed}/${progress.total} 段），完成后继续处理你的要求。`;
        } else if (progress.status === 'completed') text = '对话历史压缩完成，正在继续处理你的要求。';
        else if (progress.status === 'failed') text = '对话历史压缩失败，原始记录已保留。';
      }
    }
    if (text === null) {
      // Nothing to report yet (freshly received, dispatch not committed, or still running):
      // signal typing instead of sending a placeholder text message. Best-effort and silent;
      // the user sees no feedback only if the platform itself cannot carry typing status.
      const [chat] = await this.db.select().from(externalChats).where(eq(externalChats.id, chatId)).limit(1);
      if (chat && await this.deliveryOpen(submission.id)) await this.signalTyping(chat.externalId, chat.contextToken ?? undefined, false);
      return;
    }
    // Send prose and every media reference in source order; text limits must never discard later media.
    const parts = reference?.kind === 'conversation' && reference.dispatchNotice !== undefined
      ? [{ kind: 'text' as const, text }]
      : formatWechatReply(text);
    const fingerprint = digest(JSON.stringify({ kind: reference?.kind ?? 'pending', parts, terminal }));
    if (fingerprint === submission.deliveryFingerprint) {
      if (terminal) await this.db.update(chatSubmissions).set({ settled: true }).where(and(eq(chatSubmissions.id, submission.id), eq(chatSubmissions.settled, false), deliveredAgentSeq === undefined ? undefined : sql`json_extract(${chatSubmissions.reference}, '$.agentMessageSeq') = ${deliveredAgentSeq}`));
      return;
    }
    const [chat] = await this.db.select().from(externalChats).where(eq(externalChats.id, chatId)).limit(1);
    if (!chat) throw new Error('WeChat conversation is missing.');
    // A real message is about to land; clear any typing indicator so it does not linger.
    await this.signalTyping(chat.externalId, chat.contextToken ?? undefined, true);
    // The client id derives from the submission and content, so a retry after an uncertain
    // send replays the same platform idempotency key instead of producing a duplicate.
    const clientId = digest(`wechat:${submission.id}:${fingerprint}`).slice(0, 32);
    // Legacy/retried report windows share the immutable question identity too.
    const key = questionId ? `question:${chatId}:${questionId}` : `${submission.id}:${fingerprint.slice(0, 16)}`;
    try {
      let lastMessageId = '';
      for (const [index, part] of parts.entries()) {
        const partKey = `${key}:part:${index}`;
        const delivered = await this.deliveryReceipt(partKey);
        if (delivered) {
          lastMessageId = delivered.messageId || lastMessageId;
          continue;
        }
        if (!await this.deliveryOpen(submission.id)) return;
        const partClientId = digest(`wechat:${partKey}`).slice(0, 32);
        let partText: string;
        if (part.kind === 'text') partText = part.text;
        else {
          let sent: { messageId: string; mimeType: string; size: number };
          let mediaKind: 'image' | 'file' = part.asFile ? 'file' : 'image';
          try {
            mediaKind = await this.replyMediaKind(chat, part);
            const media = await this.sendReplyMedia(chat, part, partKey, mediaKind, submission.id);
            if (!media) return;
            sent = media;
          } catch (error) {
            const reason = error instanceof Error ? error.message : '微信附件发送失败。';
            await this.recordDelivery(chatId, partKey, 'failed', { operation: `${mediaKind}.send`, purpose: `chat-${part.kind}`, mediaId: part.id }, reason);
            // An expired session cannot deliver the fallback either; keep it retryable and
            // let the existing outer handler update login state.
            if (error instanceof ILinkApiError && (error.errcode === ILINK_STALE_TOKEN_ERRCODE || error.ret === ILINK_STALE_TOKEN_ERRCODE)) throw error;
            partText = mediaKind === 'file' ? wechatFileFailureText(error) : wechatImageFailureText(error);
            const fallbackClientId = digest(`wechat:${partKey}:fallback`).slice(0, 32);
            if (!await this.deliveryOpen(submission.id)) return;
            const fallback = await sendTextMessage(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, toUserId: chat.externalId, text: partText, contextToken: chat.contextToken ?? '', clientId: fallbackClientId });
            lastMessageId = fallback.messageId || fallbackClientId;
            // A delivered fallback settles only this occurrence, allowing later media through.
            await this.recordDelivery(chatId, partKey, 'done', { operation: 'message.send', purpose: `${mediaKind}-fallback`, mediaId: part.id, clientId: fallbackClientId, messageId: lastMessageId, text: partText });
            continue;
          }
          lastMessageId = sent.messageId;
          await this.recordDelivery(chatId, partKey, 'done', {
            operation: `${mediaKind}.send`, purpose: `chat-${part.kind}`, mediaId: part.id,
            clientId: partClientId, messageId: sent.messageId, mimeType: sent.mimeType, size: sent.size,
          });
          continue;
        }
        const result = await sendTextMessage(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, toUserId: chat.externalId, text: partText, contextToken: chat.contextToken ?? '', clientId: partClientId });
        lastMessageId = result.messageId || partClientId;
        await this.recordDelivery(chatId, partKey, 'done', { operation: 'message.send', clientId: partClientId, messageId: lastMessageId, text: partText });
      }
      await this.db.update(chatSubmissions).set({ outputMessageId: lastMessageId || clientId, deliveryFingerprint: fingerprint, settled: terminal, updatedAt: new Date() }).where(and(eq(chatSubmissions.id, submission.id), eq(chatSubmissions.settled, false), deliveredAgentSeq === undefined ? undefined : sql`json_extract(${chatSubmissions.reference}, '$.agentMessageSeq') = ${deliveredAgentSeq}`));
    } catch (error) {
      const reason = error instanceof ILinkApiError ? error.message : '微信消息发送暂时失败，恢复后将继续投递。';
      await this.recordDelivery(chatId, key, 'failed', { operation: 'message.send', clientId, text }, reason);
      if (error instanceof ILinkApiError && (error.errcode === ILINK_STALE_TOKEN_ERRCODE || error.ret === ILINK_STALE_TOKEN_ERRCODE)) {
        await this.configuration.updateWechat({ wechatStatus: 'error', wechatLastError: '微信登录已过期，请重新扫码登录。' });
      }
      throw error;
    }
  }

  // Typing is a best-effort presence signal: a failure here must never block or fail the
  // surrounding reply delivery, so every error is swallowed after a debug log.
  private async signalTyping(toUserId: string, contextToken: string | undefined, cancel: boolean): Promise<void> {
    try {
      let cached = this.typingTickets.get(toUserId);
      if (!cached || Date.now() - cached.fetchedAt > TYPING_TICKET_TTL_MS) {
        const ticket = await fetchTypingTicket(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, userId: toUserId, contextToken });
        if (!ticket) return;
        cached = { ticket, fetchedAt: Date.now() };
        this.typingTickets.set(toUserId, cached);
      }
      await sendTyping(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, userId: toUserId, typingTicket: cached.ticket, cancel });
    } catch (error) {
      this.logger.debug(`WeChat typing indicator signal failed (non-fatal): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async deliveryOpen(submissionId: string): Promise<boolean> {
    const [submission] = await this.db.select({ settled: chatSubmissions.settled, workspaceId: chatSubmissions.workspaceId, executionId: chatSubmissions.executionId, chatId: chatSubmissions.chatId }).from(chatSubmissions).where(and(eq(chatSubmissions.id, submissionId),
      sql`not exists (select 1 from chat_conversation_sessions session where session.id = ${chatSubmissions.executionId} and session.state <> 'active')`,
      sql`(${chatSubmissions.executionId} is null or exists (select 1 from external_chats route where route.id = ${chatSubmissions.chatId} and route.execution_id = ${chatSubmissions.executionId}))`,
    )).limit(1);
    if (!submission || submission.settled || !submission.chatId) return false;
    if (!submission.executionId) return true;
    return chatChannelManager.bindings(this.db, submission.workspaceId, submission.executionId).some((route) => route.id === submission.chatId && route.channel === 'wechat');
  }

  /** Successful text, image and fallback receipts survive a partial-delivery retry. */
  private async deliveryReceipt(key: string): Promise<{ messageId: string } | null> {
    const [existing] = await this.db.select({ payload: wechatEvents.payload }).from(wechatEvents).where(eq(wechatEvents.id, `outbound:${key}:done`)).limit(1);
    return existing ? { messageId: string(record(existing.payload).messageId) } : null;
  }

  private async recordDelivery(chatId: string, key: string, status: 'done' | 'failed', payload: Json, error: string | null = null) {
    const id = `outbound:${key}:${status}`;
    await this.db.insert(wechatEvents).values({ id, chatId, status, payload: { direction: 'outbound', ...payload }, error })
      .onConflictDoUpdate({ target: wechatEvents.id, set: { payload: { direction: 'outbound', ...payload }, error } });
  }
}
