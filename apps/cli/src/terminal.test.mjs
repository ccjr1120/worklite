import { test, expect } from 'bun:test';
import { createTestRenderer } from '@opentui/core/testing';
import { OpenTuiTerminal } from './terminal.mjs';

test('renders typed messages, the latest progress and question choices', async () => {
  const setup = await createTestRenderer({ width: 110, height: 28 });
  const terminal = new OpenTuiTerminal(setup.renderer);
  try {
    terminal.start();
    terminal.message('Read **README.md**.');
    terminal.progress('task', 'Inspect project · running · Listing files');
    terminal.progress('task', 'Inspect project · running · Reading README');
    terminal.setQuestion({ options: ['Continue', 'Stop'] });
    await setup.flush();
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
