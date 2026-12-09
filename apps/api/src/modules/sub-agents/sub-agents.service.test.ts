/* @vitest-environment node */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createDb, initializeDatabase } from '@worklite/db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RunTrace } from '../../infrastructure/run-recorder';
import { readSubAgents, scanSkills } from '../agent-packages/agent-packages';
import { ConversationsService } from '../chat/conversations.service';
import { DbRunRecorder } from '../chat/run-recorder.service';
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
  ]);
  const workingDirectory = join(directory, 'project', 'child');
  const codex = new CodexEngine({} as never);
  const claude = new ClaudeEngine({} as never);
  const engines = new EnginesService(codex, claude);
  const subAgents = new SubAgentsService(new GatewayService(), engines);
  const packageDirectory = join(directory, 'agents', '代码助手');
  const agents = await subAgents.register(packageDirectory, await scanSkills(packageDirectory));
  const signal = new AbortController().signal;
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
    await request.onActivity?.({ phase: 'tool-started', itemId: 'native-1', tool: 'Read', input: 'README.md' });
    await request.onActivity?.({ phase: 'tool-completed', itemId: 'native-1', tool: 'Read', status: 'completed', output: 'Project fixture' });
    return `${request.engine} child report`;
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
    expect(request.onQuestion).toBeUndefined();
    return runChild(request);
  });

  const db = createDb(':memory:');
  await initializeDatabase(db);
  const conversations = new ConversationsService(db);
  const recorder = new DbRunRecorder(db, conversations);
  const { id: conversationId } = conversations.create('web');
  const trigger = conversations.append(conversationId, 'user', 'input', { text: 'go', mentions: ['coder'] });
  recorder.startRun({ id: 'run_1', conversationId, agent: 'coder', triggerMessageId: trigger.id });
  const parent = new RunTrace(recorder, 'run_1');
  parent.toolStarted('call-codex', 'run_sub_agent', { agent: 'im-codex' });
  parent.toolStarted('call-claude', 'run_sub_agent', { agent: 'im-cc' });
  const task = (call: string) => ({
    goal: 'Check the fixture', constraints: 'Keep the project intact', workingDirectory,
    parentTask: { agent: 'coder' as const, conversationId: 'conversation' }, trace: parent.child(call),
  });
  expect(await agents.get('im-codex')!.run(task('call-codex'), { signal })).toBe('codex child report');
  expect(await agents.get('im-cc')!.run(task('call-claude'), { signal })).toBe('claude child report');
  // Engine tool uses are recorded from the engine's own activity; the MCP read above adds no second step.
  const { steps } = recorder.getRun(conversationId, 'run_1');
  const [codexStep, claudeStep] = steps.filter(({ kind }) => kind === 'sub_agent');
  expect([codexStep.name, claudeStep.name]).toEqual(['im-codex', 'im-cc']);
  expect(steps.filter(({ parentStepId }) => parentStepId)).toMatchObject([
    { parentStepId: codexStep.id, name: 'Read', status: 'completed', input: 'README.md', output: 'Project fixture' },
    { parentStepId: claudeStep.id, name: 'Read', status: 'completed', input: 'README.md', output: 'Project fixture' },
  ]);
  db.$client.close();
  expect(codexRun).toHaveBeenCalledOnce();
  expect(claudeRun).toHaveBeenCalledOnce();
});

it('rejects an unknown sub-agent engine in its configuration file', async () => {
  await write('agents/代码助手/subagents/invalid/AGENT.md', '---\nengine: unknown\n---\nRole instructions.');
  await expect(readSubAgents(join(directory, 'agents', '代码助手'))).rejects.toThrow('AGENT.md 的 engine 须为 native、codex 或 claude');
});
