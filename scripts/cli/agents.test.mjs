import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Conversation } from './conversation.mjs';
import { executionAgents, agentStateText, completedAgentLimit } from './agents.mjs';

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
    { id: 'one', status: 'running' }, { id: 'two', status: 'waiting_for_input' }, { id: 'three', status: 'paused' }, { id: 'legacy', status: 'running' }, { id: 'six', status: 'cancelled' }, { id: 'five', status: 'failed' }, { id: 'four', status: 'completed' },
  ]);
  assert.equal(executionAgents(view).find((agent) => agent.id === 'legacy').progress, '正在验证');
  assert.deepEqual(executionAgents(null), []);
  for (const status of ['running', 'waiting_for_input', 'waiting_for_recovery', 'paused']) {
    assert.deepEqual(executionAgents({ id: 'chat', status, phase: 'model' }), []);
    assert.deepEqual(executionAgents({ ...view, status }).map((agent) => agent.id), ['one', 'two', 'three', 'legacy', 'six', 'five', 'four']);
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


test('completed history is bounded, newest first, stable on repeated snapshots and never evicts active runs', () => {
  const calls = Array.from({ length: 15 }, (_, i) => invocation(String(i), 'completed'));
  const view = { toolCalls: [invocation('active', 'running'), ...calls] };
  const agents = executionAgents(view);
  assert.equal(agents.length, completedAgentLimit + 1);
  assert.deepEqual(agents.map((agent) => agent.id), ['active', '14', '13', '12', '11', '10', '9', '8', '7']);
  assert.deepEqual(executionAgents(view), agents);
  calls[0].agentInvocation.finishedAt = '2026-11-17T03:00:00Z';
  assert.equal(executionAgents(view)[1].id, '0');
});

test('activity wording uses real tool detail, then progress, phase and task with neutral fallback', () => {
  const agent = { status: 'running', currentActivity: { phase: 'tool', toolName: 'read_file src/main.ts' }, progress: '验证接口', stage: 'skill', task: '修复问题' };
  assert.equal(agentStateText(agent), '处理中 · 调用 read_file src/main.ts');
  assert.equal(agentStateText({ ...agent, currentActivity: null }), '处理中 · 验证接口');
  assert.equal(agentStateText({ status: 'running' }), '处理中');
  for (const [status, text] of [['completed', '已完成'], ['succeeded', '已完成'], ['failed', '失败'], ['cancelled', '已取消'], ['paused', '已暂停']]) {
    assert.equal(agentStateText({ ...agent, status }), text);
  }
});


test('activity polling updates only the sidebar, serializes reads and stops without late writes', async () => {
  const activity = { id: 'chat', toolCalls: [invocation('run', 'running')] };
  let resolveRead, reads = 0;
  const conversation = new Conversation({ request: () => { reads++; return new Promise((resolve) => { resolveRead = resolve; }); } }, {});
  conversation.id = 'chat'; conversation.view = activity;
  const updates = [];
  const stop = conversation.pollActivity((view) => updates.push(view), { interval: 5 });
  try {
    await delay(25); assert.equal(reads, 1);
    const updated = { ...activity, toolCalls: [invocation('run', 'completed')] };
    resolveRead({ execution: updated }); await delay(1);
    assert.deepEqual(updates, [updated]); assert.equal(conversation.view, activity);
    await delay(15); assert.equal(reads, 2);
    stop(); resolveRead({ execution: updated }); await delay(15);
    assert.equal(updates.length, 1); assert.equal(reads, 2);
  } finally { stop(); }
});

test('activity polling ignores a stale read after stream state changes or conversation switches', async () => {
  let resolveRead;
  const conversation = new Conversation({ request: () => new Promise((resolve) => { resolveRead = resolve; }) }, {});
  conversation.id = 'old'; conversation.view = { toolCalls: [invocation('run', 'running')] };
  const updates = [], controller = new AbortController();
  const stop = conversation.pollActivity((view) => updates.push(view), { interval: 5, signal: controller.signal });
  try {
    await delay(15); conversation.view = { ...conversation.view }; conversation.id = 'new'; controller.abort();
    resolveRead({ execution: { id: 'old' } }); await delay(15);
    assert.deepEqual(updates, []);
  } finally { stop(); }
});
