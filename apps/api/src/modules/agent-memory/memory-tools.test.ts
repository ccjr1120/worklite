/* @vitest-environment node */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readMemory } from './memory-store';
import { runForgetMemory, runRememberMemory } from './memory-tools';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'worklite-memory-tools-'));
  vi.stubEnv('WORKLITE_AGENTS_DIR', directory);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

it('writes and forgets memory through tool text', async () => {
  await expect(runRememberMemory('chat', { key: 'preferred-language', value: '用户偏好中文' }))
    .resolves.toBe('已记住 [preferred-language]（新增）。');
  expect(await readMemory('chat')).toMatchObject([
    { key: 'preferred-language', value: '用户偏好中文', confidence: 'confirmed' },
  ]);

  await expect(runRememberMemory('chat', { key: 'preferred-language', value: '用户偏好英文' }))
    .resolves.toBe('已记住 [preferred-language]（已更新）。');
  await expect(runForgetMemory('chat', { key: 'preferred-language' }))
    .resolves.toBe('已忘记 [preferred-language]。');
  await expect(runForgetMemory('chat', { key: 'preferred-language' }))
    .resolves.toBe('未找到记忆 [preferred-language]。');
});

it('returns failure text instead of throwing for invalid input', async () => {
  await expect(runRememberMemory('chat', { key: '   ', value: 'x' }))
    .resolves.toBe('记忆写入失败，已跳过：key 不能为空。');
  await expect(runRememberMemory('chat', { key: 'key' }))
    .resolves.toBe('记忆写入失败，已跳过：value 须为字符串。');
  await expect(runForgetMemory('chat', { key: '' }))
    .resolves.toBe('记忆删除失败，已跳过：key 不能为空。');
});
