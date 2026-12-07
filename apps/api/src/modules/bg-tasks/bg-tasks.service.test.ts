/* @vitest-environment node */

import { bgTasks, createDb, initializeDatabase } from '@worklite/db';
import { expect, it } from 'vitest';
import { ConversationsService } from '../chat/conversations.service';
import { CoderService } from '../coder/coder.service';
import { BgTasksService } from './bg-tasks.service';

it('searches recent tasks by project directory, time and agent within one conversation', async () => {
  const db = createDb(':memory:');
  try {
    await initializeDatabase(db);
    const conversations = new ConversationsService(db);
    const web = conversations.create('web');
    const cli = conversations.create('cli');
    const base = { agent: 'coder' as const, requirement: '任务要求', directory: '/tasks' };
    db.insert(bgTasks).values([
      { ...base, id: 'a', conversationId: web.id, title: '任务 A', workingDirectory: '/project/one', status: 'completed', createdAt: new Date('2025-01-01T00:00:00Z'), updatedAt: new Date('2025-01-02T00:00:00Z') },
      { ...base, id: 'b', conversationId: web.id, title: '任务 B', workingDirectory: '/project/two', status: 'running', createdAt: new Date('2025-02-01T00:00:00Z'), updatedAt: new Date('2025-02-01T00:00:00Z') },
      { ...base, id: 'c', conversationId: web.id, title: '任务 C', workingDirectory: '/project/one', status: 'failed', createdAt: new Date('2025-03-01T00:00:00Z'), updatedAt: new Date('2025-03-01T00:00:00Z') },
      { ...base, id: 'd', conversationId: cli.id, title: '任务 D', workingDirectory: '/project/one', status: 'completed', createdAt: new Date('2025-04-01T00:00:00Z'), updatedAt: new Date('2025-04-01T00:00:00Z') },
    ]).run();
    const tasks = new BgTasksService(db, {} as CoderService);

    expect(tasks.search(web.id)).toEqual([
      { taskId: 'c', title: '任务 C', status: 'failed', agent: 'coder', workingDirectory: '/project/one', createdAt: '2025-03-01T00:00:00.000Z', updatedAt: '2025-03-01T00:00:00.000Z' },
      { taskId: 'b', title: '任务 B', status: 'running', agent: 'coder', workingDirectory: '/project/two', createdAt: '2025-02-01T00:00:00.000Z', updatedAt: '2025-02-01T00:00:00.000Z' },
      { taskId: 'a', title: '任务 A', status: 'completed', agent: 'coder', workingDirectory: '/project/one', createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-02T00:00:00.000Z' },
    ]);
    expect(tasks.search(web.id, { workingDirectory: '/project/one' }).map(({ taskId }) => taskId)).toEqual(['c', 'a']);
    expect(tasks.search(web.id, { since: '2025-02-15T00:00:00Z' }).map(({ taskId }) => taskId)).toEqual(['c']);
    expect(tasks.search(web.id, { limit: 1 }).map(({ taskId }) => taskId)).toEqual(['c']);
    expect(tasks.search(web.id, { agent: 'coder' })).toHaveLength(3);
    expect(tasks.search(web.id, { workingDirectory: '/project/absent' })).toEqual([]);
    expect(() => tasks.search(web.id, { since: 'not-a-time' })).toThrow('ISO 8601');
    expect(tasks.list(web.id)).toHaveLength(3);
  } finally {
    db.$client.close();
  }
});
