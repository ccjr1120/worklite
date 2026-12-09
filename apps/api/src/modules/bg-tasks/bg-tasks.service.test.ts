/* @vitest-environment node */

import { bgTasks, createDb, initializeDatabase } from '@worklite/db';
import { expect, it } from 'vitest';
import { ConversationsService } from '../chat/conversations.service';
import { CoderService } from '../coder/coder.service';
import { BgTasksService } from './bg-tasks.service';

it('searches recent tasks by project directory, time and agent across conversations', async () => {
  const db = createDb(':memory:');
  try {
    await initializeDatabase(db);
    const conversations = new ConversationsService(db);
    const web = conversations.create('web');
    const cli = conversations.create('wechat');
    const base = { agent: 'coder' as const, requirement: '任务要求', directory: '/tasks' };
    db.insert(bgTasks).values([
      { ...base, id: 'a', conversationId: web.id, title: '任务 A', workingDirectory: '/project/one', status: 'completed', createdAt: new Date('2025-01-01T00:00:00Z'), updatedAt: new Date('2025-01-02T00:00:00Z') },
      { ...base, id: 'b', conversationId: web.id, title: '任务 B', workingDirectory: '/project/two', status: 'running', createdAt: new Date('2025-02-01T00:00:00Z'), updatedAt: new Date('2025-02-01T00:00:00Z') },
      { ...base, id: 'c', conversationId: web.id, title: '任务 C', workingDirectory: '/project/one', status: 'failed', createdAt: new Date('2025-03-01T00:00:00Z'), updatedAt: new Date('2025-03-01T00:00:00Z') },
      { ...base, id: 'd', conversationId: cli.id, title: '任务 D', workingDirectory: '/project/one', status: 'completed', createdAt: new Date('2025-04-01T00:00:00Z'), updatedAt: new Date('2025-04-01T00:00:00Z') },
    ]).run();
    const tasks = new BgTasksService(db, {} as CoderService);

    const view = (taskId: string, conversationId: string, title: string, status: string, dir: string, created: string, updated = created) =>
      ({ taskId, conversationId, title, status, agent: 'coder', workingDirectory: dir, createdAt: created, updatedAt: updated });

    expect(tasks.search()).toEqual([
      view('d', cli.id, '任务 D', 'completed', '/project/one', '2025-04-01T00:00:00.000Z'),
      view('c', web.id, '任务 C', 'failed', '/project/one', '2025-03-01T00:00:00.000Z'),
      view('b', web.id, '任务 B', 'running', '/project/two', '2025-02-01T00:00:00.000Z'),
      view('a', web.id, '任务 A', 'completed', '/project/one', '2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z'),
    ]);
    expect(tasks.search({ workingDirectory: '/project/one' }).map(({ taskId }) => taskId)).toEqual(['d', 'c', 'a']);
    expect(tasks.search({ since: '2025-02-15T00:00:00Z' }).map(({ taskId }) => taskId)).toEqual(['d', 'c']);
    expect(tasks.search({ limit: 1 }).map(({ taskId }) => taskId)).toEqual(['d']);
    expect(tasks.search({ agent: 'coder' })).toHaveLength(4);
    expect(tasks.search({ agent: 'miniprogram' })).toEqual([]);
    expect(tasks.search({ workingDirectory: '/project/absent' })).toEqual([]);
    expect(() => tasks.search({ since: 'not-a-time' })).toThrow('ISO 8601');
    expect(tasks.list(web.id)).toHaveLength(3);
  } finally {
    db.$client.close();
  }
});
