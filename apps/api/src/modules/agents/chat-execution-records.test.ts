// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHAT_AGENT_ID } from '@worklite/contracts';
import { agents, agentExecutions, agentToolCalls, auditLogs, createDb, initializeDatabase, type Database } from '@worklite/db';
import { listAgentExecutions, readAgentExecution, safeText } from './chat-execution-records';
import { visibleChatTools } from './native-chat-tools';

const workspaceId = 'workspace_personal';
let db: Database;

beforeEach(async () => {
  db = createDb(':memory:'); await initializeDatabase(db);
  db.insert(agents).values([
    { id: 'agt_coder', workspaceId, name: 'coder', responsibility: '', systemPrompt: '', model: 'model' },
    { id: 'agt_other', workspaceId, name: 'other', responsibility: '', systemPrompt: '', model: 'model' },
  ]).run();
  db.insert(agentExecutions).values([
    { id: 'aex_old', workspaceId, agentId: 'agt_coder', status: 'completed', createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:05:00Z') },
    { id: 'aex_new', workspaceId, agentId: 'agt_coder', status: 'failed', phase: 'skill', errorCode: 'skill', createdAt: new Date('2026-01-02T00:00:00Z'), updatedAt: new Date('2026-01-02T00:10:00Z'),
      error: `boom Authorization: Bearer abcdefghijklmnop api_key=sk-ABCDEFGHIJKL ${'x'.repeat(600)}`,
      displayMessages: [{ id: 'm1', role: 'user', content: 'Fix the build' }] as never },
    { id: 'aex_other', workspaceId, agentId: 'agt_other', status: 'completed', createdAt: new Date('2026-01-03T00:00:00Z') },
    { id: 'aex_chat', workspaceId, agentId: CHAT_AGENT_ID, status: 'failed', createdAt: new Date('2026-01-04T00:00:00Z') },
  ]).run();
  db.insert(auditLogs).values([
    { id: 'air_1', workspaceId, action: 'agent.invocation', resource: 'aex_new', metadata: { agentName: 'child', status: 'failed', error: 'child failed token=abcdef123456' } },
    { id: 'fail_1', workspaceId, action: 'platform.tool_failure', resource: 'call_1', metadata: { executionId: 'aex_new', failure: { stage: 'run', code: 'EXIT', effect: 'none', retry: 'allowed' } } },
  ]).run();
});
afterEach(() => db.$client.close());

describe('Agent execution records', () => {
  it('lists newest first, excludes Chat, and filters by agent name, status and range', () => {
    expect(listAgentExecutions(db, workspaceId, {}).items.map((item) => item.executionId)).toEqual(['aex_other', 'aex_new', 'aex_old']);
    expect(listAgentExecutions(db, workspaceId, { agentId: 'CODER', limit: 1 })).toMatchObject({ items: [{ executionId: 'aex_new', agentName: 'coder' }], hasMore: true });
    expect(listAgentExecutions(db, workspaceId, { agentId: 'agt_coder', status: 'completed' }).items.map((item) => item.executionId)).toEqual(['aex_old']);
    expect(listAgentExecutions(db, workspaceId, { from: '2026-01-01T12:00:00Z', to: '2026-01-02T12:00:00Z' }).items.map((item) => item.executionId)).toEqual(['aex_new']);
    expect(listAgentExecutions(db, 'other_workspace', {}).items).toEqual([]);
  });

  it('reads failure details with truncated, redacted text', () => {
    const detail = readAgentExecution(db, workspaceId, 'aex_new');
    expect(detail).toMatchObject({ status: 'failed', phase: 'skill', errorCode: 'skill', task: 'Fix the build', endedAt: '2026-01-02T00:10:00.000Z' });
    expect(detail.error!.length).toBeLessThanOrEqual(400);
    expect(detail.error).not.toMatch(/abcdefghijklmnop|sk-ABCDEFGHIJKL/);
    expect(detail.invocations[0]!.error).not.toContain('abcdef123456');
    expect(detail.toolFailures).toMatchObject([{ code: 'EXIT', stage: 'run' }]);
    expect(() => readAgentExecution(db, workspaceId, 'aex_chat')).toThrow();
    expect(() => readAgentExecution(db, 'other_workspace', 'aex_new')).toThrow();
  });

  it('explains a failed step even when the Agent returned a completion', () => {
    db.insert(agentExecutions).values({ id: 'partial', workspaceId, agentId: 'agt_coder', status: 'completed', turnUserMessageId: 'u',
      displayMessages: [
        { id: 'u', role: 'user', content: 'Merge the change', createdAt: new Date().toISOString() },
        { id: 'a', role: 'assistant', content: 'Implemented and tested. Merge still pending.', createdAt: new Date().toISOString() },
      ] }).run();
    db.insert(agentToolCalls).values({ id: 'refused', workspaceId, executionId: 'partial', agentId: 'agt_coder', toolCallId: 'merge',
      toolName: 'builtin', mcpToolName: 'workspace_prepare', workingDirectory: '/tmp', status: 'failed', exitCode: 1,
      output: 'Private tool exited with code 1: {"error":"Uncommitted changes; token=abcdef123456","request":"private body"}' }).run();
    const detail = readAgentExecution(db, workspaceId, 'partial');
    expect(detail).toMatchObject({ status: 'completed', reportedResult: 'Implemented and tested. Merge still pending.',
      failedToolCalls: [{ exitCode: 1, reason: 'Uncommitted changes; token=[redacted]' }] });
    expect(JSON.stringify(detail)).not.toMatch(/abcdef123456|private body/);
  });

  it('redacts credentials in free text', () => {
    expect(safeText('password: hunter2x and ghp_abcdefghijklmnopqrstuvwx')).not.toMatch(/hunter2x|ghp_abc/);
  });

  it('is offered with the tasks and evidence groups', () => {
    const loaded = (group: string) => visibleChatTools([{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c', toolName: 'load_chat_tools', output: { type: 'text', value: `loaded\n\n${group}` } }] }] as never, 0);
    for (const group of ['tasks', 'evidence']) expect([...loaded(group)]).toEqual(expect.arrayContaining(['list_agent_executions', 'read_agent_execution']));
  });
});
