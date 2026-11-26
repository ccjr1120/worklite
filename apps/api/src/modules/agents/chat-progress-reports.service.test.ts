import { installStoredArrayStorage, createDb, type Database } from '@worklite/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';

import { activeWorkSignature, buildActiveWorkNote, ChatProgressReportsService, DEFAULT_PROGRESS_NOTE_INTERVAL_SECONDS, type ActiveWorkItem } from './chat-progress-reports.service';
import type { AgentExecutionsService } from './agent-executions.service';

const WORKSPACE_ID = 'workspace_personal';
const EXECUTION_ID = 'aex_progress_test';

// The progress reporter queries background Agent executions and their dispatch records directly;
// the execution state guard lives in the stubbed AgentExecutionsService.reportActiveWorkProgress.
const DDL = [
  'CREATE TABLE workspaces (id text PRIMARY KEY NOT NULL)',
  'CREATE TABLE agents (id text PRIMARY KEY NOT NULL)',
  `CREATE TABLE agent_executions (
      queued_messages text NOT NULL DEFAULT '[]',
    id text PRIMARY KEY NOT NULL, workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    agent_id text NOT NULL REFERENCES agents(id) ON DELETE CASCADE, status text NOT NULL DEFAULT 'completed', phase text NOT NULL DEFAULT 'model', display_messages text NOT NULL DEFAULT '[]', updated_at integer DEFAULT (unixepoch() * 1000) NOT NULL
  )`,
  'CREATE TABLE agent_tool_calls (id text PRIMARY KEY NOT NULL)',
  `CREATE TABLE audit_logs (id text PRIMARY KEY NOT NULL, workspace_id text NOT NULL, actor_id text, action text NOT NULL, resource text NOT NULL, metadata text NOT NULL DEFAULT '{}', created_at integer DEFAULT (unixepoch() * 1000) NOT NULL)`,
];

const dbs: Database[] = [];

function setup(options?: { report?: 'reported' | 'busy' | 'unavailable'; env?: Record<string, string> }) {
  const db = createDb(':memory:');
  dbs.push(db);
  for (const statement of DDL) db.$client.exec(statement);
  installStoredArrayStorage(db.$client);
  db.$client.prepare('INSERT INTO workspaces (id) VALUES (?)').run(WORKSPACE_ID);
  db.$client.prepare('INSERT INTO agents (id) VALUES (?)').run('agt_system_helper_chat');
  db.$client.prepare('INSERT INTO agent_executions (id, workspace_id, agent_id) VALUES (?, ?, ?)').run(EXECUTION_ID, WORKSPACE_ID, 'agt_system_helper_chat');
  const reportActiveWorkProgress = vi.fn(async (_workspaceId: string, _executionId: string, _note: string): Promise<'reported' | 'busy' | 'unavailable'> => options?.report ?? 'reported');
  const service = new ChatProgressReportsService(
    db,
    { reportActiveWorkProgress } as unknown as AgentExecutionsService,
    { get: (key: string) => options?.env?.[key] } as unknown as ConfigService,
  );
  const tick = () => (service as unknown as { tick(): Promise<void> }).tick();
  return { db, service, tick, reportActiveWorkProgress };
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.$client.close();
});

function insertAgent(db: Database, id: string, status: string, childStatus = 'running') {
  if (!db.$client.prepare('SELECT 1 FROM agents WHERE id = ?').get('article')) db.$client.prepare('INSERT INTO agents(id) VALUES (?)').run('article');
  db.$client.prepare('INSERT INTO agent_executions(id, workspace_id, agent_id, status) VALUES (?, ?, ?, ?)').run(id, WORKSPACE_ID, 'article', status);
  db.$client.prepare('INSERT INTO audit_logs(id, workspace_id, action, resource, metadata) VALUES (?, ?, ?, ?, ?)').run(`dispatch_${id}`, WORKSPACE_ID, 'chat_agent.dispatched', id, JSON.stringify({ conversationId: EXECUTION_ID, agentName: id, invocationId: `air_${id}` }));
  db.$client.prepare('INSERT INTO audit_logs(id, workspace_id, action, resource, metadata) VALUES (?, ?, ?, ?, ?)').run(`child_${id}`, WORKSPACE_ID, 'agent.invocation', id, JSON.stringify({ agentName: `${id}-child`, parentRunId: `air_${id}`, status: childStatus }));
}

function setChildStatus(db: Database, id: string, status: string) {
  db.$client.prepare('UPDATE audit_logs SET metadata = ? WHERE id = ?').run(JSON.stringify({ agentName: `${id}-child`, parentRunId: `air_${id}`, status }), `child_${id}`);
}

describe('ChatProgressReportsService', () => {
  it('reports background Agents in their originating Chat, deduplicates, and stops after completion', async () => {
    const { db, tick, reportActiveWorkProgress } = setup();
    db.$client.prepare('INSERT INTO agents(id) VALUES (?)').run('article');
    db.$client.prepare('INSERT INTO agent_executions(id, workspace_id, agent_id, status) VALUES (?, ?, ?, ?)').run('background', WORKSPACE_ID, 'article', 'running');
    db.$client.prepare('UPDATE agent_executions SET display_messages = ? WHERE id = ?').run(JSON.stringify([{ id: 'request', role: 'user', content: '撰写趋势文章', createdAt: new Date().toISOString() }]), 'background');
    db.$client.prepare('INSERT INTO audit_logs(id, workspace_id, action, resource, metadata) VALUES (?, ?, ?, ?, ?)').run('dispatch', WORKSPACE_ID, 'chat_agent.dispatched', 'background', JSON.stringify({ conversationId: EXECUTION_ID, agentName: 'wechat-article', invocationId: 'air_article' }));
    db.$client.prepare('INSERT INTO audit_logs(id, workspace_id, action, resource, metadata) VALUES (?, ?, ?, ?, ?)').run('child', WORKSPACE_ID, 'agent.invocation', 'background', JSON.stringify({ agentName: '调研', parentRunId: 'air_article', status: 'running' }));
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(1);
    expect(reportActiveWorkProgress.mock.calls[0]?.[1]).toBe(EXECUTION_ID);
    expect(reportActiveWorkProgress.mock.calls[0]?.[2]).toContain('调研：执行中');
    const report = (reportActiveWorkProgress.mock.calls[0] as unknown as unknown[])[3];
    expect(report).toMatchObject({ items: [{ kind: 'agent', id: 'background', title: 'wechat-article', agentId: 'article', runId: 'air_article', task: '撰写趋势文章' }] });
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(1);
    db.$client.prepare('UPDATE audit_logs SET metadata = ? WHERE id = ?').run(JSON.stringify({ agentName: '调研', parentRunId: 'air_article', status: 'completed' }), 'child');
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(2);
    expect(reportActiveWorkProgress.mock.calls[1]?.[2]).toContain('调研：已完成');
    db.$client.prepare('UPDATE agent_executions SET status = ? WHERE id = ?').run('completed', 'background');
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(2);
  });

  it('reports recovered research once and keeps concurrent work visible', async () => {
    const { db, tick, reportActiveWorkProgress } = setup();
    db.$client.prepare('INSERT INTO agents(id) VALUES (?)').run('article');
    db.$client.prepare('INSERT INTO agent_executions(id, workspace_id, agent_id, status) VALUES (?, ?, ?, ?)').run('background', WORKSPACE_ID, 'article', 'running');
    db.$client.prepare('INSERT INTO audit_logs(id, workspace_id, action, resource, metadata) VALUES (?, ?, ?, ?, ?)').run('dispatch', WORKSPACE_ID, 'chat_agent.dispatched', 'background', JSON.stringify({ conversationId: EXECUTION_ID, agentName: 'wechat-article', invocationId: 'air_article' }));
    const insert = (id: string, agentId: string, agentName: string, status: string, createdAt: string) => db.$client.prepare('INSERT INTO audit_logs(id, workspace_id, action, resource, metadata) VALUES (?, ?, ?, ?, ?)').run(id, WORKSPACE_ID, 'agent.invocation', 'background', JSON.stringify({ agentId, agentName, parentRunId: 'air_article', status, createdAt }));
    insert('research-failed', 'research', '调研', 'failed', '2026-11-04T07:45:00Z');
    insert('research-ok', 'research', '调研', 'completed', '2026-11-04T07:49:00Z');
    insert('drawing-running', 'drawing', '绘图', 'running', '2026-11-04T07:50:00Z');
    insert('drawing-done', 'drawing', '绘图', 'completed', '2026-11-04T07:51:00Z');
    await tick();
    const note = reportActiveWorkProgress.mock.calls[0]?.[2];
    expect(note).toContain('调研：已完成');
    expect(note).not.toContain('调研：失败');
    expect(note).toContain('绘图：执行中');
    expect(db.$client.prepare("SELECT COUNT(*) count FROM audit_logs WHERE action='agent.invocation'").get()).toMatchObject({ count: 4 });
  });

  it('does not include paused Agent questions or another workspace in an Agent progress card', async () => {
    const { db, tick, reportActiveWorkProgress } = setup();
    db.$client.prepare('INSERT INTO agents(id) VALUES (?)').run('article');
    db.$client.prepare('INSERT INTO agent_executions(id, workspace_id, agent_id, status) VALUES (?, ?, ?, ?)').run('background', WORKSPACE_ID, 'article', 'waiting_for_input');
    db.$client.prepare('INSERT INTO audit_logs(id, workspace_id, action, resource, metadata) VALUES (?, ?, ?, ?, ?)').run('dispatch', WORKSPACE_ID, 'chat_agent.dispatched', 'background', JSON.stringify({ conversationId: EXECUTION_ID, agentName: 'wechat-article' }));
    await tick();
    expect(reportActiveWorkProgress).not.toHaveBeenCalled();
    db.$client.prepare('UPDATE agent_executions SET status = ? WHERE id = ?').run('running', 'background');
    db.$client.prepare('UPDATE audit_logs SET workspace_id = ? WHERE id = ?').run('other', 'dispatch');
    await tick();
    expect(reportActiveWorkProgress).not.toHaveBeenCalled();
  });

  it('reports only the work item whose progress changed', async () => {
    const { db, tick, reportActiveWorkProgress } = setup();
    insertAgent(db, 'first', 'running');
    insertAgent(db, 'second', 'running');
    await tick();
    setChildStatus(db, 'first', 'completed');
    await tick();
    const note = reportActiveWorkProgress.mock.calls[1]![2] as string;
    expect(note).toContain('first-child：已完成');
    expect(note).not.toContain('second');
  });

  it('stays silent without active work', async () => {
    const { db, tick, reportActiveWorkProgress } = setup();
    insertAgent(db, 'done', 'completed');
    await tick();
    expect(reportActiveWorkProgress).not.toHaveBeenCalled();
  });

  it('does not treat waiting_for_input work as active progress', async () => {
    const { db, tick, reportActiveWorkProgress } = setup();
    insertAgent(db, 'waiting', 'waiting_for_input');
    await tick();
    expect(reportActiveWorkProgress).not.toHaveBeenCalled();
  });

  it('skips a tick whose visible progress is unchanged', async () => {
    const { db, tick, reportActiveWorkProgress } = setup();
    insertAgent(db, 'background', 'running');
    await tick();
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(1);
    setChildStatus(db, 'background', 'completed');
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(2);
  });

  it('retries a busy conversation on the next tick', async () => {
    const { db, tick, reportActiveWorkProgress } = setup({ report: 'busy' });
    insertAgent(db, 'background', 'running');
    await tick();
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(2);
  });

  it('stops reporting a cancelled conversation until its work changes', async () => {
    const { db, tick, reportActiveWorkProgress } = setup({ report: 'unavailable' });
    insertAgent(db, 'background', 'running');
    await tick();
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(1);
    setChildStatus(db, 'background', 'failed');
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(2);
  });

  it('resumes reporting from a clean signature after the work settles and restarts', async () => {
    const { db, tick, reportActiveWorkProgress } = setup();
    insertAgent(db, 'background', 'running');
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(1);
    db.$client.prepare(`UPDATE agent_executions SET status = 'completed' WHERE id = ?`).run('background');
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(1);
    db.$client.prepare(`UPDATE agent_executions SET status = 'running' WHERE id = ?`).run('background');
    await tick();
    expect(reportActiveWorkProgress).toHaveBeenCalledTimes(2);
  });

  it('defaults the report interval to five minutes', () => {
    const { service } = setup();
    expect(service.intervalSeconds).toBe(DEFAULT_PROGRESS_NOTE_INTERVAL_SECONDS);
    expect(DEFAULT_PROGRESS_NOTE_INTERVAL_SECONDS).toBe(300);
  });

  it('reads the report interval from CHAT_PROGRESS_NOTE_INTERVAL_SECONDS', () => {
    expect(setup({ env: { CHAT_PROGRESS_NOTE_INTERVAL_SECONDS: '600' } }).service.intervalSeconds).toBe(600);
  });

  it('falls back to the default interval for an invalid value', () => {
    expect(setup({ env: { CHAT_PROGRESS_NOTE_INTERVAL_SECONDS: 'soon' } }).service.intervalSeconds).toBe(DEFAULT_PROGRESS_NOTE_INTERVAL_SECONDS);
    expect(setup({ env: { CHAT_PROGRESS_NOTE_INTERVAL_SECONDS: '-30' } }).service.intervalSeconds).toBe(DEFAULT_PROGRESS_NOTE_INTERVAL_SECONDS);
  });
});

describe('buildActiveWorkNote / activeWorkSignature', () => {
  const items: ActiveWorkItem[] = [
    { kind: 'agent', id: 'aex_1', agentId: 'writer', runId: 'air_1', agentName: '写作', status: 'running', details: '正在起草' },
    { kind: 'agent', id: 'aex_2', agentId: 'research', runId: 'air_2', agentName: '调研', status: 'running', details: '正在检索' },
  ];

  it('summarizes every active item briefly without internal detail', () => {
    const note = buildActiveWorkNote(items);
    expect(note).toContain('[活跃工作进展提醒]');
    expect(note).toContain('约每 5 分钟提醒一次');
    expect(note).toContain('Agent 写作：running，最新进展：正在起草');
    expect(note).toContain('Agent 调研');
    expect(note).toContain('不要向用户复述本提醒本身');
  });

  it('labels a non-minute interval in seconds', () => {
    expect(buildActiveWorkNote(items, 90)).toContain('约每 90 秒提醒一次');
  });

  it('changes only when a visible field changes', () => {
    const base = activeWorkSignature(items);
    expect(activeWorkSignature(items)).toBe(base);
    const progressed = items.map((item) => item.id === 'aex_1' ? { ...item, details: '已完成初稿' } : item);
    expect(activeWorkSignature(progressed)).not.toBe(base);
    const settled = items.map((item) => item.id === 'aex_2' ? { ...item, status: 'completed' } : item);
    expect(activeWorkSignature(settled)).not.toBe(base);
  });
});
