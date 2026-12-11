import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Header, Headers, HttpCode, NotFoundException, Param, Post, Query, Res, type OnModuleDestroy } from '@nestjs/common';
import { basename, dirname, extname, isAbsolute } from 'node:path';
import { stat } from 'node:fs/promises';
import type { Response } from 'express';
import {
  GROUP_AGENTS,
  type AgentRun, type AgentRunDetail, type CancelConversationRequest, type ConversationChannel, type ConversationDetail, type ConversationMessage, type ConversationStreamEvent, type ConversationSummary,
  type GroupAgentId, type InterruptConversationRequest, type QueuedConversationMessage, type SendConversationMessageRequest,
} from '@worklite/contracts';
import { ConversationsService, type Conversation } from '../chat/conversations.service';
import { FastRouterService } from '../chat/fast-router.service';
import { GroupTurnService } from '../chat/group-turn.service';
import { MessageChannelsService } from './message-channels.service';

import { isMessageUuid, VoiceStorage } from '../../infrastructure/voice-storage';

const CHANNELS: ConversationChannel[] = ['web', 'wechat'];

@Controller('conversations')
export class ConversationsController implements OnModuleDestroy {
  private readonly streams = new Set<Response>();

  onModuleDestroy(): void {
    for (const response of this.streams) response.end();
  }

  constructor(
    private readonly conversations: ConversationsService,
    private readonly group: GroupTurnService,
    private readonly router: FastRouterService,
    private readonly storage: VoiceStorage,
    private readonly messages: MessageChannelsService,
  ) {}

  @Get()
  list(@Query('channel') channel?: string): ConversationSummary[] {
    return this.conversations.list(channel ? requireChannel(channel) : undefined).map((item) => this.summary(item));
  }

  @Post()
  create(@Body() body: { channel?: string } = {}): ConversationSummary {
    return this.summary(this.conversations.create(requireChannel(body.channel ?? 'web')));
  }

  @Get(':id')
  detail(@Param('id') id: string): ConversationDetail {
    return {
      conversation: this.summary(this.conversations.get(id)), messages: this.messages.messages(id),
      queuedMessages: this.messages.queue(id).queuedMessages,
    };
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id') id: string): void {
    const conversation = this.conversations.get(id);
    if (conversation.channel === 'wechat' || this.group.isBusy(id) || this.router.isDispatching(id)) {
      throw new ConflictException('只能删除空闲的 Web 会话。');
    }
    this.storage.remove(id);
    this.conversations.remove(id);
  }

  @Post(':id/messages')
  @HttpCode(202)
  send(@Param('id') id: string, @Body() body: SendConversationMessageRequest): void {
    if (typeof body?.text !== 'string') throw new BadRequestException('text 须为字符串。');
    const web = this.conversations.get(id).channel === 'web';
    if (body.clientMessageId !== undefined && (!isMessageUuid(body.clientMessageId)
      || body.taskId !== undefined || body.stop || !web)) {
      throw new BadRequestException('clientMessageId 只适用于普通 Web 消息，须为 UUID。');
    }
    const { text, mentions, mentionPositions = [] } = body;
    const { voice, quote } = body;
    if (quote !== undefined && (!web || voice !== undefined || typeof quote?.messageId !== 'string' || !quote.messageId.trim())) {
      throw new BadRequestException('无法引用该消息。');
    }
    if (voice !== undefined && (!voice || !body.clientMessageId || voice.audioId !== body.clientMessageId || body.stop !== undefined
      || !Number.isInteger(voice.durationMs) || voice.durationMs < 1 || voice.durationMs > 120000
      || !Array.isArray(voice.peaks) || voice.peaks.length !== 32 || voice.peaks.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
      || !this.storage.find(id, voice.audioId))) {
      throw new BadRequestException('无效的语音消息或录音不存在。');
    }
    let end = 0;
    if (!Array.isArray(mentionPositions)) throw new BadRequestException('无效的提及位置。');
    for (const position of mentionPositions) {
      if (!position || !Array.isArray(mentions) || !mentions.includes(position.agent) || !Object.hasOwn(GROUP_AGENTS, position.agent) || !Number.isSafeInteger(position.start) || position.start < end) {
        throw new BadRequestException('无效的提及位置。');
      }
      const tag = `@${GROUP_AGENTS[position.agent]}`;
      if (!text.startsWith(tag, position.start)) throw new BadRequestException('提及位置与正文不符。');
      end = position.start + tag.length;
    }
    // A message nobody was @-mentioned in goes through Fast Router; an @ goes straight to the member.
    if (web) this.router.send(id, body.text, body.mentions, body.taskId, body.stop === true, body.clientMessageId, mentionPositions,
      voice && { audioId: voice.audioId, durationMs: voice.durationMs, peaks: voice.peaks }, quote?.messageId);
    else this.group.send(id, text, mentions, mentionPositions);
  }

  @Post(':id/interrupt')
  @HttpCode(200)
  interrupt(@Param('id') id: string, @Body() body: InterruptConversationRequest): { withdrawn?: QueuedConversationMessage } {
    if (body?.queuedMessageId !== undefined && typeof body.queuedMessageId !== 'string') throw new BadRequestException('queuedMessageId 须为字符串。');
    return { withdrawn: this.group.interrupt(id, requireAgent(body?.agent), body.queuedMessageId) };
  }

  @Post(':id/cancel')
  @HttpCode(202)
  cancel(@Param('id') id: string, @Body() body: CancelConversationRequest): void {
    if (this.conversations.get(id).channel === 'web') {
      if (!body?.runId) throw new BadRequestException('请选择要停止的任务。');
      this.group.deliver(id, requireAgent(body.agent), body.runId, '', true);
      return;
    }
    this.group.cancel(id, requireAgent(body?.agent), body.clearQueue === true);
  }

  @Get(':id/runs')
  listRuns(@Param('id') id: string): AgentRun[] {
    return this.messages.runs(id);
  }

  @Get(':id/runs/:runId')
  run(@Param('id') id: string, @Param('runId') runId: string): AgentRunDetail {
    return this.messages.run(id, runId);
  }

  @Get(':id/messages/:messageId/files/:index')
  async file(@Param('id') id: string, @Param('messageId') messageId: string, @Param('index') index: string, @Res() response: Response): Promise<void> {
    const message = this.messages.message(id, messageId);
    const voice = index === '0' && message.kind === 'input' && message.payload.voice ? this.storage.find(id, message.payload.voice.audioId) : undefined;
    const paths = message.kind === 'artifact' ? [message.payload.path] : [];
    const path = voice?.path ?? (/^\d+$/.test(index) ? paths[Number(index)] : undefined);
    if (!path || !isAbsolute(path) || !(await stat(path).catch(() => undefined))?.isFile()) {
      throw new NotFoundException('附件不存在。');
    }
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'private, no-store');
    const name = basename(path);
    const options = { root: dirname(path) };
    if (voice) response.setHeader('Content-Type', voice.type);
    const inline = Boolean(voice) || /^(?:\.png|\.jpe?g|\.gif|\.webp|\.avif|\.bmp|\.mp4)$/i.test(extname(path));
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => error ? reject(error) : resolve();
      if (inline) response.sendFile(name, options, done);
      else response.download(name, name, options, done);
    });
  }

  /** Server-sent events: missed messages after the cursor, then live messages, reply deltas and current turn state. */
  @Get(':id/events')
  @Header('Cache-Control', 'no-cache, no-transform')
  events(@Param('id') id: string, @Headers('last-event-id') lastEventId: string | undefined, @Query('after') after: string | undefined, @Res() response: Response): void {
    this.conversations.get(id);
    let cursor = Math.max(Number(lastEventId) || 0, Number(after) || 0);
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();
    this.streams.add(response);
    const send = (event: ConversationStreamEvent) => {
      if (event.type === 'message') {
        if (event.message.sequence <= cursor) return;
        cursor = event.message.sequence;
        response.write(`id: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`);
      } else {
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    };
    const unsubscribe = this.messages.subscribe((conversationId, event) => { if (conversationId === id) send(event); });
    for (const message of this.messages.messages(id, cursor)) send({ type: 'message', message });
    const busy = this.group.busyAgents(id);
    for (const agent of Object.keys(GROUP_AGENTS) as GroupAgentId[]) send({ type: 'busy', agent, busy: busy.includes(agent) });
    send(this.messages.queue(id));
    const heartbeat = setInterval(() => response.write(': keep-alive\n\n'), 15_000);
    response.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      this.streams.delete(response);
    });
  }

  private summary(conversation: Conversation): ConversationSummary {
    return {
      id: conversation.id, channel: conversation.channel, title: conversation.title, busyAgents: this.group.busyAgents(conversation.id),
      lastMessage: previewOf(this.messages.latestMessage(conversation.id)),
      createdAt: conversation.createdAt.toISOString(), updatedAt: conversation.updatedAt.toISOString(),
    };
  }
}

const PREVIEW_LENGTH = 80;

function previewOf(message: ConversationMessage | undefined): ConversationSummary['lastMessage'] {
  if (!message) return null;
  const text = message.kind === 'handoff' ? `@${GROUP_AGENTS[message.payload.target]} ${message.payload.text}`
    : message.kind === 'artifact' ? message.payload.description || basename(message.payload.path)
    : message.payload.text;
  return { author: message.author, text: text.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_LENGTH), createdAt: message.createdAt };
}

function requireChannel(value: string): ConversationChannel {
  if (!CHANNELS.includes(value as ConversationChannel)) throw new BadRequestException(`未知渠道 ${value}。`);
  return value as ConversationChannel;
}

function requireAgent(value: unknown): GroupAgentId {
  if (typeof value !== 'string' || !Object.hasOwn(GROUP_AGENTS, value)) throw new BadRequestException('agent 须为群成员 ID。');
  return value as GroupAgentId;
}
