import assert from 'node:assert/strict';
import test from 'node:test';
import { executionAgents, agentStateText, completedAgents, agentDetails } from './agents.mjs';

const invocation = (runId, status, name = '开发 Agent') => ({ id: `call-${runId}`, status: 'completed',
  agentInvocation: { agentId: 'developer', agentName: name, runId, executionId: runId, status, phase: 'skill' } });

test('agent membership follows execution state, including background runs after Chat finishes', () => {
  const view = { id: 'chat', status: 'completed', toolCalls: [
    invocation('one', 'running'), invocation('two', 'waiting_for_input'), invocation('three', 'paused'),
    invocation('four', 'completed'), invocation('five', 'failed'), invocation('six', 'cancelled'),
    { id: 'shell', status: 'running', mcpToolName: 'exec_command' },
  ] };
  assert.deepEqual(executionAgents(view).map(({ id, status }) => ({ id, status })), [
    { id: 'one', status: 'running' }, { id: 'two', status: 'waiting_for_input' }, { id: 'three', status: 'paused' }, { id: 'four', status: 'completed' }, { id: 'five', status: 'failed' }, { id: 'six', status: 'cancelled' },
  ]);
  assert.deepEqual(executionAgents(null), []);
  for (const status of ['running', 'waiting_for_input', 'waiting_for_recovery', 'paused']) {
    assert.deepEqual(executionAgents({ id: 'chat', status, phase: 'model' }), []);
    assert.deepEqual(executionAgents({ ...view, status }).map((agent) => agent.id), ['one', 'two', 'three', 'four', 'five', 'six']);
  }
});

test('reads reported progress from its own invocation without duplicating accepted tasks', () => {
  const call = invocation('one', 'running');
  call.agentInvocation.progress = '测试通过';
  const view = { toolCalls: [call, call, invocation('two', 'completed')] };
  assert.deepEqual(executionAgents(view).map(({ id, progress }) => [id, progress]), [['one', '测试通过'], ['two', undefined]]);
});

test('an unknown task state stays out of the running list', () => {
  const call = invocation('pending', undefined); call.status = 'running';
  assert.deepEqual(executionAgents({ toolCalls: [call] }), []);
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
