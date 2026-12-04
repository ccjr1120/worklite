import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { normalizePublicModelList } from '@worklite/model-gateway';
import { AGENT_PACKAGE_DEFAULTS } from './defaults';

export type AgentPackageName = 'chat-agent' | 'coder';

export function agentsRoot(): string {
  return process.env.WORKLITE_AGENTS_DIR?.trim() || join(homedir(), '.worklite', 'agents');
}

export function agentPackageDirectory(name: AgentPackageName): string {
  return join(agentsRoot(), name);
}

/** Writes the bundled default files of a package that are missing; existing files are never replaced. */
export async function seedAgentPackage(name: AgentPackageName): Promise<string> {
  const directory = agentPackageDirectory(name);
  for (const [path, content] of Object.entries(AGENT_PACKAGE_DEFAULTS[name])) {
    const target = join(directory, path);
    if (await exists(target)) continue;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return directory;
}

/** chat-agent/model.json contains a public model id or an ordered list of public model ids. */
export async function readChatModels(): Promise<string[]> {
  const file = join(agentPackageDirectory('chat-agent'), 'model.json');
  let value: { model?: unknown };
  try {
    value = JSON.parse(await readFile(file, 'utf8')) as { model?: unknown };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`尚未配置 Chat 模型：在 ${file} 中写入 {"model": "<provider>/<model>"}。`);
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
export async function readPrompts(directory: string): Promise<string[]> {
  const files = (await list(join(directory, 'prompts'))).filter((name) => name.endsWith('.md')).sort();
  const sections = await Promise.all(files.map(async (name) => (await readFile(join(directory, 'prompts', name), 'utf8')).trim()));
  return sections.filter(Boolean);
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

export type ToolFile = { name: string; description: string; inputSchema: Record<string, unknown> };

/** tools/*.json: the parameter description of each tool, bound to its executor by name. */
export async function readToolFiles(directory: string): Promise<ToolFile[]> {
  const root = join(directory, 'tools');
  const files = (await list(root)).filter((name) => name.endsWith('.json')).sort();
  return Promise.all(files.map(async (name) => {
    const value = JSON.parse(await readFile(join(root, name), 'utf8')) as Partial<ToolFile>;
    if (typeof value.name !== 'string' || !value.name.trim() || typeof value.description !== 'string' || !isRecord(value.inputSchema)) {
      throw new Error(`Tool definition ${join(root, name)} needs name, description and inputSchema.`);
    }
    return { name: value.name.trim(), description: value.description, inputSchema: value.inputSchema };
  }));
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
  model: string | null;
  /** Skill names from the coder package's skills/ assigned to this sub-Agent. */
  skills: string[];
  /** Assigned tool categories: read, edit, write, bash. */
  tools: string[];
  directory: string;
};

/** subagents/<name>/AGENT.md: frontmatter (description, model, skills, tools) and the role instructions. */
export async function readSubAgents(directory: string): Promise<SubAgentDefinition[]> {
  const root = join(directory, 'subagents');
  const agents: SubAgentDefinition[] = [];
  for (const name of (await list(root)).sort()) {
    const file = join(root, name, 'AGENT.md');
    if (!(await exists(file))) continue;
    const { data, body } = splitFrontmatter(await readFile(file, 'utf8'));
    agents.push({
      name,
      description: typeof data.description === 'string' ? data.description.trim() : '',
      instructions: body.trim(),
      model: typeof data.model === 'string' && data.model.trim() ? data.model.trim() : null,
      skills: stringList(data.skills),
      tools: stringList(data.tools),
      directory: join(root, name),
    });
  }
  return agents;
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
