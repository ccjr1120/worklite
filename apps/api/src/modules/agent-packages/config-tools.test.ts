/* @vitest-environment node */

import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findConfigFile as find, reserveConfigWrite, unifiedDiff, writeConfigFile as write } from './config-tools';

let directory: string;
let agents: string;
const writeConfigFile = (input: Record<string, unknown>) => write(input, agents);
const findConfigFile = (input: Record<string, unknown>) => find(input, agents);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'worklite-config-tools-'));
  agents = join(directory, 'agents');
  await mkdir(agents, { recursive: true });
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('writeConfigFile', () => {
  it('writes a whitelisted file, backs up the original and returns a unified diff', async () => {
    const folder = join(agents, 'chat-agent');
    const file = join(folder, 'settings.json');
    await mkdir(folder, { recursive: true });
    await writeFile(file, '{\n  "a": 1\n}\n');

    const result = await writeConfigFile({ path: 'chat-agent/settings.json', content: '{\n  "a": 2\n}\n' });

    expect(result.path).toBe(file);
    expect(result.backupPath).toMatch(/settings\.json\.bak\.\d{8}-\d{6}$/);
    expect(await readFile(result.backupPath!, 'utf8')).toBe('{\n  "a": 1\n}\n');
    expect(await readFile(file, 'utf8')).toBe('{\n  "a": 2\n}\n');
    expect(result.diff).toContain('@@');
    expect(result.diff).toContain('-  "a": 1');
    expect(result.diff).toContain('+  "a": 2');
  });

  it('creates a new whitelisted file without a backup', async () => {
    const result = await writeConfigFile({ path: 'chat-agent/new.md', content: '# 新配置\n' });

    expect(result.path).toBe(join(agents, 'chat-agent', 'new.md'));
    expect(result.backupPath).toBeNull();
    expect(await readFile(result.path, 'utf8')).toBe('# 新配置\n');
    expect(result.diff).toContain('+# 新配置');
  });

  it('rejects paths outside the agents whitelist, traversal and disallowed extensions', async () => {
    await expect(writeConfigFile({ path: join(directory, 'outside.json'), content: '{}' })).rejects.toThrow(/不在/);
    await expect(writeConfigFile({ path: '../outside.json', content: '{}' })).rejects.toThrow(/不在/);
    await expect(writeConfigFile({ path: 'chat-agent/config.ini.tmp', content: 'x' })).rejects.toThrow(/扩展名/);
  });

  it('rejects symlink files and symlinked directories that escape the agents root', async () => {
    const outsideFile = join(directory, 'outside.json');
    await writeFile(outsideFile, '{}');
    await symlink(outsideFile, join(agents, 'linked.json'));
    await expect(writeConfigFile({ path: 'linked.json', content: '{}' })).rejects.toThrow(/符号链接/);

    const outsideDirectory = join(directory, 'outside-directory');
    await mkdir(outsideDirectory);
    await symlink(outsideDirectory, join(agents, 'linked-directory'));
    await expect(writeConfigFile({ path: 'linked-directory/new.json', content: '{}' })).rejects.toThrow(/目录/);
  });

  it('rejects work directories, embedded repositories, and hard-linked files', async () => {
    const task = join(agents, 'chat-agent', 'bg-tasks');
    const project = join(agents, 'repo');
    await mkdir(task, { recursive: true });
    await mkdir(join(project, '.git'), { recursive: true });
    await writeFile(join(project, 'README.md'), 'Original project');
    const external = join(directory, 'outside.json');
    await writeFile(external, '{}');
    await link(external, join(agents, 'linked.json'));

    await expect(writeConfigFile({ path: 'chat-agent/bg-tasks/task.md', content: 'change' })).rejects.toThrow('配置目录');
    await expect(writeConfigFile({ path: 'repo/README.md', content: 'change' })).rejects.toThrow('代码工程');
    await expect(writeConfigFile({ path: 'linked.json', content: '{"changed":true}' })).rejects.toThrow('硬链接');
    expect(await readFile(join(project, 'README.md'), 'utf8')).toBe('Original project');
    expect(await readFile(external, 'utf8')).toBe('{}');
    await expect(findConfigFile({ directory: 'chat-agent/bg-tasks', name: '*' })).rejects.toThrow('配置目录');
  });

  it('keeps the original file if input is unchanged and does not create another backup', async () => {
    const file = join(agents, 'model.json');
    await writeFile(file, '{}');
    await expect(writeConfigFile({ path: 'model.json', content: '{}' })).resolves.toEqual({ path: file, backupPath: null, diff: '' });
    expect(await readdir(agents)).toEqual(['model.json']);
  });

  it('enforces one write per conversation turn at the executor counter', () => {
    const turn = { fileWrites: 0 };
    reserveConfigWrite(turn);
    expect(turn.fileWrites).toBe(1);
    expect(() => reserveConfigWrite(turn)).toThrow(/每轮最多一次/);
    expect(turn.fileWrites).toBe(1);
  });
});

describe('findConfigFile', () => {
  it('finds files by name and content without modifying anything', async () => {
    const folder = join(agents, 'chat-agent');
    await mkdir(folder, { recursive: true });
    await mkdir(join(agents, 'node_modules'), { recursive: true });
    await writeFile(join(folder, 'model.json'), '{\n  "model": "provider/chat"\n}\n');
    await writeFile(join(folder, 'notes.md'), 'hello\nprovider/chat\n');
    await writeFile(join(folder, 'ignored.log'), 'provider/chat\n');
    await writeFile(join(folder, 'large.txt'), `provider/chat\n${'x'.repeat(1024 * 1024 + 32)}`);
    await writeFile(join(agents, 'node_modules', 'skip.json'), '{"model":"provider/chat"}');

    const before = await readFile(join(folder, 'model.json'), 'utf8');
    const beforeEntries = (await readdir(folder)).sort();

    const byName = await findConfigFile({ name: 'model*' });
    expect(byName.map(({ path }) => path)).toEqual([join(folder, 'model.json')]);

    const byContent = await findConfigFile({ content: 'provider/chat' });
    expect(byContent.map(({ path }) => path).sort()).toEqual([join(folder, 'model.json'), join(folder, 'notes.md')].sort());
    expect(byContent.find(({ path }) => path === join(folder, 'notes.md'))?.matches).toEqual([
      { line: 2, text: 'provider/chat' },
    ]);

    const limited = await findConfigFile({ content: 'provider/chat', maxResults: 1 });
    expect(limited).toHaveLength(1);

    expect(await readFile(join(folder, 'model.json'), 'utf8')).toBe(before);
    expect((await readdir(folder)).sort()).toEqual(beforeEntries);
  });

  it('requires a name or content keyword and rejects directories outside the agents root', async () => {
    await expect(findConfigFile({})).rejects.toThrow(/至少提供一个/);
    await expect(findConfigFile({ content: 'x', directory: '..' })).rejects.toThrow(/不在/);
  });
});

describe('unifiedDiff', () => {
  it('returns an empty string for unchanged content and context around changes', () => {
    expect(unifiedDiff('a\nb\n', 'a\nb\n')).toBe('');
    const diff = unifiedDiff('a\nb\nc\n', 'a\nB\nc\n');
    expect(diff).toContain('-b');
    expect(diff).toContain('+B');
    expect(diff).toContain(' a');
    expect(diff).toContain(' c');
  });
});
