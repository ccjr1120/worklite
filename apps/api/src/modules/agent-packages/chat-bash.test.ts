/* @vitest-environment node */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readChatTools } from './agent-packages';
import { AGENT_PACKAGE_DEFAULTS } from './defaults';
import { runBash } from './file-tools';

let directory: string;
beforeEach(async () => { directory = await realpath(await mkdtemp(join(tmpdir(), 'worklite-chat-bash-'))); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

describe('Chat bash tool', () => {
  it('is loaded from tools/bash.json and seeded by default', async () => {
    expect(AGENT_PACKAGE_DEFAULTS['chat-agent']['tools/bash.json']).toContain('"name": "bash"');
    const tools = await readChatTools(directory, 'chat-agent');
    expect(tools.map(({ name }) => name)).toContain('bash');
  });

  it('runs any command in the default or requested directory without confirmation', async () => {
    expect(await runBash({ command: 'pwd; echo err 1>&2; exit 3' }, undefined, directory))
      .toEqual({ exitCode: 3, output: `${directory}\nerr\n` });
    expect(await runBash({ command: 'pwd', cwd: '/' }, undefined, directory)).toEqual({ exitCode: 0, output: '/\n' });
  });

  it("rejects a missing command", async () => {
    await expect(runBash({}, undefined, directory)).rejects.toThrow("command");
  });
});
