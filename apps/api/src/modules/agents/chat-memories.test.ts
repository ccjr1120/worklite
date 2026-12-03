import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { createDb, initializeDatabase, type Database } from '@worklite/db';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatMemories } from '@worklite/db';
import { CHAT_MEMORY_CONTENT_MAX_CHARS, CHAT_MEMORY_MAX_COUNT, CHAT_MEMORY_PROMPT_MAX_CHARS, ChatMemoriesService, chatMemoryPrompt } from './chat-memories.service';

const AGENT_MECHANISM_MEMORY = 'Agent 机制：Agent 是完备的能力集合体。如果让某个 Agent 做某件事它做不到，应当给用户提供“需要给该 Agent 添加什么能力”的方案（缺什么工具、MCP、Skill、权限或配置，给哪个 Agent 加、怎么加），而不是告诉用户做不到，或让用户去弄别的条件。只有扩展确实失败或需要用户提供信息/授权时，才向用户说明具体原因。';

let db: Database | undefined;

afterEach(() => {
  db?.$client.close();
  db = undefined;
});

async function service() {
  db = createDb(':memory:');
  await initializeDatabase(db);
  return new ChatMemoriesService(db);
}

describe('ChatMemoriesService', () => {
  it('saves, lists, updates and deletes memories scoped to the workspace', async () => {
    const memories = await service();
    const saved = await memories.save('workspace_personal', { content: 'prefers concise answers', sourceConversationId: 'aex_source' });
    expect(saved.id).toMatch(/^mem_/);
    expect(saved.sourceConversationId).toBe('aex_source');

    const listed = await memories.list('workspace_personal');
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0].content).toBe('prefers concise answers');

    const updated = await memories.update('workspace_personal', saved.id, { content: 'prefers detailed answers' });
    expect(updated.content).toBe('prefers detailed answers');

    await memories.remove('workspace_personal', saved.id);
    expect((await memories.list('workspace_personal')).items).toHaveLength(0);
  });

  it('rejects empty and oversized content', async () => {
    const memories = await service();
    await expect(memories.save('workspace_personal', { content: '  ' })).rejects.toBeInstanceOf(ConflictException);
    await expect(memories.save('workspace_personal', { content: 'a'.repeat(CHAT_MEMORY_CONTENT_MAX_CHARS + 1) })).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects saving beyond the workspace memory limit', async () => {
    const memories = await service();
    for (let index = 0; index < CHAT_MEMORY_MAX_COUNT; index += 1) await memories.save('workspace_personal', { content: `memory ${index}` });
    await expect(memories.save('workspace_personal', { content: 'one too many' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('does not touch another workspace memory', async () => {
    const memories = await service();
    const saved = await memories.save('workspace_personal', { content: 'personal fact' });
    await expect(memories.update('workspace_other', saved.id, { content: 'hijack' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(memories.remove('workspace_other', saved.id)).rejects.toBeInstanceOf(NotFoundException);
    expect((await memories.list('workspace_personal')).items).toHaveLength(1);
  });

  it('defaults new memories to the preference category and lists them with it', async () => {
    const memories = await service();
    const saved = await memories.save('workspace_personal', { content: 'prefers zh-CN' });
    expect(saved.category).toBe('preference');
    expect((await memories.list('workspace_personal')).items[0].category).toBe('preference');
  });

  it('saves and updates the category, filters the list by it and reads one entry by id', async () => {
    const memories = await service();
    const rule = await memories.save('workspace_personal', { content: 'never scan company/*', category: 'rule' });
    const project = await memories.save('workspace_personal', { content: 'project index', category: 'project' });
    expect(rule.category).toBe('rule');

    const filtered = await memories.list('workspace_personal', { category: 'project' });
    expect(filtered.items.map((item) => item.id)).toEqual([project.id]);

    const fetched = await memories.get('workspace_personal', project.id);
    expect(fetched.content).toBe('project index');
    await expect(memories.get('workspace_other', project.id)).rejects.toBeInstanceOf(NotFoundException);

    const recategorized = await memories.update('workspace_personal', project.id, { category: 'project_state' });
    expect(recategorized.category).toBe('project_state');
    expect(recategorized.content).toBe('project index');
  });

  it('rejects an unknown category and an empty update', async () => {
    const memories = await service();
    const saved = await memories.save('workspace_personal', { content: 'fact' });
    await expect(memories.save('workspace_personal', { content: 'bad', category: 'unknown' as never })).rejects.toBeInstanceOf(ConflictException);
    await expect(memories.update('workspace_personal', saved.id, { category: 'unknown' as never })).rejects.toBeInstanceOf(ConflictException);
    await expect(memories.update('workspace_personal', saved.id, {})).rejects.toBeInstanceOf(ConflictException);
    await expect(memories.list('workspace_personal', { category: 'unknown' as never })).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('memory search', () => {
  it('searches all categories with literal, case-insensitive keywords and bounded results', async () => {
    const memories = await service();
    const found = await memories.save('workspace_personal', { content: 'WorkLite 使用 pnpm，不扫描 company/*', category: 'rule' });
    await memories.save('workspace_personal', { content: 'other project uses npm', category: 'project' });
    expect((await memories.list('workspace_personal', { query: 'worklite pnpm', limit: 1 })).items.map((m) => m.id)).toEqual([found.id]);
    expect((await memories.list('workspace_personal', { query: 'company/*' })).items).toHaveLength(1);
    expect((await memories.list('workspace_personal', { query: 'pnpm', category: 'project' })).items).toEqual([]);
    expect((await memories.list('workspace_other', { query: 'pnpm' })).items).toEqual([]);
    await expect(memories.list('workspace_personal', { query: ' ' })).rejects.toThrow('query');
    await expect(memories.list('workspace_personal', { limit: 0 })).rejects.toThrow('limit');
  });
});

describe('migration 0042_chat_memory_categories', () => {
  it('adds the category column with the other default and classifies the known memories by id prefix', () => {
    db = createDb(':memory:');
    // The pre-0042 table shape from 0033_chat_memories.sql.
    db.$client.exec(`CREATE TABLE chat_memories (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      content text NOT NULL,
      source_conversation_id text,
      created_at integer DEFAULT (unixepoch() * 1000) NOT NULL,
      updated_at integer DEFAULT (unixepoch() * 1000) NOT NULL
    )`);
    const insert = db.$client.prepare(`INSERT INTO chat_memories (id, workspace_id, content) VALUES (?, 'workspace_personal', ?)`);
    insert.run('mem_90e07fe0-de2b-429b-a6d3-f19f396c122f', 'branch rule');
    insert.run('mem_1f9756c6-199e-4914-b27b-f7d93dd0e77a', 'dispatch routing rule');
    insert.run('mem_00fe67ea-2510-4b69-8aa0-945b1ca43d20', 'scan exclusion rule');
    insert.run('mem_c83a161c-dac7-4571-9066-33319d3e82dc', 'project lookup flow rule');
    insert.run('mem_2f119b66-be33-4033-a660-d8683701ee8c', 'project index');
    insert.run('mem_ffffffff-0000-0000-0000-000000000000', 'unrelated legacy entry');

    const migrationPath = [resolve(process.cwd(), 'packages/db/drizzle/0042_chat_memory_categories.sql'), resolve(process.cwd(), '../../packages/db/drizzle/0042_chat_memory_categories.sql')].find((candidate) => existsSync(candidate));
    if (!migrationPath) throw new Error('Migration file could not be located.');
    for (const statement of readFileSync(migrationPath, 'utf8').split('--> statement-breakpoint')) {
      const sql = statement.trim();
      if (sql) db.$client.exec(sql);
    }

    const rows = db.$client.prepare(`SELECT id, category FROM chat_memories`).all() as Array<{ id: string; category: string }>;
    const byId = new Map(rows.map((row) => [row.id, row.category]));
    expect(byId.get('mem_90e07fe0-de2b-429b-a6d3-f19f396c122f')).toBe('rule');
    expect(byId.get('mem_1f9756c6-199e-4914-b27b-f7d93dd0e77a')).toBe('rule');
    expect(byId.get('mem_00fe67ea-2510-4b69-8aa0-945b1ca43d20')).toBe('rule');
    expect(byId.get('mem_c83a161c-dac7-4571-9066-33319d3e82dc')).toBe('rule');
    expect(byId.get('mem_2f119b66-be33-4033-a660-d8683701ee8c')).toBe('project');
    expect(byId.get('mem_ffffffff-0000-0000-0000-000000000000')).toBe('other');
  });

  it('migrates a fresh database through initializeDatabase with the category column', async () => {
    db = createDb(':memory:');
    await initializeDatabase(db);
    const columns = db.$client.prepare(`PRAGMA table_info(chat_memories)`).all() as Array<{ name: string; dflt_value: string }>;
    const category = columns.find((column) => column.name === 'category');
    expect(category).toBeDefined();
    expect(category?.dflt_value).toBe(`'other'`);
  });

  it('loads only always-injected memories into the prompt, within the size cap', async () => {
    const memories = await service();
    await memories.save('workspace_personal', { content: 'agent mechanism rule', category: 'rule' });
    await memories.save('workspace_personal', { content: 'on-demand preference', category: 'preference' });
    const prompt = chatMemoryPrompt(await db!.select().from(chatMemories));
    expect(prompt).toContain('- agent mechanism rule');
    expect(prompt).not.toContain('on-demand preference');
    expect(chatMemoryPrompt([])).toBe('');
    const many = Array.from({ length: 50 }, (_, index) => ({ content: 'x'.repeat(590) + index, category: 'rule' as const, updatedAt: new Date(index) }));
    expect(chatMemoryPrompt(many).length).toBeLessThan(CHAT_MEMORY_PROMPT_MAX_CHARS + 400);
  });

  it('persists memories across a new database connection (new session)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'chat-memory-'));
    const file = join(directory, 'worklite.db');
    try {
      const first = createDb(file);
      await initializeDatabase(first);
      await new ChatMemoriesService(first).save('workspace_personal', { content: AGENT_MECHANISM_MEMORY, category: 'rule' });
      first.$client.close();
      db = createDb(file);
      await initializeDatabase(db);
      expect(chatMemoryPrompt(await db.select().from(chatMemories))).toContain(AGENT_MECHANISM_MEMORY);
    } finally {
      db?.$client.close(); db = undefined;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
