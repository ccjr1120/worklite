import assert from 'node:assert/strict';
import test from 'node:test';
import { executionAgents, agentStateText, completedAgents, agentDetails } from './agents.mjs';

const invocation = (runId, status, name = '开发 Agent') => ({ id: `call-${runId}`, status: 'completed',
  agentInvocation: { agentId: 'developer', agentName: name, runId, status, phase: 'skill' } });

test('agent membership follows execution state, including background runs after Chat finishes', () => {
  const view = { id: 'chat', status: 'completed', toolCalls: [
    invocation('one', 'running'), invocation('two', 'waiting_for_input'), invocation('three', 'paused'),
    invocation('four', 'completed'), invocation('five', 'failed'), invocation('six', 'cancelled'),
    { id: 'shell', status: 'running', mcpToolName: 'exec_command' },
    { projectTask: { id: 'legacy', status: 'running', executor: 'codex', stage: 'working', progressText: '正在验证' } },
  ] };
  assert.deepEqual(executionAgents(view).map(({ id, status }) => ({ id, status })), [
    { id: 'one', status: 'running' }, { id: 'two', status: 'waiting_for_input' }, { id: 'three', status: 'paused' }, { id: 'four', status: 'completed' }, { id: 'five', status: 'failed' }, { id: 'six', status: 'cancelled' }, { id: 'legacy', status: 'running' },
  ]);
  assert.equal(executionAgents(view).find((agent) => agent.id === 'legacy').progress, '正在验证');
  assert.deepEqual(executionAgents(null), []);
  for (const status of ['running', 'waiting_for_input', 'waiting_for_recovery', 'paused']) {
    assert.deepEqual(executionAgents({ id: 'chat', status, phase: 'model' }), []);
    assert.deepEqual(executionAgents({ ...view, status }).map((agent) => agent.id), ['one', 'two', 'three', 'four', 'five', 'six', 'legacy']);
  }
});

test('progress enriches matching run IDs without inventing agents or overriding authoritative status', () => {
  const view = { status: 'completed', toolCalls: [invocation('one', 'running'), invocation('one', 'running'), invocation('two', 'completed')], messages: [
    { progressReport: { items: [{ id: 'old', runId: 'one', stage: '实现', progress: '旧进度' }] } },
    { agentMessage: { format: 'progress', payload: { items: [
      { id: 'new', runId: 'one', status: 'completed', stage: '验证', progress: '测试通过' },
      { id: 'stale', runId: 'two', status: 'running' }, { id: 'unknown', status: 'running' },
    ] } } },
  ] };
  assert.equal(executionAgents(view)[0].progress, '测试通过');
  assert.deepEqual(executionAgents(view).map((agent) => agent.id), ['one', 'two']);
  assert.equal(executionAgents(view)[0].status, 'running');
});

test('legacy invocations fall back to tool state, while project tasks keep their own state', () => {
  const call = invocation('legacy', undefined); call.status = 'running';
  assert.equal(executionAgents({ toolCalls: [call] })[0].status, 'running');
  assert.equal(executionAgents({ toolCalls: [{ status: 'running', projectTask: { id: 'done', status: 'succeeded' } }] })[0].status, 'succeeded');
});


test('completed history orders all terminal tasks newest first', () => {
  const calls = Array.from({ length: 15 }, (_, i) => invocation(String(i), 'completed'));
  const failures = Array.from({ length: 10 }, (_, i) => invocation(`failed-${i}`, 'failed'));
  const view = { toolCalls: [invocation('active', 'running'), ...calls, ...failures, invocation('cancelled', 'cancelled')] };
  const recent = () => completedAgents(executionAgents(view)).map((agent) => agent.id);
  assert.deepEqual(recent().slice(0, 3), ['cancelled', 'failed-9', 'failed-8']);
  assert.equal(recent().length, 26);
  calls[0].agentInvocation.finishedAt = '2026-11-17T03:00:00Z';
  assert.deepEqual(recent().slice(0, 5), ['0', 'cancelled', 'failed-9', 'failed-8', 'failed-7']);
});

test('activity wording uses real tool detail, then progress, phase and task with neutral fallback', () => {
  const agent = { status: 'running', currentActivity: { phase: 'tool', toolName: 'read_file src/main.ts' }, progress: '验证接口', stage: 'skill', task: '修复问题' };
  assert.equal(agentStateText(agent), 'Running · Running read_file src/main.ts');
  assert.equal(agentStateText({ ...agent, currentActivity: null }), 'Running · 验证接口');
  assert.equal(agentStateText({ status: 'running' }), 'Running');
  for (const [status, text] of [['completed', 'Completed'], ['succeeded', 'Completed'], ['failed', 'Failed'], ['cancelled', 'Cancelled'], ['paused', 'Paused']]) {
    assert.equal(agentStateText({ ...agent, status }), text);
  }
});


test('selected details include only recorded model and valid token totals', () => {
  assert.deepEqual(agentDetails(null), ['No coder selected']);
  const details = agentDetails({ name: 'Coder', status: 'running', model: 'actual-model', totalTokens: 12345, currentActivity: { phase: 'tool', toolName: 'exec_command' } });
  assert.ok(details.includes('Model actual-model')); assert.ok(details.includes('Token 12,345'));
  for (const totalTokens of [undefined, null, NaN, -1, 1.5]) assert.ok(!agentDetails({ status: 'running', totalTokens }).some((line) => line.startsWith('Token ')));
  assert.ok(agentDetails({ status: 'running', totalTokens: 0 }).includes('Token 0'));
});


test('shows the newest task-owned progress even when its item does not repeat the dispatch ID', () => {
  const view = {
    toolCalls: [{ agentInvocation: { executionId: 'aex_worker', runId: 'air_worker', status: 'running' } }],
    messages: [
      { agentMessage: { format: 'progress', backgroundTaskId: 'aex_worker', seq: 3,
        payload: { items: [{ id: 'verification', stage: 'Test', progress: 'Newest' }] } } },
      { agentMessage: { format: 'progress', backgroundTaskId: 'aex_worker', seq: 2,
        payload: { items: [{ id: 'verification', progress: 'Previous' }] } } },
      { agentMessage: { format: 'progress', backgroundTaskId: 'aex_other', seq: 9,
        payload: { items: [{ id: 'air_worker', progress: 'Unrelated' }] } } },
    ],
  };
  assert.equal(executionAgents(view)[0].progress, 'Newest');
  assert.equal(executionAgents(view)[0].stage, 'Test');
  assert.equal(executionAgents(view)[0].status, 'running');
});
