/* @vitest-environment node */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readSubAgents, scanSkills } from '../agent-packages/agent-packages';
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
    write('agents/代码助手/subagents/im-codex/AGENT.md', '---\nengine: codex\nmodel: provider/child\ntools: [read]\nskills: [verify]\n---\nCodex instructions.'),
    write('agents/代码助手/subagents/im-cc/AGENT.md', '---\nengine: claude\ntools: [read]\n---\nClaude instructions.'),
    write('agents/代码助手/skills/verify/SKILL.md', '---\nname: verify\n---\nVerify the change.'),
    write('project/child/README.md', 'Project fixture'),
    write('task/requirement.md', 'Dispatch both children'),
  ]);
  const workingDirectory = join(directory, 'project', 'child');
  const taskDirectory = join(directory, 'task');
  const codex = new CodexEngine({} as never);
  const claude = new ClaudeEngine({} as never);
  const engines = new EnginesService(codex, claude);
  const subAgents = new SubAgentsService(new GatewayService(), engines);
  const packageDirectory = join(directory, 'agents', '代码助手');
  const agents = await subAgents.register(packageDirectory, await scanSkills(packageDirectory));
  const signal = new AbortController().signal;
  const onProgress = vi.fn(async () => {});
  const onQuestion = vi.fn(async () => 'Continue');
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
    await request.onActivity?.({ phase: 'message', text: `${request.engine} update` });
    const report = `${request.engine} child report`;
    if (request.engine === 'codex') await request.onActivity?.({ phase: 'message', text: report });
    return report;
  };
  const codexRun = vi.spyOn(codex, 'run').mockImplementation(async (request, skills) => {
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

  const task = {
    goal: 'Check the fixture', constraints: 'Keep the project intact', workingDirectory,
    parentTask: { agent: 'coder' as const, id: 'task', conversationId: 'conversation', directory: taskDirectory },
    onProgress, onQuestion,
  };
  expect(await agents.get('im-codex')!.run(task, { signal })).toBe('codex child report');
  expect(await agents.get('im-cc')!.run(task, { signal })).toBe('claude child report');
  expect(codexRun).toHaveBeenCalledOnce();
  expect(claudeRun).toHaveBeenCalledOnce();
  expect(onProgress.mock.calls).toEqual([['fixture-tool'], ['fixture-tool']]);
  expect(onQuestion.mock.calls).toEqual([['Continue?', ['Continue']]]);
  const log = await readFile(join(taskDirectory, 'activity.jsonl'), 'utf8');
  const entries = log.trim().split('\n').map((line) => JSON.parse(line));
  expect(entries.filter((entry) => entry.tool === 'fixture-tool' && entry.status === 'running')).toMatchObject([
    { id: 'codex-tool', input: 'codex input' }, { id: 'claude-tool', input: 'claude input' },
  ]);
  expect(entries.filter((entry) => entry.kind === 'message')).toMatchObject([
    { text: 'codex update' }, { text: 'codex child report' },
    { text: 'claude update' }, { text: 'claude child report' },
  ]);
  expect(entries.filter((entry) => entry.tool === 'fixture-tool' && entry.status !== 'running')).toMatchObject([
    { id: 'codex-tool', input: 'codex input', output: 'codex output', isError: false },
    { id: 'claude-tool', input: 'claude input', output: 'claude output', isError: false },
  ]);
  expect(entries.filter((entry) => entry.tool === 'read' && entry.status !== 'running')).toMatchObject([
    { input: JSON.stringify({ path: join(workingDirectory, 'README.md') }) },
    { input: JSON.stringify({ path: join(workingDirectory, 'README.md') }) },
  ]);
});

it('rejects an unknown sub-agent engine in its configuration file', async () => {
  await write('agents/代码助手/subagents/invalid/AGENT.md', '---\nengine: unknown\n---\nRole instructions.');
  await expect(readSubAgents(join(directory, 'agents', '代码助手'))).rejects.toThrow('AGENT.md 的 engine 须为 native、codex 或 claude');
});
