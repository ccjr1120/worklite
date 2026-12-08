import { test, expect } from 'bun:test';
import { createTestRenderer } from '@opentui/core/testing';
import { OpenTuiTerminal } from './terminal.mjs';

test('renders and resets the conversation transcript', async () => {
  const setup = await createTestRenderer({ width: 110, height: 28 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  try {
    terminal.start();
    terminal.message('> Read the repo', 'input');
    terminal.message('Read **README.md**.');
    await setup.flush();
    expect(setup.captureCharFrame()).toContain('❯ Read the repo');
    expect(setup.captureCharFrame()).toContain('• Read README.md.');
    terminal.reset();
    await setup.flush();
    expect(setup.captureCharFrame()).not.toContain('Read README.md.');
    expect(terminal.menu.visible).toBe(false);
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('shows per-conversation usage and keeps token totals visible on a narrow terminal', async () => {
  const setup = await createTestRenderer({ width: 124, height: 24 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  try {
    terminal.start();
    terminal.setChatUsage({
      summary: {
        requests: 2, usageRequests: 2, totalTokens: 1500,
        promptTokens: 300, cacheCreationTokens: 100, cacheReadTokens: 1000, completionTokens: 100,
      },
      breakdown: [{ provider: 'gateway', model: 'deepseek-v4.1-flash' }],
    });
    terminal.restoreDraft('first line\nsecond line');
    await setup.flush();
    const full = setup.captureCharFrame();
    expect(full).toContain('gateway/deepseek-v4.1-flash · Chat tokens 1.5k (miss 400 · cache hit 1k · out 100)');
    expect(full).toContain('first line');
    expect(full).toContain('second line');

    setup.resize(36, 18);
    await setup.flush();
    expect(setup.captureCharFrame()).toContain('Chat tokens 1.5k');
    terminal.reset();
    await setup.flush();
    expect(setup.captureCharFrame()).toContain('Chat tokens —');
    expect(setup.captureCharFrame()).not.toContain('1.5k');
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('shows the global running and completed lists on the left across chat resets', async () => {
  const setup = await createTestRenderer({ width: 112, height: 24 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  try {
    terminal.start();
    const running = { id: 'web-task', title: 'Web job', status: 'running', progress: 'Checking files', elapsedMs: 12_500 };
    const done = { id: 'cli-task', title: 'CLI job', status: 'failed' };
    terminal.setBackgroundTasks({ running: [running], completed: [done] });
    await setup.flush();
    const frame = setup.captureCharFrame().split('\n');
    expect(frame.findIndex((row) => row.includes('Running Tasks'))).toBeLessThan(frame.findIndex((row) => row.includes('Completed Tasks')));
    expect(frame.find((row) => row.includes('Running Tasks'))?.indexOf('Running Tasks')).toBeLessThan(terminal.chatColumn.screenX);
    expect(terminal.runningTaskList.text.plainText.split('\n')[0]).toBe('● Web job · 12.5 s');
    expect(frame.join('\n')).toContain('Checking files');
    expect(frame.join('\n')).toContain('CLI job · Failed');

    terminal.reset();
    const completed = [{ id: running.id, title: running.title, status: 'completed' }, done, ...Array.from({ length: 5 }, (_, index) => ({
      id: `older-${index}`, title: `Older job ${index}`, status: 'completed',
    }))];
    terminal.setBackgroundTasks({ running: [], completed });
    await setup.flush();
    const finished = setup.captureCharFrame().split('\n');
    const completedStart = finished.findIndex((row) => row.includes('Completed Tasks'));
    expect(finished.findIndex((row) => row.includes('✓ Web job'))).toBeGreaterThan(completedStart);
    expect(finished.join('\n')).toContain('No running tasks');
    expect(finished.join('\n')).toContain('Older job 0');
    expect(finished.join('\n')).not.toContain('Older job 1');
    terminal.completedTaskList.scroll.scrollTo(4);
    await setup.flush();
    expect(setup.captureCharFrame()).toContain('Older job 4');

    setup.resize(80, 10);
    terminal.setBackgroundTasks({ running: [running], completed });
    await setup.flush();
    expect(terminal.completedTaskList.scroll.height).toBe(1);
    expect(setup.captureCharFrame()).toContain('Checking files');

    setup.resize(60, 18);
    await setup.flush();
    expect(setup.captureCharFrame()).not.toContain('Running Tasks');
    expect(setup.captureCharFrame()).toContain('Ask anything');
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('sizes the task sidebar to 30% of the terminal width without a cap', async () => {
  for (const width of [80, 107, 120, 144, 200]) {
    const setup = await createTestRenderer({ width, height: 24 });
    const terminal = new OpenTuiTerminal(setup.renderer);
    try {
      terminal.start();
      await setup.flush();
      const sidebarWidth = Math.floor(width * 0.3);
      expect(terminal.sidebar.visible).toBe(true);
      expect(terminal.sidebar.width).toBe(sidebarWidth);
      expect(terminal.chatWidth).toBe(width - sidebarWidth);
    } finally {
      terminal.close();
      await terminal.whenClosed;
    }
  }

  const narrow = await createTestRenderer({ width: 71, height: 24 });
  const terminal = new OpenTuiTerminal(narrow.renderer);
  try {
    terminal.start();
    await narrow.flush();
    expect(terminal.sidebar.visible).toBe(false);
    expect(terminal.chatWidth).toBe(71);
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('renders the input queue and updates a tool in place', async () => {
  const setup = await createTestRenderer({ width: 90, height: 24 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  try {
    terminal.start();
    terminal.setBusy(true);
    terminal.tool({ id: 'call', name: 'read', status: 'running' });
    terminal.setQueue([{ id: 'second', text: 'Next message\nSecond line' }]);
    await setup.flush();
    const running = setup.captureCharFrame();
    expect(running).toContain('● read · running');
    expect(running).toContain('Queue');
    expect(running).toContain('› Next message');
    expect(running).not.toContain('Thinking…');
    terminal.tool({ id: 'call', name: 'read', status: 'completed' });
    terminal.setQueue([]);
    await setup.flush();
    const finished = setup.captureCharFrame();
    expect(finished).toContain('✓ read · completed');
    expect(finished).not.toContain('read · running');
    expect(finished).not.toContain('Next message');
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('groups consecutive tools in two rows during execution and replay', async () => {
  const setup = await createTestRenderer({ width: 90, height: 24 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  const calls = Array.from({ length: 18 }, (_, index) => ({
    id: String(index), name: 'bash', status: index === 2 ? 'failed' : 'completed',
    durationMs: 100, summary: `command ${index} ${'argument '.repeat(20)}`,
  }));
  try {
    terminal.start();
    const render = async () => {
      await setup.flush();
      return setup.captureCharFrame();
    };
    const assertGroup = async () => {
      const frame = await render();
      expect(frame).toContain('✓ bash · completed · 18 calls · 1 failed · 1.8 s');
      expect(frame).toContain('command 17');
      expect(frame).not.toContain('command 16');
      expect(frame).toContain('Took 2.5 s');
      expect([...terminal.toolGroups].map(({ row }) => row.height)).toEqual([2, 1]);
    };
    const finishReply = () => {
      terminal.message('Checks finished.', 'note', 2_500);
      terminal.tool({ id: 'other', name: 'read', status: 'completed' });
    };
    for (const { id, name, summary, ...outcome } of calls) {
      terminal.tool({ id, name, summary, status: 'running' });
      terminal.tool({ id, name, summary, ...outcome });
    }
    terminal.tool({ id: 'active', name: 'read', status: 'running' });
    expect(await render()).toContain('19 calls');
    terminal.clearTool();
    finishReply();
    await assertGroup();

    terminal.reset();
    for (const call of calls) terminal.tool(call);
    finishReply();
    await assertGroup();
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('uses slash completion and closes menus before passing Escape to the conversation', async () => {
  const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({ width: 100, height: 26, kittyKeyboard: true });
  const terminal = new OpenTuiTerminal(renderer);
  const lines = [];
  const escapes = [];
  terminal.onLine = (line) => lines.push(line);
  terminal.onEscape = (hasDraft) => escapes.push(hasDraft);
  try {
    terminal.start();
    await mockInput.typeText('/res');
    await flush();
    expect(terminal.menu.options.map(({ name }) => name)).toEqual(['/resume ID']);
    const menuFrame = captureCharFrame();
    expect(menuFrame).toContain('/resume ID');
    expect(menuFrame).not.toContain('▶');
    mockInput.pressTab();
    await mockInput.typeText('conv_example');
    mockInput.pressEnter();
    await flush();
    expect(lines).toEqual(['/resume conv_example']);

    terminal.editor.setText('');
    await mockInput.typeText('/mo');
    await flush();
    expect(terminal.menu.options.map(({ name }) => name)).toEqual(['/model [provider/model]']);
    terminal.editor.setText('');
    await flush();

    await mockInput.typeText('/re');
    mockInput.pressEscape();
    await flush();
    expect(terminal.menu.visible).toBe(false);
    expect(terminal.editor.plainText).toBe('/re');
    expect(escapes).toEqual([]);
    terminal.editor.setText('');
    mockInput.pressEscape();
    await flush();
    expect(escapes).toEqual([false]);
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('splits into two independent panes and routes input to the focused one', async () => {
  const setup = await createTestRenderer({ width: 110, height: 30 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  try {
    terminal.start();
    terminal.message('upper reply');
    const lower = terminal.split();
    lower.message('lower reply');
    await setup.flush();
    const frame = setup.captureCharFrame();
    expect(frame).toContain('upper reply');
    expect(frame).toContain('lower reply');
    expect(terminal.activePane).toBe(lower);

    const lines = [];
    terminal.onLine = (line) => lines.push(['upper', line]);
    lower.onLine = (line) => lines.push(['lower', line]);
    terminal.keypress({ name: 'f2', preventDefault() {}, stopPropagation() {} });
    expect(terminal.activePane).toBe(terminal);

    terminal.unsplit();
    await setup.flush();
    expect(terminal.lowerPane).toBeUndefined();
    expect(setup.captureCharFrame()).not.toContain('lower reply');
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('refuses to split a terminal that is too short', async () => {
  const setup = await createTestRenderer({ width: 110, height: 12 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  try {
    expect(() => terminal.split()).toThrow('at least 16 rows');
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('renders a bordered card whose top border carries the title', async () => {
  const setup = await createTestRenderer({ width: 90, height: 20 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  try {
    terminal.start();
    terminal.card({ title: '代码助手 · 修复登录', body: 'completed\n\n已完成修复。' });
    await setup.flush();
    const frame = setup.captureCharFrame();
    expect(frame).toContain('─── 代码助手 · 修复登录 ───');
    expect(frame).toContain('已完成修复。');
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('selects visible task rows by mouse after scrolling and ignores stale records', async () => {
  const setup = await createTestRenderer({ width: 112, height: 24 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  const click = async (label) => {
    await setup.flush();
    const row = setup.captureCharFrame().split('\n').findIndex((line) => line.includes(label));
    expect(row).toBeGreaterThan(-1);
    await setup.mockMouse.click(terminal.runningTaskList.text.screenX, row);
  };
  try {
    terminal.start();
    const running = { id: 'running', title: 'Active job', status: 'running', progress: 'Reading project' };
    const completed = { id: 'done', title: 'Finished job', status: 'completed' };
    const older = Array.from({ length: 6 }, (_, i) => ({ id: `older-${i}`, title: `Older job ${i}`, status: 'completed' }));
    terminal.setBackgroundTasks({ running: [running], completed: [completed, ...older] });

    await click('Reading project');
    expect(terminal.selectedTaskId).toBe('running');
    terminal.setBackgroundTaskDetail({ id: 'running', activity: [{ kind: 'tool', tool: 'Read', status: 'completed' }, { kind: 'tool', tool: 'Edit', status: 'failed' }] });
    await setup.flush();
    expect(terminal.runningTaskList.text.plainText.split('\n')[0]).toBe('● Active job');
    expect(setup.captureCharFrame()).toContain('✓ Read');
    expect(setup.captureCharFrame()).toContain('✗ Edit');

    terminal.completedTaskList.scroll.scrollTo(4);
    await click('Older job 4');
    expect(terminal.selectedTaskId).toBe('older-4');

    terminal.completedTaskList.scroll.scrollTo(0);
    await click('Finished job');
    expect(terminal.selectedTaskId).toBe('done');
    terminal.setBackgroundTaskDetail({ id: 'running', activity: [{ kind: 'tool', tool: 'StaleTool', status: 'completed' }] });
    terminal.setBackgroundTaskDetail({ id: 'done', activity: [
      { kind: 'message', text: 'Checking the build' },
      { kind: 'tool', tool: 'Bash', status: 'running', input: 'pnpm test' },
    ] });
    await setup.flush();
    const activeFrame = setup.captureCharFrame();
    expect(activeFrame.indexOf('Checking the build')).toBeGreaterThan(-1);
    expect(activeFrame.indexOf('● Bash · Running')).toBeGreaterThan(activeFrame.indexOf('Checking the build'));
    expect(activeFrame).toContain('Input: pnpm test');
    terminal.setBackgroundTaskDetail({ id: 'done', activity: [
      { kind: 'tool', tool: 'Bash', status: 'completed', output: 'passed\n' + 'x'.repeat(250) },
    ], result: 'Build verified' });
    await setup.flush();
    expect(setup.captureCharFrame()).toContain('› ✓ Finished job');
    expect(terminal.taskActivityList.text.plainText).toBe('✓ Bash\n  Output: passed ' + 'x'.repeat(232) + '…\nResult\nBuild verified');
    expect(setup.captureCharFrame()).not.toContain('StaleTool');
    expect(setup.captureCharFrame()).toContain('Build verified');
    terminal.setBackgroundTaskDetail({ id: 'done', activity: [], error: 'Build failed' });
    await setup.flush();
    expect(setup.captureCharFrame()).toContain('Build failed');

    await click('Active job');
    terminal.setBackgroundTasks({ running: [], completed: [{ ...running, status: 'completed' }, completed] });
    expect(terminal.selectedTaskId).toBe('running');
    terminal.setBackgroundTasks({ running: [], completed: [completed] });
    expect(terminal.selectedTaskId).toBeUndefined();
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('selects scrolled running task title and progress rows and moves the bold highlight', async () => {
  const setup = await createTestRenderer({ width: 112, height: 24 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  try {
    terminal.start();
    const running = Array.from({ length: 14 }, (_, i) => ({
      id: String(i), title: `Job #${i}`, status: 'running', progress: `Step #${i}`,
    }));
    terminal.setBackgroundTasks({ running, completed: [] });
    await setup.flush();
    const list = terminal.runningTaskList;
    list.scroll.scrollTo(14);
    for (const [label, id] of [['Step #8', '8'], ['● Job #9', '9']]) {
      await setup.flush();
      const row = setup.captureCharFrame().split('\n').findIndex((line) => line.slice(list.text.screenX).trimStart().startsWith(label));
      expect(row).toBeGreaterThan(-1);
      await setup.mockMouse.click(list.text.screenX, row);
      expect(terminal.selectedTaskId).toBe(id);
      expect(list.text.chunks.filter((chunk) => chunk.attributes).map((chunk) => chunk.text)).toEqual([`● Job #${id}`]);
    }
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('defaults to a running task and places running tasks and records side by side above completed tasks', async () => {
  const setup = await createTestRenderer({ width: 156, height: 24 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  const running = { id: 'first', title: 'First job', status: 'running' };
  const second = { id: 'second', title: 'Next job', status: 'running' };
  const completed = { id: 'done', title: 'Finished job', status: 'completed' };
  try {
    terminal.start();
    terminal.setBackgroundTasks({ running: [], completed: [completed] });
    await setup.flush();
    expect(terminal.selectedTaskId).toBeUndefined();
    expect(setup.captureCharFrame()).not.toContain('Execution Records');

    terminal.setBackgroundTasks({ running: [running, second], completed: [completed] });
    expect(terminal.selectedTaskId).toBe('first');
    terminal.setBackgroundTaskDetail({ id: 'first', activity: [{ kind: 'tool', tool: 'Read', status: 'completed' }] });
    await setup.flush();
    const wide = setup.captureCharFrame().split('\n');
    const runningRow = wide.findIndex((row) => row.includes('Running Tasks'));
    const recordsRow = wide.findIndex((row) => row.includes('Execution Records'));
    const completedRow = wide.findIndex((row) => row.includes('Completed Tasks'));
    expect(recordsRow).toBe(runningRow);
    expect(completedRow).toBeGreaterThan(recordsRow);
    expect(wide[recordsRow].indexOf('Execution Records')).toBeGreaterThan(wide[runningRow].indexOf('Running Tasks'));
    expect(wide[completedRow].indexOf('Completed Tasks')).toBe(wide[runningRow].indexOf('Running Tasks'));
    expect(wide.join('\n')).toContain('✓ Read');

    setup.resize(112, 24);
    await setup.flush();
    const narrow = setup.captureCharFrame().split('\n');
    expect(narrow.some((row) => row.includes('Running Tasks') && row.includes('Execution Records'))).toBe(true);
    expect(narrow.findIndex((row) => row.includes('Completed Tasks'))).toBeGreaterThan(narrow.findIndex((row) => row.includes('Execution Records')));

    terminal.setBackgroundTasks({ running: [second], completed: [{ ...running, status: 'completed' }, completed] });
    expect(terminal.selectedTaskId).toBe('second');
    terminal.setBackgroundTasks({ running: [], completed: [completed] });
    await setup.flush();
    expect(terminal.selectedTaskId).toBeUndefined();
    expect(setup.captureCharFrame()).not.toContain('Execution Records');
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('clears cancelled task details and ignores clicks on cancelled history rows', async () => {
  const setup = await createTestRenderer({ width: 112, height: 24 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  const running = { id: 'running', title: 'Selected job', status: 'running' };
  const next = { id: 'next', title: 'Another job', status: 'running' };
  const failed = { id: 'failed', title: 'Failed job', status: 'failed' };
  const click = async (label) => {
    await setup.flush();
    const row = setup.captureCharFrame().split('\n').findIndex((line) => line.includes(label));
    expect(row).toBeGreaterThan(-1);
    await setup.mockMouse.click(terminal.runningTaskList.text.screenX, row);
  };
  try {
    terminal.start();
    terminal.setBackgroundTasks({ running: [running, next], completed: [] });
    await click('Selected job');
    terminal.setBackgroundTaskDetail({ id: 'running', activity: [], result: 'Old records' });
    const cancelled = { ...running, status: 'cancelled' };
    terminal.setBackgroundTasks({ running: [next], completed: [cancelled] });
    expect(terminal.selectedTaskId).toBe('next');
    terminal.setBackgroundTaskDetail({ id: 'running', activity: [], result: 'Late records' });
    await setup.flush();
    expect(setup.captureCharFrame()).not.toContain('Old records');
    expect(setup.captureCharFrame()).not.toContain('Late records');

    terminal.setBackgroundTasks({ running: [], completed: [cancelled, failed] });
    await click('Selected job');
    await setup.flush();
    expect(terminal.selectedTaskId).toBeUndefined();
    expect(setup.captureCharFrame()).not.toContain('Execution Records');

    await click('Failed job');
    expect(terminal.selectedTaskId).toBe('failed');
    await click('Selected job');
    expect(terminal.selectedTaskId).toBe('failed');
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});
