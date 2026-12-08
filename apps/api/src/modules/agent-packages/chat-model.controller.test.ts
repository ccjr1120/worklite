/* @vitest-environment node */

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConflictException, InternalServerErrorException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayService } from '../model-providers/gateway.service';
import { ChatModelController } from './chat-model.controller';

let directory: string;
const gateway = { agentModelIds: vi.fn(async () => ['p/m1', 'p/m2']) };
const controller = () => new ChatModelController(gateway as unknown as GatewayService);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'worklite-chat-model-'));
  vi.stubEnv('WORKLITE_AGENTS_DIR', join(directory, 'agents'));
  await mkdir(join(directory, 'agents', 'chat-agent'), { recursive: true });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe('ChatModelController', () => {
  it('lists available and current models, empty when unconfigured', async () => {
    expect(await controller().get()).toEqual({ current: [], available: ['p/m1', 'p/m2'] });
    await writeFile(join(directory, 'agents', 'chat-agent', 'model.json'), '{"model":["p/m2","p/m1"]}');
    expect((await controller().get()).current).toEqual(['p/m2', 'p/m1']);
  });

  it('writes a valid model with backup and diff, readable on the next turn', async () => {
    const file = join(directory, 'agents', 'chat-agent', 'model.json');
    await writeFile(file, '{"model":"p/m1"}');
    const result = await controller().set({ model: 'p/m2' });
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ model: 'p/m2' });
    expect(result.current).toEqual(['p/m2']);
    expect(result.backupPath).toMatch(/model\.json\.bak\./);
    expect(result.diff).toContain('+  "model": "p/m2"');
  });

  it('rejects unavailable or malformed ids without touching the file', async () => {
    const file = join(directory, 'agents', 'chat-agent', 'model.json');
    await writeFile(file, '{"model":"p/m1"}');
    await expect(controller().set({ model: 'p/nope' })).rejects.toThrow('不可用');
    await expect(controller().set({ model: 3 })).rejects.toThrow('provider');
    await expect(controller().set(undefined)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('{"model":"p/m1"}');
    expect(await readdir(join(directory, 'agents', 'chat-agent'))).toEqual(['model.json']);
  });

  it('reports an unreadable model.json as a readable 500 on GET', async () => {
    await writeFile(join(directory, 'agents', 'chat-agent', 'model.json'), '{broken');
    const error = await controller().get().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).message).toContain('读取 Chat 模型配置失败');
    expect((error as InternalServerErrorException).getStatus()).toBe(500);
  });

  it('maps write failures on PUT to readable errors', async () => {
    const file = join(directory, 'agents', 'chat-agent', 'model.json');
    await mkdir(file); // a directory in place of the file makes the write fail with an IO error
    const io = await controller().set({ model: 'p/m1' }).catch((caught: unknown) => caught);
    expect(io).toBeInstanceOf(InternalServerErrorException);
    expect((io as Error).message).toContain('写入 Chat 模型配置失败');

    await rm(file, { recursive: true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    gateway.agentModelIds.mockImplementationOnce(async () => ['p/m1']).mockImplementationOnce(async () => { await gate; return ['p/m1']; });
    const first = controller().set({ model: 'p/m1' });
    const second = controller().set({ model: 'p/m1' });
    release();
    const results = await Promise.allSettled([first, second]);
    const conflicts = results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException);
    expect(conflicts).toHaveLength(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});
