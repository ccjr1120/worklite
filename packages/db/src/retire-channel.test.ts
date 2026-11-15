// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb, initializeDatabase, type Database } from './client';

let db: Database | undefined;
afterEach(() => db?.$client.close());
const migrationRoot = resolve(process.cwd(), 'packages/db/drizzle');

describe('retired external channel migration', () => {
  it('removes adapter data and credentials while preserving WeChat and conversation history', async () => {
    db = createDb(':memory:');
    const journal = JSON.parse(readFileSync(resolve(migrationRoot, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> };
    for (const { tag } of journal.entries) {
      if (tag === '0087_remove_retired_channel') break;
      db.$client.exec(readFileSync(resolve(migrationRoot, `${tag}.sql`), 'utf8'));
    }
    db.$client.exec(`
      INSERT INTO workspaces (id, slug, name) VALUES ('workspace_personal', 'personal', 'Personal');
      INSERT INTO agents (id, workspace_id, name, responsibility, system_prompt, model)
        VALUES ('agent', 'workspace_personal', 'Agent', '', '', '');
      INSERT INTO agent_executions (id, workspace_id, agent_id, display_messages)
        VALUES ('conversation', 'workspace_personal', 'agent', '[{"id":"message","role":"user","content":"Keep history"}]');
      INSERT INTO chat_channels (id, workspace_id, feishu_app_secret, wechat_bot_token, wechat_sync_buf)
        VALUES ('feishu', 'workspace_personal', 'retired-secret', NULL, ''),
          ('wechat', 'workspace_personal', NULL, 'encrypted-token', 'cursor');
      INSERT INTO external_chats (id, workspace_id, channel, external_id, user_id, execution_id)
        VALUES ('retired', 'workspace_personal', 'feishu', 'retired', 'user', 'conversation'),
          ('wx', 'workspace_personal', 'wechat', 'wx', 'user', 'conversation');
      INSERT INTO chat_submissions (id, workspace_id, chat_id, execution_id, message, target)
        VALUES ('old', 'workspace_personal', 'retired', 'conversation', 'old', '{"kind":"conversation"}'),
          ('kept', 'workspace_personal', 'wx', 'conversation', 'kept', '{"kind":"conversation"}');
      INSERT INTO wechat_events (id, chat_id, payload) VALUES ('event', 'wx', '{}');
      INSERT INTO feishu_events (id, chat_id, payload) VALUES ('event', 'retired', '{}');
    `);
    db.$client.exec(readFileSync(resolve(migrationRoot, '0087_remove_retired_channel.sql'), 'utf8'));
    expect(db.$client.prepare('SELECT id, wechat_bot_token, wechat_sync_buf FROM chat_channels').all()).toEqual([
      { id: 'wechat', wechat_bot_token: 'encrypted-token', wechat_sync_buf: 'cursor' },
    ]);
    expect(db.$client.prepare('SELECT id FROM external_chats').all()).toEqual([{ id: 'wx' }]);
    expect(db.$client.prepare('SELECT id FROM chat_submissions').all()).toEqual([{ id: 'kept' }]);
    expect(db.$client.prepare('SELECT id FROM wechat_events').all()).toEqual([{ id: 'event' }]);
    expect(db.$client.prepare('SELECT display_messages FROM agent_executions').get()).toEqual({ display_messages: '[{"id":"message","role":"user","content":"Keep history"}]' });
    expect(db.$client.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'feishu%'").all()).toEqual([]);
    expect(db.$client.pragma('foreign_key_check')).toEqual([]);
  });

  it('initializes repeatedly with only the supported external configuration', async () => {
    db = createDb(':memory:');
    await initializeDatabase(db);
    await initializeDatabase(db);
    expect(db.$client.prepare('SELECT id FROM chat_channels').all()).toEqual([{ id: 'wechat' }]);
    const columns = db.$client.pragma('table_info(chat_channels)') as Array<{ name: string }>;
    expect(columns.some(({ name }) => name.startsWith('feishu'))).toBe(false);
  });
});
