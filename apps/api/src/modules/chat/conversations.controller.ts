import { BadRequestException, Body, Controller, Delete, Get, Header, Headers, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import type {
  AnswerConversationQuestionRequest, ConversationChannel, ConversationDetail, ConversationStreamEvent, ConversationSummary, SendConversationMessageRequest,
} from '@worklite/contracts';
import { BgTasksService } from '../bg-tasks/bg-tasks.service';
import { ChatService } from './chat.service';
import { ConversationsService, type Conversation } from './conversations.service';

const CHANNELS: ConversationChannel[] = ['web', 'cli', 'wechat'];

@Controller('conversations')
export class ConversationsController {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly chat: ChatService,
    private readonly tasks: BgTasksService,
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
    return { conversation: this.summary(this.conversations.get(id)), messages: this.conversations.messages(id), openQuestions: this.tasks.openQuestions(id) };
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id') id: string): void {
    this.chat.cancel(id);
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

  @Post(':id/cancel')
  @HttpCode(202)
  cancel(@Param('id') id: string): void {
    this.chat.cancel(id);
  }

  /** Server-sent events: missed messages after the cursor, then live messages, reply deltas and busy state. */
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
    const send = (event: ConversationStreamEvent) => {
      if (event.type === 'message') {
        if (event.message.sequence <= cursor) return;
        cursor = event.message.sequence;
        response.write(`id: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`);
      } else {
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    };
    const unsubscribe = this.conversations.subscribe((conversationId, event) => { if (conversationId === id) send(event); });
    for (const message of this.conversations.messages(id, cursor)) send({ type: 'message', message });
    send({ type: 'busy', busy: this.chat.isBusy(id) });
    const heartbeat = setInterval(() => response.write(': keep-alive\n\n'), 15_000);
    response.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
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
