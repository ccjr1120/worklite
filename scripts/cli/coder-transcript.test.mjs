import assert from 'node:assert/strict';
import test from 'node:test';
import { coderTranscript, toolTranscript } from './coder-transcript.mjs';

test('recorded steps retain execution order, summarize reasoning, strip tool output and avoid echoing final output', () => {
  const activities = [
    { id: 'r', kind: 'reasoning', text: '**先查看入口**\n详细内部思考第二行\n详细内部思考第三行' },
    { id: 't', kind: 'tool', toolName: 'exec_command', input: '{"cmd":"pwd"}', output: '/project', status: 'completed' },
    { id: 'm', kind: 'message', text: '已检查入口' },
  ];
  const entries = coderTranscript({ run: { activities, output: '已检查入口' } });
  assert.deepEqual(entries, [
    { id: 'r', kind: 'reasoning', text: '先查看入口' },
    { id: 't', kind: 'tool', toolName: 'exec_command', input: '{"cmd":"pwd"}', status: 'completed', count: 1 },
    { id: 'm', kind: 'message', text: '已检查入口' },
  ]);
  assert.equal('output' in entries[1], false);
  assert.equal(coderTranscript({ run: { activities, output: '最终结果', error: '失败原因' } }).at(-1).text, '失败原因');
  assert.deepEqual(coderTranscript({ run: { output: '唯一结果' } }), [{ id: 'result', kind: 'message', text: '唯一结果' }]);
  assert.deepEqual(coderTranscript({}), []);
  assert.equal(coderTranscript({ run: { activities: [{ id: 'a', kind: 'message', text: '一' }, { id: 'b', kind: 'message', text: '二' }], output: '一\n\n二' } }).length, 2);
});

test('adjacent calls share one entry, preferring the latest running call and keeping text boundaries', () => {
  const activities = [
    { id: 'old', kind: 'tool', toolName: 'Read', status: 'completed' },
    { id: 'active', kind: 'tool', toolName: 'commandExecution', status: 'running' },
    { id: 'parallel', kind: 'tool', toolName: 'Search', status: 'completed' },
    { id: 'message', kind: 'message', text: '下一步\n原有文案' },
    { id: 'next', kind: 'tool', toolName: 'Read', status: 'completed' },
  ];
  const detail = { run: { activities } };
  assert.deepEqual(coderTranscript(detail), [
    { ...activities[1], id: 'old', count: 3 },
    activities[3],
    { ...activities[4], count: 1 },
  ]);
  activities[1].status = 'completed';
  assert.deepEqual(coderTranscript(detail)[0], { ...activities[2], id: 'old', count: 3 });
});

test('engine starts and completions form one concise tool step without retaining command output', () => {
  const entries = coderTranscript({ activities: [
    { phase: 'codex.item_completed', itemType: 'reasoning', itemId: 'r', text: '检查项目\n隐藏详细推理' },
    { phase: 'codex.item_started', itemType: 'commandExecution', itemId: 't', input: 'pnpm test' },
    { phase: 'claude.reasoning', text: '等待测试' },
    { phase: 'codex.item_completed', itemType: 'commandExecution', itemId: 't', output: '通过', status: 'completed' },
    { phase: 'antigravity.tool_started', itemId: 'ag', itemType: 'Run tests', input: '{"CommandLine":"vitest run","toolSummary":"Run tests"}' },
    { phase: 'antigravity.tool_completed', itemId: 'ag', itemType: 'Run tests', output: '100 lines of stdout', status: 'completed' },
    { phase: 'claude.agent_message', text: '完成' },
  ], result: '完成' }, 'project_task');
  assert.deepEqual(entries.map((entry) => entry.kind), ['reasoning', 'tool', 'reasoning', 'tool', 'message']);
  assert.equal(entries[0].text, '检查项目');
  assert.equal(entries[1].input, 'pnpm test');
  assert.equal('output' in entries[1], false);
  assert.equal(entries[1].status, 'completed');
  assert.equal(toolTranscript(entries[3]).summary, 'vitest run');
});

test('tool step shows concise command or target and status without exposing output or raw JSON payload', () => {
  const tool = { toolName: 'exec_command', status: 'failed', input: '{"cmd":"pnpm test","workdir":"/project"}', output: '1\n2\n3\n4\n5\n6' };
  const view = toolTranscript(tool);
  assert.match(view.title, /exec_command · Failed/);
  assert.equal(view.summary, 'pnpm test');
  assert.equal('output' in view, false);

  const edit = toolTranscript({ toolName: 'edit_file', status: 'completed', input: '{"Path":"src/app.ts","Target":"old code","Replacement":"new code"}', output: 'Made 1 replacement' });
  assert.equal(edit.summary, 'src/app.ts');

  const opaque = toolTranscript({ toolName: 'custom_tool', status: 'running', input: '{"payload":{"secret":"verbose"}}', output: 'verbose result' });
  assert.equal(opaque.summary, '');
});
