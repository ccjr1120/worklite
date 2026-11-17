import assert from 'node:assert/strict';
import test from 'node:test';
import { coderTranscript, toolTranscript } from './coder-transcript.mjs';

test('recorded reasoning, tools and messages retain execution order without echoing final output', () => {
  const activities = [{ id: 'r', kind: 'reasoning', text: '先查看入口' },
    { id: 't', kind: 'tool', toolName: 'exec_command', input: '{"cmd":"pwd"}', output: '/project', status: 'completed' },
    { id: 'm', kind: 'message', text: '已检查入口' }];
  assert.deepEqual(coderTranscript({ run: { activities, output: '已检查入口' } }), activities);
  assert.equal(coderTranscript({ run: { activities, output: '最终结果', error: '失败原因' } }).at(-1).text, '失败原因');
  assert.deepEqual(coderTranscript({ run: { output: '唯一结果' } }), [{ id: 'result', kind: 'message', text: '唯一结果' }]);
  assert.deepEqual(coderTranscript({}), []);
  assert.equal(coderTranscript({ run: { activities: [{ id: 'a', kind: 'message', text: '一' }, { id: 'b', kind: 'message', text: '二' }], output: '一\n\n二' } }).length, 2);
});

test('legacy engine starts and completions form one tool exchange at its original position', () => {
  const entries = coderTranscript({ activities: [
    { phase: 'codex.item_completed', itemType: 'reasoning', itemId: 'r', text: '检查项目' },
    { phase: 'codex.item_started', itemType: 'commandExecution', itemId: 't', input: 'pnpm test' },
    { phase: 'claude.reasoning', text: '等待测试' },
    { phase: 'codex.item_completed', itemType: 'commandExecution', itemId: 't', output: '通过', status: 'completed' },
    { phase: 'claude.agent_message', text: '完成' },
  ], result: '完成' }, 'project_task');
  assert.deepEqual(entries.map((entry) => entry.kind), ['reasoning', 'tool', 'reasoning', 'message']);
  assert.equal(entries[1].input, 'pnpm test'); assert.equal(entries[1].output, '通过'); assert.equal(entries[1].status, 'completed');
});

test('tool preview shows actual command and status, with expandable output and original arguments', () => {
  const tool = { toolName: 'exec_command', status: 'failed', input: '{"cmd":"pnpm test","workdir":"/project"}', output: '1\n2\n3\n4\n5\n6' };
  const preview = toolTranscript(tool);
  assert.match(preview.title, /exec_command · 失败/); assert.equal(preview.input, 'pnpm test');
  assert.match(preview.output, /另 2 行（点击展开）/); assert.doesNotMatch(preview.output, /\n {2}5/);
  const full = toolTranscript(tool, true);
  assert.equal(full.input, tool.input); assert.match(full.output, /\n {2}5\n {2}6/); assert.doesNotMatch(full.output, /点击展开/);
});
