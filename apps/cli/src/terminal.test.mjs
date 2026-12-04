import { test, expect } from 'bun:test';
import { createTestRenderer } from '@opentui/core/testing';
import { OpenTuiTerminal } from './terminal.mjs';

test('renders typed messages, the latest progress and question choices', async () => {
  const setup = await createTestRenderer({ width: 110, height: 28 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  try {
    terminal.start();
    terminal.message('> Read the repo', 'input');
    terminal.message('Read **README.md**.');
    terminal.progress('task', 'Inspect project · running · Listing files');
    terminal.progress('task', 'Inspect project · running · Reading README');
    terminal.setQuestion({ options: ['Continue', 'Stop'] });
    await setup.flush();
    expect(setup.captureCharFrame()).toContain('› Read the repo');
    expect(setup.captureCharFrame()).toContain('• Read README.md.');
    expect(terminal.rows.size).toBe(1);
    expect(terminal.rows.get('task').plainText).toContain('Reading README');
    expect(terminal.menu.options.map(({ name }) => name)).toEqual(['Continue', 'Stop']);
    terminal.reset();
    expect(terminal.rows.size).toBe(0);
    expect(terminal.menu.visible).toBe(false);
  } finally {
    terminal.close();
    await terminal.whenClosed;
  }
});

test('shows per-conversation usage and keeps token totals visible on a narrow terminal', async () => {
  const setup = await createTestRenderer({ width: 100, height: 24 });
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
