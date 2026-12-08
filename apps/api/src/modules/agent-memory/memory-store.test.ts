/* @vitest-environment node */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { forgetMemory, memoryFile, readMemory, renderMemory, saveMemory } from './memory-store';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'worklite-memory-'));
  vi.stubEnv('WORKLITE_AGENTS_DIR', directory);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

it('keeps the three Agents in separate memory files', async () => {
  await saveMemory('chat', { key: 'preferred-language', value: '中文' });
  await saveMemory('coder', { key: 'project:/repo', value: '工作项目' });
  await saveMemory('miniprogram', { key: 'minis', value: '小程序 A' });

  expect(memoryFile('chat')).toBe(join(directory, 'chat-agent', 'memory', 'memory.json'));
  expect(memoryFile('coder')).toBe(join(directory, '代码助手', 'memory', 'memory.json'));
  expect(memoryFile('miniprogram')).toBe(join(directory, '小程序助手', 'memory', 'memory.json'));
  expect((await readMemory('chat')).map(({ key }) => key)).toEqual(['preferred-language']);
  expect((await readMemory('coder')).map(({ key }) => key)).toEqual(['project:/repo']);
  expect((await readMemory('miniprogram')).map(({ key }) => key)).toEqual(['minis']);
});

it('updates an existing key instead of adding a duplicate', async () => {
  const first = await saveMemory('chat', { key: 'preferred-language', value: '中文' });
  const second = await saveMemory('chat', { key: 'PREFERRED-LANGUAGE', value: '英文' });

  expect(first.added).toBe(true);
  expect(second.added).toBe(false);
  const entries = await readMemory('chat');
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ key: 'preferred-language', value: '英文', confidence: 'confirmed' });
  expect(entries[0].createdAt).toBe(first.entry.createdAt);
});

it('forgets by case-insensitive key and reports misses', async () => {
  await saveMemory('chat', { key: 'preferred-language', value: '中文' });

  await expect(forgetMemory('chat', 'PREFERRED-LANGUAGE')).resolves.toBe(true);
  await expect(forgetMemory('chat', 'preferred-language')).resolves.toBe(false);
  expect(await readMemory('chat')).toEqual([]);
});

it('evicts tentative entries first when over capacity', async () => {
  for (let index = 0; index < 100; index++) {
    await saveMemory('chat', { key: `confirmed-${index}`, value: `value-${index}` });
  }
  const over = await saveMemory('chat', { key: 'tentative-note', value: '待核实', confidence: 'tentative' });

  expect(over.evicted).toEqual(['tentative-note']);
  expect(await readMemory('chat')).toHaveLength(100);

  for (let index = 0; index < 101; index++) {
    await saveMemory('coder', { key: `key-${index}`, value: `value-${index}` });
  }
  const entries = await readMemory('coder');
  expect(entries).toHaveLength(100);
  expect(entries.map(({ key }) => key)).not.toContain('key-0');
});

it('renders grouped memory and marks stale cache entries', () => {
  const now = new Date('2026-01-02T00:00:00Z');
  const rendered = renderMemory([
    { key: 'lang', value: '中文', confidence: 'confirmed', createdAt: '2025-12-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    { key: 'editor', value: 'vim', confidence: 'tentative', createdAt: '2025-12-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    {
      key: 'minis', value: '小程序 A', confidence: 'confirmed', source: '小程序平台', staleAfterHours: 24,
      createdAt: '2025-12-01T00:00:00Z', updatedAt: '2025-12-30T00:00:00Z',
    },
  ], now);

  expect(rendered).toContain('## 长期记忆');
  expect(rendered).toContain('### 已确认');
  expect(rendered).toContain('- [lang] 中文（更新：2026-01-01T00:00:00Z）');
  expect(rendered).toContain('### 待确认');
  expect(rendered).toContain('- [editor] vim');
  expect(rendered).toContain('### 缓存/有时效');
  expect(rendered).toContain('- [minis] 小程序 A（来源：小程序平台；更新：2025-12-30T00:00:00Z；已过期，需要时可刷新）');
  expect(renderMemory([], now)).toBe('');
});

it('treats malformed files as empty instead of throwing', async () => {
  await mkdir(join(directory, 'chat-agent', 'memory'), { recursive: true });
  await writeFile(memoryFile('chat'), 'not json');
  await expect(readMemory('chat')).resolves.toEqual([]);

  await writeFile(memoryFile('chat'), JSON.stringify({ version: 2, entries: [] }));
  await expect(readMemory('chat')).resolves.toEqual([]);
});
