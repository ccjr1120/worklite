import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { GROUP_AGENTS, type CoderAgentId, type SubAgentEngine } from '@worklite/contracts';
import { normalizePublicModelList } from '@worklite/model-gateway';
import { ENGINE_NAMES } from '../engines/engine.types';
import { AGENT_PACKAGE_DEFAULTS, mentionAgentTool } from './defaults';
import { chatGuideEntry, workliteGuideTool } from './chat-guide';

export type AgentPackageName = 'chat-agent' | CoderAgentId;

/** Built-in implementations a chat-agent/tools/<name>.json can bind through its "executor": { "builtin": "<id>" }. */
const CHAT_BUILTIN_TOOLS = [
  'read', 'investigate', 'write', 'find', 'grep',
  'bash', 'remember_memory', 'forget_memory',
] as const;
export type ChatBuiltinTool = (typeof CHAT_BUILTIN_TOOLS)[number];
/** Tools the runtime always mounts; they are not defined by the tools directory. */
const fixedChatTools = [workliteGuideTool, mentionAgentTool];
export type ChatToolName = ChatBuiltinTool | (typeof fixedChatTools)[number]['name'];

export function agentsRoot(): string {
  return process.env.WORKLITE_AGENTS_DIR?.trim() || join(homedir(), '.worklite', 'agents');
}

export function guideDataDirectory(): string {
  return join(dirname(agentsRoot()), 'guide');
}

export function agentPackageDirectory(name: AgentPackageName): string {
  return join(agentsRoot(), name === 'chat-agent' ? name : GROUP_AGENTS[name]);
}

/** Writes the bundled default files of a package that are missing; existing files are never replaced. */
export async function seedAgentPackage(name: AgentPackageName): Promise<string> {
  const directory = agentPackageDirectory(name);
  for (const [path, content] of Object.entries(AGENT_PACKAGE_DEFAULTS[name])) {
    const target = join(directory, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  return directory;
}

/** chat-agent/model.json contains a public model id or an ordered list of public model ids. */
export async function readChatModels({ required = true } = {}): Promise<string[]> {
  const file = join(agentPackageDirectory('chat-agent'), 'model.json');
  let value: { model?: unknown };
  try {
    value = JSON.parse(await readFile(file, 'utf8')) as { model?: unknown };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (!required) return [];
      throw new Error(`尚未配置 Chat 模型：在 ${file} 中写入 {"model": "<provider>/<model>"}。`);
    }
    throw error;
  }
  const raw = value?.model;
  if (typeof raw !== 'string' && !(Array.isArray(raw) && raw.every((model) => typeof model === 'string'))) {
    throw new Error(`${file} 中的 model 须为字符串或字符串数组。`);
  }
  const models = normalizePublicModelList(raw);
  if (!models.length) throw new Error(`${file} 中的 model 为空。`);
  return models;
}

/** prompts/*.md in name order, each trimmed, as fixed instruction sections. */
export async function readPrompts(directory: string, defaults?: AgentPackageName): Promise<string[]> {
  const source = packageSource(directory, defaults);
  const files = (await source.entries('prompts')).filter((name) => name.endsWith('.md'));
  const sections = await Promise.all(files.map(async (name) => (await source.read(`prompts/${name}`))?.trim()));
  return sections.filter((section): section is string => Boolean(section));
}

export type SkillEntry = { name: string; description: string; directory: string; file: string };

/** Each skills/<dir>/SKILL.md registers a name, its purpose and where its full instructions are. */
export async function scanSkills(directory: string): Promise<SkillEntry[]> {
  const root = join(directory, 'skills');
  const entries: SkillEntry[] = [];
  for (const name of (await list(root)).sort()) {
    const file = join(root, name, 'SKILL.md');
    if (!(await exists(file))) continue;
    const { data, body } = splitFrontmatter(await readFile(file, 'utf8'));
    const description = typeof data.description === 'string' ? data.description.trim()
      : body.split('\n').map((line) => line.trim()).find((line) => line && !line.startsWith('#')) ?? '';
    entries.push({ name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : name, description, directory: join(root, name), file });
  }
  return entries;
}

export async function readOpsBrowserSkill(directory: string): Promise<string> {
  return splitFrontmatter(await readFile(join(directory, 'skills/ego-browser/SKILL.md'), 'utf8')).body.trim();
}

export async function readChatSkills(directory: string, { includeGuide = true } = {}): Promise<SkillEntry[]> {
  const guide = chatGuideEntry(directory);
  const skills = (await scanSkills(directory)).filter(({ name }) => name !== guide.name);
  return includeGuide ? [guide, ...skills] : skills;
}

export type ToolFile = { name: string; description: string; inputSchema: Record<string, unknown> };
/** A mounted Chat tool and the built-in implementation that executes it. */
type ChatTool = ToolFile & { executor: ChatToolName };

/** tools/*.json each define one tool: name (the file name), description, inputSchema and executor.builtin. Fixed runtime tools are appended. */
export async function readChatTools(directory: string, defaults?: 'chat-agent'): Promise<ChatTool[]> {
  const source = packageSource(directory, defaults);
  const files = (await source.entries('tools')).filter((file) => file.endsWith('.json'));
  const tools = await Promise.all(files.map(async (file): Promise<ChatTool> => {
    const name = file.slice(0, -'.json'.length);
    const path = join(directory, 'tools', file);
    const value = JSON.parse((await source.read(`tools/${file}`))!) as (Partial<ToolFile> & { executor?: { builtin?: unknown } }) | null;
    if (value?.name !== name || typeof value.description !== 'string' || !isRecord(value.inputSchema)) {
      throw new Error(`Tool definition ${path} needs name ${name}, description and inputSchema.`);
    }
    const builtin = CHAT_BUILTIN_TOOLS.find((id) => id === value.executor?.builtin);
    if (!builtin) throw new Error(`Tool definition ${path} needs executor.builtin, one of ${CHAT_BUILTIN_TOOLS.join(', ')}.`);
    if (fixedChatTools.some((tool) => tool.name === name)) throw new Error(`Tool definition ${path} conflicts with the built-in ${name} tool.`);
    return { name, description: value.description, inputSchema: value.inputSchema, executor: builtin };
  }));
  return [...tools, ...fixedChatTools.map((tool) => ({ ...tool, executor: tool.name }))];
}

export type McpServerConfig =
  | { name: string; transport: 'http'; url: string; headers: Record<string, string> }
  | { name: string; transport: 'stdio'; command: string; args: string[]; env: Record<string, string> };

/** mcps.json: { "servers": { "<name>": { "url", "headers"? } | { "command", "args"?, "env"? } } } */
export async function readMcpConfig(directory: string): Promise<McpServerConfig[]> {
  const file = join(directory, 'mcps.json');
  if (!(await exists(file))) return [];
  const value = JSON.parse(await readFile(file, 'utf8')) as { servers?: unknown };
  if (!isRecord(value.servers)) throw new Error(`${file} needs a "servers" object.`);
  return Object.entries(value.servers).map(([name, server]) => {
    if (!isRecord(server)) throw new Error(`MCP server ${name} in ${file} must be an object.`);
    if (typeof server.url === 'string') return { name, transport: 'http' as const, url: server.url, headers: stringRecord(server.headers) };
    if (typeof server.command === 'string') {
      return { name, transport: 'stdio' as const, command: server.command, args: Array.isArray(server.args) ? server.args.map(String) : [], env: stringRecord(server.env) };
    }
    throw new Error(`MCP server ${name} in ${file} needs "url" or "command".`);
  });
}

export type SubAgentDefinition = {
  name: string;
  description: string;
  instructions: string;
  engine: SubAgentEngine;
  model: string | null;
  /** Skill names from the parent package's skills/ assigned to this sub-Agent. */
  skills: string[];
  /** Assigned tool categories: read, edit, write, bash. */
  tools: string[];
  directory: string;
};

/** subagents/<name>/AGENT.md: frontmatter (description, engine, model, skills, tools) and the role instructions. */
export async function readSubAgents(directory: string, defaults?: CoderAgentId): Promise<SubAgentDefinition[]> {
  const source = packageSource(directory, defaults);
  const agents: SubAgentDefinition[] = [];
  for (const name of await source.entries('subagents')) {
    const content = await source.read(`subagents/${name}/AGENT.md`).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
      throw error;
    });
    if (content === undefined) continue;
    const { data, body } = splitFrontmatter(content);
    const engine = data.engine === undefined || data.engine === 'native'
      ? 'native' : ENGINE_NAMES.find((name) => name === data.engine);
    if (!engine) throw new Error(`${join(directory, 'subagents', name, 'AGENT.md')} 的 engine 须为 native、codex 或 claude。`);
    agents.push({
      name,
      description: typeof data.description === 'string' ? data.description.trim() : '',
      instructions: body.trim(),
      engine,
      model: typeof data.model === 'string' && data.model.trim() ? data.model.trim() : null,
      skills: stringList(data.skills),
      tools: stringList(data.tools),
      directory: join(directory, 'subagents', name),
    });
  }
  return agents;
}

/** Read the same files a runtime loads, with optional bundled defaults for a read-only view. */
function packageSource(directory: string, defaults?: AgentPackageName) {
  const bundled = defaults ? AGENT_PACKAGE_DEFAULTS[defaults] : {};
  return {
    async entries(folder: string): Promise<string[]> {
      const prefix = `${folder}/`;
      const defaultEntries = Object.keys(bundled)
        .filter((file) => file.startsWith(prefix))
        .map((file) => file.slice(prefix.length).split('/')[0]);
      return [...new Set([...await list(join(directory, folder)), ...defaultEntries])].sort();
    },
    async read(path: string): Promise<string | undefined> {
      try {
        return await readFile(join(directory, path), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return bundled[path];
        throw error;
      }
    },
  };
}

function splitFrontmatter(content: string): { data: Record<string, unknown>; body: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { data: {}, body: content };
  const data = parseYaml(match[1]) as unknown;
  return { data: isRecord(data) ? data : {}, body: content.slice(match[0].length) };
}

async function list(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true })).filter((entry) => !entry.name.startsWith('.')).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> {
  return isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)])) : {};
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item).trim()).filter(Boolean) : [];
}
