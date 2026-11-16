import { toolInput, toolString } from './shared';
import type { PlatformSkillModule } from './types';

export const tasksSkill: PlatformSkillModule = {
  name: 'worklite-tasks',
  description: 'Legacy project task inspection and subscriptions',
  ruleTopics: [],
  tools: [
    ['scripts/inspect-project-task.mjs', 'Read a conversation-owned project task: executor, status, result, error, progressText (latest complete public reply), activity phase counts and the latest 20 activity summaries of the executor\'s commands, file changes and tool calls. Tasks recorded before native Coders also list operation summaries; pass operationKey only when one such operation\'s full retained input and output are needed.', toolInput({
    taskId: toolString(),
    operationKey: toolString('One operation key from the task summary.'),
  }, ['taskId'])],
    ['scripts/list-project-tasks.mjs', 'List project tasks workspace-wide, including tasks owned by other conversations: id, goal, owning conversation, project directory, executor, model, status, stage, latest progress text, activity count, historical worktree and merge evidence. Use it to find a task before inspect_project_task, subscribe_project_task or wait_project_task. These are historical Chat project tasks created before project work moved to Coders; Chat no longer creates them.', toolInput({
    status: { type: 'string', enum: ['active', 'settled', 'all'], description: 'Defaults to all; active means running or waiting for input.' },
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Defaults to 50, most recently updated first.' },
  })],
    ['scripts/subscribe-project-task.mjs', 'Subscribe this conversation to another conversation\'s project task: when the task next succeeds, fails or waits for input, its outcome is reported into this conversation in an automatic brief reply. The subscription is one-shot and is consumed by that report; subscribe again after answering a task question if the re-run still matters.', toolInput({
    taskId: toolString('Task id from list_project_tasks or inspect_project_task.'),
  }, ['taskId'])],
    ['scripts/wait-project-task.mjs', 'Watch one project task without polling. Returns as soon as its visible progress changes (status, stage, activity count or latest progress text), when it settles or waits for input, and at the timeout. Call it again to keep watching; read details with inspect_project_task.', toolInput({
    taskId: toolString(),
    timeoutSeconds: { type: 'integer', minimum: 5, maximum: 1800, description: 'Maximum wait; defaults to 600.' },
  }, ['taskId'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/inspect-project-task.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, stringValue } from './lib.mjs';
const raw = input(); exactKeys(raw, ['taskId', 'operationKey']);
const id = stringValue(raw.taskId, 'taskId');
if (!id) throw new Error('taskId is required.');
const operationKey = raw.operationKey === undefined ? null : stringValue(raw.operationKey, 'operationKey');
const route = '/chat/project-tasks/' + encodeURIComponent(id);
// The task summary includes progressText and public text activities; operationKey selects retained historical operation evidence.
const data = await call(route + (operationKey ? '?operationKey=' + encodeURIComponent(operationKey) : ''));
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/list-project-tasks.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, stringValue } from './lib.mjs';
const raw = input(); exactKeys(raw, ['status', 'limit']);
const params = new URLSearchParams();
if (raw.status !== undefined) {
  const status = stringValue(raw.status, 'status');
  if (!['active', 'settled', 'all'].includes(status)) throw new Error("status must be 'active', 'settled' or 'all'.");
  params.set('status', status);
}
if (raw.limit !== undefined) {
  if (!Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > 200) throw new Error('limit must be an integer from 1 to 200.');
  params.set('limit', String(raw.limit));
}
const tasks = await call('/chat/project-tasks' + (params.size ? '?' + params.toString() : ''));
const clip = (value, max) => typeof value === 'string' && value.length > max ? value.slice(0, max - 1) + '…' : value;
print({ worklite: { type: 'snapshot' }, data: { tasks: tasks.map((task) => ({
  id: task.id, conversationId: task.executionId, goal: clip(task.goal, 200), projectDirectory: task.projectDirectory,
  executor: task.executor, model: task.model, status: task.status, stage: task.stage,
  progressText: clip(task.progressText, 300), activityCount: task.activityCount,
  worktreePath: task.worktreePath ?? null, worktreeBranch: task.worktreeBranch ?? null, baseBranch: task.baseBranch ?? null,
  mergeStatus: task.mergeStatus ?? null, updatedAt: task.updatedAt,
})) } });
`],
    ['scripts/subscribe-project-task.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['taskId']);
const taskId = requiredString(raw.taskId, 'taskId', 240);
const executionId = requiredString(process.env.WORKLITE_CHAT_EXECUTION_ID, 'server conversation context', 240);
const data = await call('/chat/project-tasks/' + encodeURIComponent(taskId) + '/subscribe', { method: 'POST', body: { executionId } });
print({ worklite: { type: 'snapshot' }, data: { taskId, ...data, oneShot: true } });
`],
    ['scripts/wait-project-task.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['taskId', 'timeoutSeconds']);
const taskId = requiredString(raw.taskId, 'taskId', 240);
const timeoutSeconds = raw.timeoutSeconds === undefined ? 600 : raw.timeoutSeconds;
if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 1800) throw new Error('timeoutSeconds must be an integer from 5 to 1800.');
const deadline = Date.now() + timeoutSeconds * 1000;
const route = '/chat/project-tasks/' + encodeURIComponent(taskId);
const signature = (task) => JSON.stringify({ status: task.status, stage: task.stage, activityCount: task.activityCount, progressText: task.progressText });
const snapshot = (task, progressChanged) => ({
  taskId, status: task.status, stage: task.stage, settled: ['succeeded', 'failed', 'cancelled'].includes(task.status), progressChanged,
  progressText: task.progressText, activityCount: task.activityCount, latestActivities: (task.activities ?? []).slice(-3),
  pendingQuestion: task.pendingQuestion, result: task.result, error: task.error, mergeStatus: task.mergeStatus ?? null,
});
let task = await call(route);
let lastSignature = signature(task);
while (!['succeeded', 'failed', 'cancelled', 'waiting_for_input'].includes(task.status) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, Math.min(5000, Math.max(0, deadline - Date.now()))));
  task = await call(route);
  const nextSignature = signature(task);
  // Return as soon as the task visibly advances so the watcher can report what it is doing now.
  if (!['succeeded', 'failed', 'cancelled', 'waiting_for_input'].includes(task.status) && nextSignature !== lastSignature) {
    print({ worklite: { type: 'snapshot' }, data: snapshot(task, true) });
    return;
  }
  lastSignature = nextSignature;
}
print({ worklite: { type: 'snapshot' }, data: snapshot(task, false) });
`]
  ],
};
