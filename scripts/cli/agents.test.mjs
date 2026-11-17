import assert from 'node:assert/strict';
import test from 'node:test';
import { executionAgents } from './agents.mjs';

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
    { id: 'one', status: 'running' }, { id: 'two', status: 'waiting_for_input' }, { id: 'three', status: 'paused' }, { id: 'legacy', status: 'running' },
  ]);
  assert.equal(executionAgents(view).at(-1).progress, '正在验证');
  assert.deepEqual(executionAgents(null), []);
  for (const status of ['running', 'waiting_for_input', 'waiting_for_recovery', 'paused']) {
    assert.deepEqual(executionAgents({ id: 'chat', status, phase: 'model' }), []);
    assert.deepEqual(executionAgents({ ...view, status }).map((agent) => agent.id), ['one', 'two', 'three', 'legacy']);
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
  assert.deepEqual(executionAgents(view), [{ id: 'one', name: '开发 Agent', status: 'running', stage: '验证', progress: '测试通过' }]);
});

test('legacy invocations fall back to tool state, while project tasks keep their own state', () => {
  const call = invocation('legacy', undefined); call.status = 'running';
  assert.equal(executionAgents({ toolCalls: [call] })[0].status, 'running');
  assert.deepEqual(executionAgents({ toolCalls: [{ status: 'running', projectTask: { id: 'done', status: 'succeeded' } }] }), []);
});
