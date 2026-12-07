import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import type { ToolFile } from './agent-packages';

export const findProjectsTool = {
  name: 'find_projects',
  description: '只读搜索 WorkLite 主机用户主目录中的项目，返回相关项目的绝对路径。按项目目录名和文本关键词匹配；只有目录名时可以指定 match: name。派发项目任务前先用它定位用户提到的项目。',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '项目目录名、项目名或文本关键词。' },
      match: { type: 'string', enum: ['both', 'name', 'content'], description: '默认同时搜索目录名和文件内容。' },
    },
    required: ['query'],
    additionalProperties: false,
  },
} as const satisfies ToolFile;

const SKIP_DIRECTORIES = new Set([
  'library', 'applications', 'node_modules', 'vendor', 'venv', 'dist', 'build',
  'target', 'out', 'coverage', 'cache', 'caches', '__pycache__',
]);
const PROJECT_MARKERS = new Set([
  '.git', 'package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml',
  'build.gradle', 'build.gradle.kts', 'Gemfile', 'composer.json',
]);
const TEXT_EXTENSIONS = new Set([
  '.md', '.txt', '.json', '.toml', '.yaml', '.yml', '.ts', '.tsx', '.js', '.jsx',
  '.mjs', '.py', '.go', '.rs', '.java', '.kt', '.swift', '.rb', '.php', '.html',
  '.css', '.sql', '.xml', '.c', '.h', '.cpp', '.cs', '.sh',
]);
const SEARCH_DIRECTORIES = 6000;
const SEARCH_TIMEOUT_MS = 8_000;
const MAX_PROJECTS = 10;
const MAX_FILE_BYTES = 128 * 1024;
const FILES_PER_PROJECT = 80;

type Project = { path: string; files: string[] };
type ProjectMatch = { path: string; match: 'name' | 'content' };

export async function findProjects(input: Record<string, unknown>, signal?: AbortSignal, home = homedir()): Promise<ProjectMatch[]> {
  const query = typeof input.query === 'string' ? input.query.trim().normalize('NFKC').toLowerCase() : '';
  if (!query) throw new Error('query 须为非空字符串。');
  const mode = input.match === undefined ? 'both' : input.match;
  if (mode !== 'both' && mode !== 'name' && mode !== 'content') throw new Error('match 须为 both、name 或 content。');
  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  const canSearch = () => {
    signal?.throwIfAborted();
    return Date.now() < deadline;
  };
  const homePath = resolve(home);
  const directories = [homePath];
  const projects: Project[] = [];
  for (let index = 0; index < directories.length && index < SEARCH_DIRECTORIES && canSearch(); index++) {
    const path = directories[index];
    const entries = await readEntries(path);
    const isProject = path !== homePath && entries.some(({ name }) => PROJECT_MARKERS.has(name) || name.endsWith('.xcodeproj'));
    if (isProject) {
      const files = entries.filter((entry) => entry.isFile() && (PROJECT_MARKERS.has(entry.name) || /^readme(?:\.|$)/i.test(entry.name)));
      projects.push({ path, files: files.map(({ name }) => join(path, name)) });
    } else {
      for (const entry of entries) {
        if (entry.isDirectory() && !skipDirectory(entry.name)) directories.push(join(path, entry.name));
      }
    }
  }
  const nameMatches = mode === 'content' ? [] : projects
    .map(({ path }) => ({ path, match: 'name' as const, score: nameScore(basename(path), query) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const results: ProjectMatch[] = nameMatches.slice(0, MAX_PROJECTS).map(({ path, match }) => ({ path, match }));
  if (mode === 'name' || results.length >= MAX_PROJECTS) return results;
  const matched = new Set(results.map(({ path }) => path));
  for (const project of projects) {
    if (results.length >= MAX_PROJECTS || !canSearch()) return results;
    if (!matched.has(project.path) && await filesMatch(project.files, query, canSearch)) {
      results.push({ path: project.path, match: 'content' });
      matched.add(project.path);
    }
  }
  for (const project of projects) {
    if (results.length >= MAX_PROJECTS || !canSearch()) break;
    if (!matched.has(project.path) && await contentMatch(project, query, canSearch)) {
      results.push({ path: project.path, match: 'content' });
    }
  }
  return results;
}

function skipDirectory(name: string): boolean {
  return name.startsWith('.') || SKIP_DIRECTORIES.has(name.toLowerCase());
}

async function readEntries(path: string) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

function nameScore(name: string, query: string): number {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const target = normalize(name);
  const needle = normalize(query);
  if (!needle) return 0;
  if (target === needle) return 3;
  if (target.startsWith(needle)) return 2;
  return target.includes(needle) ? 1 : 0;
}

async function filesMatch(files: string[], query: string, canSearch: () => boolean): Promise<boolean> {
  for (const file of files) {
    if (!canSearch()) return false;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
    if (!handle) continue;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
      const text = await handle.readFile('utf8');
      if (!text.includes('\0') && text.normalize('NFKC').toLowerCase().includes(query)) return true;
    } catch { /* An unreadable file does not stop the search. */ }
    finally { await handle.close(); }
  }
  return false;
}

async function contentMatch(project: Project, query: string, canSearch: () => boolean): Promise<boolean> {
  const directories = [project.path];
  const metadata = new Set(project.files);
  let remaining = FILES_PER_PROJECT;
  for (let index = 0; index < directories.length && remaining > 0 && canSearch(); index++) {
    const directory = directories[index];
    const files: string[] = [];
    for (const entry of await readEntries(directory)) {
      if (entry.name.startsWith('.')) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !skipDirectory(entry.name)) directories.push(path);
      if (entry.isFile() && !metadata.has(path) && TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) files.push(path);
    }
    const selected = files.slice(0, remaining);
    remaining -= selected.length;
    if (await filesMatch(selected, query, canSearch)) return true;
  }
  return false;
}
