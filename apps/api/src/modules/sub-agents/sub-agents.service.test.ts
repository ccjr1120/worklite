/* @vitest-environment node */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readSubAgents } from '../agent-packages/agent-packages';
import { CoderService } from '../coder/coder.service';
import { ClaudeEngine } from '../engines/claude-engine';
import { CodexEngine } from '../engines/codex-engine';
import type { EngineMcpServer, EngineRequest } from '../engines/engine.types';
import { EnginesService } from '../engines/engines.service';
import { GatewayService } from '../model-providers/gateway.service';
import { SubAgentsService } from './sub-agents.service';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'worklite-sub-agent-engines-'));
  vi.stubEnv('WORKLITE_AGENTS_DIR', join(directory, 'agents'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function write(relativePath: string, contents: string): Promise<void> {
  const file = join(directory, relativePath);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
}

async function withTools(server: EngineMcpServer, run: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ name: 'sub-agent-test', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.endpoint), {
      requestInit: { headers: { Authorization: `Bearer ${server.authToken}` } },
    }));
    await run(client);
  } finally {
    await client.close();
  }
}

it('delegates to the configured Codex and Claude adapters with independent sessions', async () => {
  await Promise.all([
    write('agents/coder/engine.json', '{"engine":"codex","model":"provider/parent"}'),
    write('agents/coder/subagents/im-codex/AGENT.md', '---\nengine: codex\nmodel: provider/child\ntools: [read]\nskills: [verify]\n---\nCodex instructions.'),
    write('agents/coder/subagents/im-cc/AGENT.md', '---\nengine: claude\ntools: [read]\n---\nClaude instructions.'),
    write('agents/coder/skills/verify/SKILL.md', '---\nname: verify\n---\nVerify the change.'),
    write('project/child/README.md', 'Project fixture'),
    write('task/requirement.md', 'Dispatch both children'),
  ]);
  const workingDirectory = join(directory, 'project', 'child');
  const taskDirectory = join(directory, 'task');
  const codex = new CodexEngine({} as never);
  const claude = new ClaudeEngine({} as never);
  const engines = new EnginesService(codex, claude);
  const coder = new CoderService(engines, new SubAgentsService(new GatewayService(), engines));
  const signal = new AbortController().signal;
  const observer = {
    onEngine: vi.fn(async () => {}),
    onSession: vi.fn(async () => {}),
    onProgress: vi.fn(async () => {}),
    onReport: vi.fn(async () => {}),
    onQuestion: vi.fn(async () => 'Continue'),
  };
  const runChild = async (request: EngineRequest) => {
    expect(request.resumeId).toBeUndefined();
    expect(request.signal).toBe(signal);
    expect(request.workingDirectory).toBe(workingDirectory);
    expect(request.correlation).toEqual({ surface: 'coder', conversationId: 'conversation' });
    expect(request.input).toBe('目标：Check the fixture\n约束：Keep the project intact');
    expect(await request.checkToolUse({ tool: 'fileChange', paths: ['README.md'], input: {} })).toBeUndefined();
    expect(await request.checkToolUse({ tool: 'fileChange', paths: ['../outside.md'], input: {} })).toContain('不在任务工作目录');
    await request.onSession(`${request.engine}-child-session`);
    await withTools(request.mcpServers[0], async (client) => {
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(['read']);
      const read = await client.callTool({ name: 'read', arguments: { path: join(workingDirectory, 'README.md') } });
      expect(read.content).toEqual([{ type: 'text', text: expect.stringContaining('Project fixture') }]);
    });
    const tool = { itemId: `${request.engine}-tool`, tool: 'fixture-tool' };
    await request.onActivity?.({ ...tool, phase: 'tool-started', input: `${request.engine} input` });
    await request.onActivity?.({ ...tool, phase: 'tool-completed', status: 'completed', output: `${request.engine} output` });
    return `${request.engine} child report`;
  };
  const codexRun = vi.spyOn(codex, 'run').mockImplementation(async (request, skills) => {
    if (request.resumeId === 'parent-session') {
      expect(request.model).toBe('provider/parent');
      await request.onSession('parent-session');
      await withTools(request.mcpServers[0], async (client) => {
        for (const [agent, engine] of [['im-codex', 'codex'], ['im-cc', 'claude']]) {
          const result = await client.callTool({
            name: 'run_sub_agent',
            arguments: { agent, goal: 'Check the fixture', constraints: 'Keep the project intact', workingDirectory },
          });
          expect(result.content).toEqual([{ type: 'text', text: `${engine} child report` }]);
        }
      });
      return 'Both children completed.';
    }
    expect(request.model).toBe('provider/child');
    expect(request.instructions).toContain('Codex instructions.');
    expect(await readFile(join(skills!.root, 'verify', 'SKILL.md'), 'utf8')).toContain('Verify the change.');
    return runChild(request);
  });
  const claudeRun = vi.spyOn(claude, 'run').mockImplementation(async (request) => {
    expect(request.model).toBeNull();
    expect(request.instructions).toContain('Claude instructions.');
    expect(await request.onQuestion?.('Continue?', ['Continue'])).toBe('Continue');
    return runChild(request);
  });

  const report = await coder.run({
    id: 'task', conversationId: 'conversation', directory: taskDirectory, title: 'Delegate',
    requirement: 'Dispatch both children', constraints: '', workingDirectory: join(directory, 'project'),
    engineSessionId: 'parent-session',
  }, observer, signal);

  expect(report.summary).toBe('Both children completed.');
  expect(codexRun).toHaveBeenCalledTimes(2);
  expect(claudeRun).toHaveBeenCalledTimes(1);
  expect(observer.onEngine.mock.calls).toEqual([['codex']]);
  expect(observer.onSession.mock.calls).toEqual([['parent-session']]);
  expect(observer.onProgress.mock.calls).toEqual([['im-codex：fixture-tool'], ['im-cc：fixture-tool']]);
  expect(observer.onQuestion.mock.calls).toEqual([['Continue?', ['Continue']]]);
  const log = await readFile(join(taskDirectory, 'activity.jsonl'), 'utf8');
  const entries = log.trim().split('\n').map((line) => JSON.parse(line));
  expect(entries.filter((entry) => entry.tool === 'fixture-tool')).toMatchObject([
    { id: 'codex-tool', input: 'codex input', output: 'codex output', isError: false },
    { id: 'claude-tool', input: 'claude input', output: 'claude output', isError: false },
  ]);
  expect(entries.filter((entry) => entry.tool === 'read')).toMatchObject([
    { input: JSON.stringify({ path: join(workingDirectory, 'README.md') }) },
    { input: JSON.stringify({ path: join(workingDirectory, 'README.md') }) },
  ]);
});

it('rejects an unknown sub-agent engine in its configuration file', async () => {
  await write('agents/coder/subagents/invalid/AGENT.md', '---\nengine: unknown\n---\nRole instructions.');
  await expect(readSubAgents(join(directory, 'agents', 'coder'))).rejects.toThrow('AGENT.md 的 engine 须为 native、codex 或 claude');
});
