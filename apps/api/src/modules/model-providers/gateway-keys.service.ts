import { BadRequestException, Injectable } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GatewayApiKey, GeneratedGatewayApiKey } from '@worklite/contracts';

type StoredKey = GatewayApiKey & { digest: string };

/** Generates, lists and revokes Gateway API keys. Only a SHA-256 digest of each key is stored. */
@Injectable()
export class GatewayKeysService {
  private readonly path = join(homedir(), '.worklite', 'remote-gateway-keys.json');
  private writes: Promise<unknown> = Promise.resolve();

  async list(): Promise<GatewayApiKey[]> {
    return (await this.read()).map(({ id, name }) => ({ id, name }));
  }

  generate(rawName: unknown): Promise<GeneratedGatewayApiKey> {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name || name.length > 64) throw new BadRequestException('API Key 名称须为 1–64 个字符。');
    return this.update((entries) => {
      const key = 'wlg_' + randomBytes(32).toString('hex');
      const id = randomUUID();
      return { entries: [...entries, { id, name, digest: createHash('sha256').update(key).digest('hex') }], value: { id, name, key } };
    });
  }

  revoke(id: string): Promise<void> {
    return this.update((entries) => ({ entries: entries.filter((entry) => entry.id !== id), value: undefined }));
  }

  private update<T>(change: (entries: StoredKey[]) => { entries: StoredKey[]; value: T }): Promise<T> {
    const next = this.writes.then(async () => {
      const { entries, value } = change(await this.read());
      await this.write(entries);
      return value;
    });
    this.writes = next.catch(() => undefined);
    return next;
  }

  private async read(): Promise<StoredKey[]> {
    let file;
    try {
      file = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o077)) {
        throw new Error(`WorkLite credentials require a private regular file: ${this.path}`);
      }
      const entries: unknown = JSON.parse(await file.readFile('utf8'));
      if (!Array.isArray(entries)) throw new Error('Invalid WorkLite Gateway key store.');
      return entries as StoredKey[];
    } finally {
      await file.close();
    }
  }

  private async write(entries: StoredKey[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(entries), { flag: 'wx', mode: 0o600, flush: true });
      await rename(temporary, this.path);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
