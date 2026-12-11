import { BadRequestException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export function databasePath(config: ConfigService) {
  return config.get<string>('SQLITE_PATH') ?? '../../.data/deployment/worklite.db';
}

export function isMessageUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

const formats = { webm: 'audio/webm', mp4: 'audio/mp4', m4a: 'audio/x-m4a', ogg: 'audio/ogg', wav: 'audio/wav' };

export function recordingExtension(mime: string) {
  const type = mime.split(';')[0]?.trim().toLowerCase();
  if (type === 'audio/m4a') return 'm4a';
  if (type === 'audio/x-wav' || type === 'audio/wave') return 'wav';
  const ext = Object.entries(formats).find(([, value]) => type === value)?.[0];
  if (!ext) throw new UnprocessableEntityException('不支持的录音格式。');
  return ext;
}

@Injectable()
export class VoiceStorage {
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = join(dirname(resolve(databasePath(config))), 'voice');
  }

  private directory(conversationId: string) {
    if (typeof conversationId !== 'string' || !/^conv_[0-9a-f]{20}$/.test(conversationId)) throw new BadRequestException('无效的会话标识。');
    return join(this.root, conversationId);
  }

  private prefix(conversationId: string, audioId: string) {
    if (!isMessageUuid(audioId)) throw new BadRequestException('无效的录音标识。');
    return join(this.directory(conversationId), audioId);
  }

  find(conversationId: string, audioId: string) {
    const prefix = this.prefix(conversationId, audioId);
    for (const [ext, type] of Object.entries(formats)) {
      const path = `${prefix}.${ext}`;
      if (existsSync(path)) return { path, type };
    }
  }

  async save(conversationId: string, audioId: string, mime: string, bytes: Buffer, beforePublish: () => void) {
    const prefix = this.prefix(conversationId, audioId);
    const ext = recordingExtension(mime);
    beforePublish();
    mkdirSync(dirname(prefix), { recursive: true });
    const temp = `${prefix}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, bytes, { flag: 'wx' });
      beforePublish();
      renameSync(temp, `${prefix}.${ext}`);
      for (const other of Object.keys(formats)) {
        if (other !== ext) rmSync(`${prefix}.${other}`, { force: true });
      }
    } finally {
      rmSync(temp, { force: true });
    }
  }

  remove(conversationId: string) {
    rmSync(this.directory(conversationId), { recursive: true, force: true });
  }
}
