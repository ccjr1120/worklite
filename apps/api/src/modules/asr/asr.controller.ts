import {
  BadRequestException,
  ConflictException,
  Controller,
  HttpCode,
  HttpException,
  PayloadTooLargeException,
  Post,
  Query,
  ServiceUnavailableException,
  UnprocessableEntityException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileInterceptor } from '@nestjs/platform-express';

import { VoiceStorage, isMessageUuid, recordingExtension } from '../../infrastructure/voice-storage';
import { ConversationsService } from '../chat/conversations.service';

const maxAudioBytes = 25 * 1024 * 1024;

@Controller('asr')
export class AsrController {
  constructor(private readonly config: ConfigService, private readonly storage: VoiceStorage, private readonly conversations: ConversationsService) {}

  @Post('transcribe')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('audio', {
    limits: { fileSize: maxAudioBytes + 1, files: 1, fields: 0 },
  }))
  async transcribe(@UploadedFile() audio: { buffer: Buffer; size: number; mimetype: string } | undefined,
    @Query('conversationId') conversationId?: string, @Query('clientMessageId') clientMessageId?: string) {
    if (!audio?.size) throw new BadRequestException('录音为空。');
    if (audio.size > maxAudioBytes) throw new PayloadTooLargeException('录音超过 25 MiB。');

    const checkTarget = () => {
      if (typeof conversationId !== 'string' || !isMessageUuid(clientMessageId) || this.conversations.get(conversationId).channel !== 'web') {
        throw new BadRequestException('保存录音需要 Web 会话和有效的消息标识。');
      }
      if (this.conversations.findMessage(conversationId, `msg_${clientMessageId}`)) throw new ConflictException('消息已发送。');
    };
    if (conversationId !== undefined || clientMessageId !== undefined) {
      checkTarget();
      recordingExtension(audio.mimetype);
    }

    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array(audio.buffer)]), 'recording');
    const base = this.config.get<string>('WORKLITE_ASR_URL')?.trim() || 'http://127.0.0.1:8788';
    let response: Response;
    let body: { text?: unknown; detail?: unknown } | null;
    try {
      response = await fetch(new URL('/transcribe', base), {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(120_000),
        redirect: 'error',
      });
      body = await response.json() as typeof body;
    } catch (cause) {
      if (cause instanceof Error && cause.name === 'TimeoutError') {
        throw new ServiceUnavailableException('语音转写超时，请缩短录音后重试。');
      }
      throw new ServiceUnavailableException('本地语音服务不可用，请确认 ASR 服务已启动。');
    }
    if (response.ok && typeof body?.text === 'string') {
      if (conversationId && clientMessageId) {
        if (!body.text.trim()) throw new UnprocessableEntityException('未识别到语音，请重新录制。');
        await this.storage.save(conversationId, clientMessageId, audio.mimetype, audio.buffer, checkTarget);
        return { text: body.text, audioId: clientMessageId };
      }
      return { text: body.text };
    }
    if ([400, 413, 422, 503].includes(response.status) && typeof body?.detail === 'string') {
      throw new HttpException(body.detail, response.status);
    }
    throw new ServiceUnavailableException('本地语音服务转写失败，请稍后重试。');
  }
}
