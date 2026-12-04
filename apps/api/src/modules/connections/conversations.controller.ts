import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Header, Headers, HttpCode, NotFoundException, Param, Post, Query, Res, type OnModuleDestroy } from '@nestjs/common';
import { isAbsolute, extname, basename } from 'node:path';
import { stat } from 'node:fs/promises';
import type { Response } from 'express';
import type {
  AnswerConversationQuestionRequest, ConversationChannel, ConversationDetail, ConversationStreamEvent, ConversationSummary, QueuedConversationMessage, SendConversationMessageRequest,
} from '@worklite/contracts';
import { BgTasksService } from '../bg-tasks/bg-tasks.service';
import { ChatService } from '../chat/chat.service';
import { ConversationsService, type Conversation } from '../chat/conversations.service';
import { MessageChannelsService } from './message-channels.service';

const CHANNELS: ConversationChannel[] = ['web', 'cli', 'wechat'];

@Controller('conversations')
export class ConversationsController implements OnModuleDestroy {
  private readonly streams = new Set<Response>();

  onModuleDestroy(): void {
    for (const response of this.streams) response.end();
  }

  constructor(
    private readonly conversations: ConversationsService,
    private readonly chat: ChatService,
    private readonly tasks: BgTasksService,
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
      queuedMessages: this.chat.queuedMessages(id), openQuestions: this.messages.questions(id).openQuestions,
    };
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id') id: string): void {
    const conversation = this.conversations.get(id);
    if (conversation.channel === 'wechat' || this.chat.isBusy(id) || this.tasks.hasActive(id)) {
      throw new ConflictException('只能删除空闲的 Web 或终端会话。');
    }
    this.conversations.remove(id);
  }

  @Post(':id/messages')
  @HttpCode(202)
  send(@Param('id') id: string, @Body() body: SendConversationMessageRequest): void {
    if (typeof body?.text !== 'string') throw new BadRequestException('text 须为字符串。');
    this.chat.send(id, body.text);
  }

  @Post(':id/answers')
  @HttpCode(202)
  answer(@Param('id') id: string, @Body() body: AnswerConversationQuestionRequest): void {
    if (typeof body?.questionId !== 'string' || typeof body.text !== 'string' || !body.text.trim()) throw new BadRequestException('需要 questionId 与回答内容。');
    this.chat.answer(id, body.questionId, body.text);
  }

  @Post(':id/interrupt')
  @HttpCode(200)
  interrupt(@Param('id') id: string, @Body() body?: { queuedMessageId?: string }): { withdrawn?: QueuedConversationMessage } {
    if (body?.queuedMessageId !== undefined && typeof body.queuedMessageId !== 'string') throw new BadRequestException('queuedMessageId 须为字符串。');
    return { withdrawn: this.chat.interrupt(id, body?.queuedMessageId) };
  }

  @Post(':id/cancel')
  @HttpCode(202)
  cancel(@Param('id') id: string, @Body() body?: { clearQueue?: boolean }): void {
    this.chat.cancel(id, body?.clearQueue === true);
  }

  @Post(':id/tasks/:taskId/cancel')
  @HttpCode(202)
  cancelTask(@Param('id') id: string, @Param('taskId') taskId: string): void {
    this.tasks.cancel(id, taskId);
  }

  @Get(':id/messages/:messageId/files/:index')
  async file(@Param('id') id: string, @Param('messageId') messageId: string, @Param('index') index: string, @Res() response: Response): Promise<void> {
    const message = this.messages.message(id, messageId);
    const paths = message.kind === 'artifact' ? [message.payload.path] : message.kind === 'result' ? message.payload.attachments : [];
    const path = /^\d+$/.test(index) ? paths[Number(index)] : undefined;
    if (!path || !isAbsolute(path) || !(await stat(path).catch(() => undefined))?.isFile()) {
      throw new NotFoundException('附件不存在。');
    }
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'private, no-store');
    const image = /^(?:\.png|\.jpe?g|\.gif|\.webp|\.avif|\.bmp)$/i.test(extname(path));
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => error ? reject(error) : resolve();
      if (image) response.sendFile(path, done);
      else response.download(path, basename(path), done);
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
    send({ type: 'busy', busy: this.chat.isBusy(id) });
    send({ type: 'queue', queuedMessages: this.chat.queuedMessages(id) });
    const call = this.chat.activeTool(id);
    if (call) send({ type: 'tool', call });
    send(this.messages.questions(id));
    const heartbeat = setInterval(() => response.write(': keep-alive\n\n'), 15_000);
    response.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      this.streams.delete(response);
    });
  }

  private summary(conversation: Conversation): ConversationSummary {
    return {
      id: conversation.id, channel: conversation.channel, title: conversation.title, busy: this.chat.isBusy(conversation.id),
      createdAt: conversation.createdAt.toISOString(), updatedAt: conversation.updatedAt.toISOString(),
    };
  }
}

function requireChannel(value: string): ConversationChannel {
  if (!CHANNELS.includes(value as ConversationChannel)) throw new BadRequestException(`未知渠道 ${value}。`);
  return value as ConversationChannel;
}
