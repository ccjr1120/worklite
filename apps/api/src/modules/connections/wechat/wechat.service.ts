import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import type { ConversationMessage, ConversationStreamEvent, WechatLoginView } from '@worklite/contracts';
import { agentPackageDirectory } from '../../agent-packages/agent-packages';
import { MessageChannelsService } from '../message-channels.service';
import { ChatService } from '../../chat/chat.service';
import { ConversationsService } from '../../chat/conversations.service';
import { ChatChannelConfigurationService } from '../chat-channel-configuration.service';
import { encryptSecret } from '../connection-secrets';
import {
  downloadInboundImage, fetchBotQrCode, fetchTypingTicket, getUpdates, ILINK_DEFAULT_BASE_URL, ILINK_STALE_TOKEN_ERRCODE, ILinkApiError,
  MESSAGE_TYPE_USER, parseInboundMessage, pollQrCodeStatus, sendFileMessage, sendImageMessage, sendTextMessage, sendTyping, sniffImageMimeType,
  uploadFileToCdn, uploadImageToCdn, type FetchLike, type ILinkInboundMessage, type ILinkRawMessage,
} from './ilink';
import { formatWechatReply } from './wechat-reply-format';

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

const LOGIN_TTL_MS = 5 * 60_000;
const MAX_QR_REFRESHES = 2;
const TYPING_TICKET_TTL_MS = 60 * 60_000;
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp)$/i;
export const WECHAT_CONNECT_FAILURE_ESCALATION_MS = 10 * 60_000;

export function monitorFailureState(failures: number, failingForMs: number): { status: 'connecting' | 'error'; reason: string } | null {
  if (failures < 3) return null;
  if (failingForMs >= WECHAT_CONNECT_FAILURE_ESCALATION_MS) return { status: 'error', reason: '微信连接持续失败，请检查网络或重新扫码登录。' };
  return { status: 'connecting', reason: '微信连接暂时失败，正在自动重试。' };
}

// The channel's one adapter-owned command: an exact match starts a new conversation without reaching Chat.
const NEW_CONVERSATION_COMMANDS = new Set(['新对话', '/新对话', '／新对话']);
export const WECHAT_NEW_CONVERSATION_REPLY = '已开启新对话。';
export function isWechatNewConversationCommand(text: string): boolean {
  return NEW_CONVERSATION_COMMANDS.has(text.trim());
}

const STATUS_LABELS: Record<string, string> = { pending: '待执行', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消' };

/** WeChat text for one unified reply; media is sent separately as native messages. */
export function wechatText(message: ConversationMessage): string[] {
  switch (message.kind) {
    case 'note': return formatWechatReply(message.payload.text);
    // Progress updates are merged per task: only the latest reported step is shown.
    case 'progress': return formatWechatReply(message.payload.items.map((item) => {
      const latest = item.progress?.trim().split('\n')[0];
      return `【${STATUS_LABELS[item.status]}】${item.title}${latest ? `\n最近一步：${latest}` : ''}`;
    }).join('\n'));
    case 'question': return formatWechatReply([
      `【需要你回答】${message.payload.text}`,
      ...(message.payload.options ?? []).map((option, index) => `${index + 1}. ${option}`),
      '直接回复文字作答。',
    ].join('\n'));
    case 'result': return formatWechatReply(`【${STATUS_LABELS[message.payload.status]}】${message.payload.title}\n\n${message.payload.text}`);
    case 'artifact': return message.payload.description ? formatWechatReply(message.payload.description) : [];
    case 'tool': return [];
    case 'input': return [];
  }
}

function mediaPaths(message: ConversationMessage): string[] {
  if (message.kind === 'artifact') return [message.payload.path];
  if (message.kind === 'result') return message.payload.attachments;
  return [];
}

/** The WeChat channel: one allowed user, bound to one conversation at a time. */
@Injectable()
export class WechatService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WechatService.name);
  private readonly fetchImpl: FetchLike = ((input, init) => fetch(input, init)) as FetchLike;
  private monitorAbort?: AbortController;
  private stopped = false;
  private generation = 0;
  private allowedUserId = '';
  private token = '';
  private baseUrl = ILINK_DEFAULT_BASE_URL;
  private contextToken = '';
  private conversationId = '';
  private login: LoginSession | null = null;
  private deliveredSequence = 0;
  private deliveredFragment = 0;
  private sending = false;
  private deliveryTimer?: NodeJS.Timeout;
  private readonly seen = new Set<string>();
  private typingTicket?: { ticket: string; fetchedAt: number };
  private unsubscribe?: () => void;

  constructor(
    private readonly configuration: ChatChannelConfigurationService,
    private readonly conversations: ConversationsService,
    private readonly chat: ChatService,
    private readonly messages: MessageChannelsService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (process.env.WORKLITE_PREFLIGHT === '1') return;
    this.unsubscribe = this.messages.subscribe((conversationId, event) => {
      if (conversationId === this.conversationId && this.token) this.onEvent(event);
    });
    await this.connect();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.generation += 1;
    this.monitorAbort?.abort();
    clearTimeout(this.deliveryTimer);
    this.login?.abort.abort();
  }

  loginView(): WechatLoginView | null {
    const session = this.login;
    if (!session) return null;
    if ((session.status === 'pending' || session.status === 'scanned') && Date.now() - session.startedAt > LOGIN_TTL_MS) {
      session.status = 'expired';
      session.abort.abort();
    }
    return { id: session.id, status: session.status, qrCodeUrl: session.status === 'pending' || session.status === 'scanned' ? session.qrCodeUrl : null, error: session.error };
  }

  async startLogin(): Promise<WechatLoginView> {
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
            const qr = await fetchBotQrCode(this.fetchImpl);
            if (this.login !== session) return;
            Object.assign(session, { qrcode: qr.qrcode, qrCodeUrl: qr.qrCodeUrl, refreshes: session.refreshes + 1, status: 'pending' });
            continue;
          }
          session.status = 'expired';
          return;
        }
        if (result.status === 'need_verifycode' || result.status === 'verify_code_blocked') {
          Object.assign(session, { status: 'error', error: '微信要求额外安全验证，请稍后在微信中完成验证后重新扫码。' });
          return;
        }
        if (result.status === 'binded_redirect') {
          Object.assign(session, { status: 'error', error: '该微信账号已在其他位置登录，请先退出后重新扫码。' });
          return;
        }
        if (!result.botToken || !result.botId) {
          Object.assign(session, { status: 'error', error: '微信登录确认缺少凭据，请重新扫码。' });
          return;
        }
        await this.configuration.updateWechat({
          wechatBotId: result.botId, wechatBotToken: encryptSecret(result.botToken), wechatBaseUrl: result.baseUrl || ILINK_DEFAULT_BASE_URL,
          ...(result.userId ? { wechatAllowedUserId: result.userId } : {}),
          wechatContextToken: '', wechatConversationId: '', wechatDeliveredSequence: 0, wechatDeliveredFragment: 0,
          wechatEnabled: true, wechatStatus: 'connecting', wechatLastError: result.userId ? null : '登录成功，但未获得用户标识；请在渠道设置中手动填写允许的用户。', wechatSyncBuf: '',
        });
        session.status = 'confirmed';
        void this.connect();
        return;
      } catch {
        if (this.login !== session || session.abort.signal.aborted) return;
        if (++failures >= 3) {
          Object.assign(session, { status: 'error', error: '微信登录状态查询失败，请重新获取二维码。' });
          return;
        }
        await sleep(2_000);
      }
    }
  }

  async connect(): Promise<void> {
    const generation = ++this.generation;
    this.monitorAbort?.abort();
    clearTimeout(this.deliveryTimer);
    this.deliveryTimer = undefined;
    const config = await this.configuration.wechatSecret().catch(async () => {
      if (generation === this.generation) {
        this.token = '';
        await this.configuration.updateWechat({ wechatStatus: 'error', wechatLastError: '无法读取微信登录凭据，请重新扫码登录。' });
      }
      return null;
    });
    if (!config || generation !== this.generation || this.stopped) return;
    if (!config.wechatEnabled || !config.botToken) {
      this.token = '';
      await this.configuration.updateWechat({ wechatStatus: 'disconnected', wechatLastError: null });
      return;
    }
    this.stopped = false;
    this.allowedUserId = config.wechatAllowedUserId;
    this.token = config.botToken;
    this.baseUrl = config.wechatBaseUrl || ILINK_DEFAULT_BASE_URL;
    this.contextToken = config.wechatContextToken;
    this.conversationId = config.wechatConversationId;
    this.deliveredSequence = config.wechatDeliveredSequence;
    this.deliveredFragment = config.wechatDeliveredFragment;
    this.typingTicket = undefined;
    this.scheduleDelivery();
    const state = async (status: 'connecting' | 'connected' | 'error', reason: string | null = null) => {
      if (generation === this.generation && !this.stopped) await this.configuration.updateWechat({ wechatStatus: status, wechatLastError: reason });
    };
    await state('connecting');
    void this.monitor(generation, config.wechatSyncBuf, state);
  }

  async disconnect() {
    this.generation += 1;
    this.monitorAbort?.abort();
    this.token = '';
    clearTimeout(this.deliveryTimer);
    this.deliveryTimer = undefined;
    return this.configuration.updateWechat({ wechatEnabled: false, wechatStatus: 'disconnected', wechatLastError: null });
  }

  // The sync cursor is saved only after its messages are handled.
  private async monitor(generation: number, initialBuf: string, state: (status: 'connecting' | 'connected' | 'error', reason?: string | null) => Promise<void>): Promise<void> {
    let syncBuf = initialBuf;
    let failures = 0;
    let firstFailureAt = 0;
    let timeoutMs = 35_000;
    while (generation === this.generation && !this.stopped) {
      const abort = new AbortController();
      this.monitorAbort = abort;
      try {
        const updates = await getUpdates(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, syncBuf, timeoutMs, signal: abort.signal });
        if (generation !== this.generation || this.stopped) break;
        failures = 0;
        firstFailureAt = 0;
        if (updates.longpollingTimeoutMs) timeoutMs = updates.longpollingTimeoutMs;
        for (const raw of updates.msgs) {
          if (generation !== this.generation || this.stopped) return;
          await this.receive(raw);
        }
        if (generation !== this.generation || this.stopped) return;
        if (updates.getUpdatesBuf !== syncBuf) {
          syncBuf = updates.getUpdatesBuf;
          await this.configuration.updateWechat({ wechatSyncBuf: syncBuf });
        }
        await state('connected');
      } catch (error) {
        if (abort.signal.aborted || generation !== this.generation || this.stopped) break;
        if (error instanceof ILinkApiError && (error.errcode === ILINK_STALE_TOKEN_ERRCODE || error.ret === ILINK_STALE_TOKEN_ERRCODE)) {
          await state('error', '微信登录已过期，请重新扫码登录。');
          break;
        }
        failures += 1;
        if (!firstFailureAt) firstFailureAt = Date.now();
        const failure = monitorFailureState(failures, Date.now() - firstFailureAt);
        if (failure) await state(failure.status, failure.reason);
        await sleep(failures >= 3 ? 30_000 : 2_000);
      }
    }
  }

  private async receive(raw: ILinkRawMessage): Promise<void> {
    const messageType = typeof raw.message_type === 'number' ? raw.message_type : Number(raw.message_type);
    if (messageType !== MESSAGE_TYPE_USER) return;
    const message = parseInboundMessage(raw);
    if (!message || message.groupId || this.seen.has(message.messageId)) return;
    if (message.fromUserId !== this.allowedUserId) {
      this.logger.warn(`WeChat message rejected: sender ${createHash('sha256').update(message.fromUserId).digest('hex').slice(0, 12)} is not allowed.`);
      return;
    }
    if (message.contextToken && message.contextToken !== this.contextToken) {
      this.contextToken = message.contextToken;
      await this.configuration.updateWechat({ wechatContextToken: message.contextToken });
      this.scheduleDelivery();
    }
    if (isWechatNewConversationCommand(message.text)) {
      await this.bind(this.conversations.create('wechat').id);
      this.conversations.append(this.conversationId, 'note', { text: WECHAT_NEW_CONVERSATION_REPLY });
      this.remember(message.messageId);
      return;
    }
    const text = [message.text, ...await this.saveInboundImages(message)].filter(Boolean).join('\n\n');
    if (!text.trim()) return;
    if (!this.conversationId) await this.bind(this.conversations.create('wechat').id);
    // An open question is answered by the next text, oldest question first.
    const [questionId] = this.messages.questions(this.conversationId).openQuestions;
    if (questionId) {
      const question = this.messages.messages(this.conversationId).find((item) => item.kind === 'question' && item.payload.questionId === questionId);
      const number = /^\d+$/.test(text.trim()) ? Number(text.trim()) : 0;
      const option = question?.kind === 'question' && number > 0 ? question.payload.options?.[number - 1] : undefined;
      this.chat.answer(this.conversationId, questionId, option ?? text);
    }
    else this.chat.send(this.conversationId, text);
    this.remember(message.messageId);
    this.scheduleDelivery();
  }

  private remember(id: string): void {
    this.seen.add(id);
    if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value!);
  }

  private async bind(conversationId: string): Promise<void> {
    await this.configuration.updateWechat({ wechatConversationId: conversationId, wechatDeliveredSequence: 0, wechatDeliveredFragment: 0 });
    this.conversationId = conversationId;
    this.deliveredSequence = 0;
    this.deliveredFragment = 0;
  }

  // Inbound images are saved as files and referenced by path in the message text.
  private async saveInboundImages(message: ILinkInboundMessage): Promise<string[]> {
    const directory = join(agentPackageDirectory('chat-agent'), 'inbox');
    const paths: string[] = [];
    for (const image of message.images.slice(0, 8)) {
      try {
        const body = await downloadInboundImage(this.fetchImpl, image);
        const mimeType = sniffImageMimeType(body);
        if (!mimeType) throw new Error('unsupported image type');
        await mkdir(directory, { recursive: true });
        const path = join(directory, `wechat-${message.messageId}-${paths.length + 1}.${mimeType.split('/')[1]}`);
        await writeFile(path, body);
        paths.push(`[图片] ${path}`);
      } catch (error) {
        this.logger.warn(`WeChat image skipped, messageId=${message.messageId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return paths;
  }

  private onEvent(event: ConversationStreamEvent): void {
    if (event.type === 'busy') { if (event.busy) void this.typing(); return; }
    if (event.type === 'message') this.scheduleDelivery();
  }

  private scheduleDelivery(delay = 400): void {
    if (this.sending || this.deliveryTimer || !this.token || !this.allowedUserId || !this.contextToken || !this.conversationId || this.stopped) return;
    this.deliveryTimer = setTimeout(() => {
      this.deliveryTimer = undefined;
      void this.deliver();
    }, delay);
    this.deliveryTimer.unref();
  }

  private async deliver(): Promise<void> {
    const generation = this.generation;
    const conversationId = this.conversationId;
    const current = () => generation === this.generation && conversationId === this.conversationId && !this.stopped;
    const target = this.target({});
    this.sending = true;
    let delay = 400;
    try {
      const messages = this.messages.messages(conversationId, this.deliveredSequence);
      const lastProgress = new Map<string, number>();
      for (const message of messages) {
        if (message.kind === 'progress') for (const item of message.payload.items) lastProgress.set(item.id, message.sequence);
        if (message.kind === 'result') lastProgress.set(message.payload.taskId, message.sequence);
      }
      for (const message of messages) {
        if (!current()) break;
        const resume = this.deliveredFragment;
        // Keep the fragment list stable once any part has been acknowledged.
        if (resume === 0 && message.kind === 'progress' && message.payload.items.length === 1 &&
            lastProgress.get(message.payload.items[0].id) !== message.sequence) {
          this.checkpoint(message.sequence, 0);
          continue;
        }
        const texts = wechatText(message);
        const files = mediaPaths(message);
        for (let i = resume; i < texts.length + files.length; i++) {
          if (!current()) return;
          const clientId = createHash('sha256').update(`${message.id}:${i}`).digest('hex').slice(0, 32);
          if (i < texts.length) await sendTextMessage(this.fetchImpl, { ...target, text: texts[i], clientId });
          else await this.sendMedia(files[i - texts.length], clientId, target);
          if (!current()) return;
          this.checkpoint(this.deliveredSequence, i + 1);
        }
        if (current()) this.checkpoint(message.sequence, 0);
      }
    } catch (error) {
      delay = 10_000;
      this.logger.warn(`WeChat delivery paused: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.sending = false;
      if (!this.stopped && this.conversationId && this.messages.messages(this.conversationId, this.deliveredSequence).length) this.scheduleDelivery(delay);
    }
  }

  private checkpoint(sequence: number, fragment: number): void {
    this.configuration.saveDelivery(this.conversationId, sequence, fragment);
    this.deliveredSequence = sequence;
    this.deliveredFragment = fragment;
  }

  private target<T extends object>(extra: T) {
    return { baseUrl: this.baseUrl, token: this.token, toUserId: this.allowedUserId, contextToken: this.contextToken, ...extra };
  }

  // A registered image goes out as a native image, anything else as a native file.
  private async sendMedia(path: string, clientId: string, target: { baseUrl: string; token: string; toUserId: string; contextToken: string }): Promise<void> {
    const info = isAbsolute(path) ? await stat(path).catch(() => undefined) : undefined;
    if (!info?.isFile()) {
      await sendTextMessage(this.fetchImpl, { ...target, text: `附件不存在：${basename(path)}`, clientId });
      return;
    }
    if (info.size > MAX_MEDIA_BYTES) {
      await sendTextMessage(this.fetchImpl, { ...target, text: `附件超过 10 MB，未发送：${basename(path)}`, clientId });
      return;
    }
    const content = await readFile(path);
    if (IMAGE_EXTENSIONS.test(path) && sniffImageMimeType(content)) {
      const image = await uploadImageToCdn(this.fetchImpl, { ...target, image: content });
      await sendImageMessage(this.fetchImpl, { ...target, image, clientId });
      return;
    }
    const file = await uploadFileToCdn(this.fetchImpl, { ...target, content });
    await sendFileMessage(this.fetchImpl, { ...target, file, fileName: basename(path), clientId });
  }

  // Typing is a best-effort presence signal and never blocks delivery.
  private async typing(): Promise<void> {
    try {
      if (!this.typingTicket || Date.now() - this.typingTicket.fetchedAt > TYPING_TICKET_TTL_MS) {
        const ticket = await fetchTypingTicket(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, userId: this.allowedUserId, contextToken: this.contextToken || undefined });
        if (!ticket) return;
        this.typingTicket = { ticket, fetchedAt: Date.now() };
      }
      await sendTyping(this.fetchImpl, { baseUrl: this.baseUrl, token: this.token, userId: this.allowedUserId, typingTicket: this.typingTicket.ticket });
    } catch (error) {
      this.logger.debug(`WeChat typing signal failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
