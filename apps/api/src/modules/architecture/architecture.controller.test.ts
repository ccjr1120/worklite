/* @vitest-environment node */
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ArchitectureController } from './architecture.controller';

let directory: string;
const architecture = new ArchitectureController();

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'worklite-architecture-'));
  vi.stubEnv('WORKLITE_AGENTS_DIR', directory);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function configFile(path: string, content: string): Promise<void> {
  const file = join(directory, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}

it('shows bundled definitions in an empty directory without writing files', async () => {
  const view = await architecture.configuration();
  expect(view.agents.map(({ id, name }) => [id, name])).toEqual([['chat-agent', 'Chat'], ['coder', 'coder']]);
  const chat = view.agents.find(agent => agent.id === 'chat-agent')!;
  const coder = view.agents.find(agent => agent.id === 'coder')!;
  expect(chat.directory).toBe(join(directory, 'chat-agent'));
  expect(chat.skills).toEqual([{ name: 'worklite-guide', description: expect.stringContaining('WorkLite') }]);
  expect(chat.tools.find(({ name }) => name === 'run_bg_task')?.parameters).toContainEqual({
    name: 'mode', type: 'string', required: true, description: expect.stringContaining('call_back'),
  });
  expect(chat.tools.find(({ name }) => name === 'read_worklite_guide')?.parameters).toContainEqual({
    name: 'topic', type: 'string', required: true, description: expect.stringContaining('remote_access'),
  });
  expect(chat.models).toEqual([]);
  expect(coder).toMatchObject({ engine: 'codex', model: null, subAgents: [{ name: 'investigator', engine: 'native', tools: ['read'] }] });
  expect(await readdir(directory)).toEqual([]);
});

it('reads local Agent config and re-reads changes without returning MCP connection secrets', async () => {
  await Promise.all([
    configFile('chat-agent/prompts/00-identity.md', '本地 Chat 指令'),
    configFile('chat-agent/model.json', JSON.stringify({ model: ['provider/fast', 'provider/fallback'] })),
    configFile('chat-agent/tools/read.json', JSON.stringify({
      name: 'read', description: '读取项目说明',
      inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string', description: '绝对路径' } } },
    })),
    configFile('chat-agent/tools/unknown.json', JSON.stringify({ name: 'unknown', description: '无执行器', inputSchema: {} })),
    configFile('chat-agent/tools/bash.json', 'retired definition'),
    configFile('chat-agent/mcps.json', JSON.stringify({
      servers: { docs: { url: 'https://example.test', headers: { Authorization: 'secret-value' } } },
    })),
    configFile('coder/engine.json', JSON.stringify({ engine: 'claude', model: 'provider/coder' })),
    configFile('coder/skills/review/SKILL.md', '---\nname: review\ndescription: 审查变更\n---\n审查指令'),
    configFile('coder/subagents/investigator/AGENT.md', '---\ndescription: 调查实现\nengine: codex\nmodel: provider/review\nskills: [review, absent]\ntools: [read, unknown]\n---\n本地子 Agent 指令'),
  ]);

  const view = await architecture.configuration();
  const chat = view.agents.find(agent => agent.id === 'chat-agent')!;
  const coder = view.agents.find(agent => agent.id === 'coder')!;
  expect(chat.prompts).toEqual(['本地 Chat 指令']);
  expect(chat.models).toEqual(['provider/fast', 'provider/fallback']);
  expect(chat.tools.map(({ name }) => name)).toEqual(['read', 'read_background_progress', 'read_worklite_guide', 'run_bg_task']);
  expect(chat.tools.find(({ name }) => name === 'read')).toEqual({
    name: 'read', description: '读取项目说明',
    parameters: [{ name: 'path', type: 'string', description: '绝对路径', required: true }],
  });
  expect(chat.mcpServers).toEqual([{ name: 'docs', transport: 'http' }]);
  expect(coder).toMatchObject({
    engine: 'claude', model: 'provider/coder',
    subAgents: [{
      name: 'investigator', description: '调查实现', engine: 'codex', model: 'provider/review',
      instructions: '本地子 Agent 指令', skills: [{ name: 'review', description: '审查变更' }], tools: ['read'],
    }],
  });

  await configFile('coder/subagents/reviewer/AGENT.md', '你负责审查。');
  const updated = await architecture.configuration();
  expect(updated.agents.find(agent => agent.id === 'coder')?.subAgents.map(({ name }) => name)).toEqual(['investigator', 'reviewer']);
  await rm(join(directory, 'coder/subagents/reviewer'), { recursive: true });
  const afterRemoval = await architecture.configuration();
  expect(afterRemoval.agents.find(agent => agent.id === 'coder')?.subAgents.map(({ name }) => name)).toEqual(['investigator']);
});
