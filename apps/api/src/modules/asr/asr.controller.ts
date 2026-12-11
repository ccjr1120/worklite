import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpException,
  PayloadTooLargeException,
  Post,
  ServiceUnavailableException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileInterceptor } from '@nestjs/platform-express';

const maxAudioBytes = 25 * 1024 * 1024;

@Controller('asr')
export class AsrController {
  constructor(private readonly config: ConfigService) {}

  @Post('transcribe')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('audio', {
    limits: { fileSize: maxAudioBytes + 1, files: 1, fields: 0 },
  }))
  async transcribe(@UploadedFile() audio?: { buffer: Buffer; size: number }) {
    if (!audio?.size) throw new BadRequestException('录音为空。');
    if (audio.size > maxAudioBytes) throw new PayloadTooLargeException('录音超过 25 MiB。');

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
    if (response.ok && typeof body?.text === 'string') return { text: body.text };
    if ([400, 413, 422, 503].includes(response.status) && typeof body?.detail === 'string') {
      throw new HttpException(body.detail, response.status);
    }
    throw new ServiceUnavailableException('本地语音服务转写失败，请稍后重试。');
  }
}
