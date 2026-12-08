import { Logger } from '@nestjs/common';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { agentPackageDirectory, type AgentPackageName } from '../agent-packages/agent-packages';

export type MemoryAgent = 'chat' | 'coder' | 'miniprogram';
export type MemoryConfidence = 'confirmed' | 'tentative';

export type MemoryEntry = {
  key: string;
  value: string;
  confidence: MemoryConfidence;
  source?: string;
  staleAfterHours?: number;
  createdAt: string;
  updatedAt: string;
};

export type MemorySaveResult = { entry: MemoryEntry; added: boolean; evicted: string[] };

const MAX_ENTRIES = 100;
const MAX_KEY = 120;
const MAX_VALUE = 4000;
const HOUR = 3_600_000;

const logger = new Logger('AgentMemory');
const PACKAGES: Record<MemoryAgent, AgentPackageName> = {
  chat: 'chat-agent',
  coder: 'coder',
  miniprogram: 'miniprogram',
};
/** One in-process read-modify-write chain per Agent; Chat turns may write concurrently. */
const queues = new Map<MemoryAgent, Promise<unknown>>();

/** The memory file of one Agent package; every Agent owns a separate file. */
export function memoryFile(agent: MemoryAgent): string {
  return join(agentPackageDirectory(PACKAGES[agent]), 'memory', 'memory.json');
}

/** Reads one Agent's memory. A missing, unreadable or malformed file is treated as empty. */
export async function readMemory(agent: MemoryAgent): Promise<MemoryEntry[]> {
  let content: string;
  try {
    content = await readFile(memoryFile(agent), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    logger.warn(`读取记忆失败（${memoryFile(agent)}）：${message(error)}`);
    return [];
  }
  try {
    const value = JSON.parse(content) as unknown;
    if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.entries) || !value.entries.every(isEntry)) {
      throw new Error('memory.json 结构不合法');
    }
    return value.entries;
  } catch (error) {
    logger.warn(`解析记忆失败（${memoryFile(agent)}）：${message(error)}`);
    return [];
  }
}

/** Replaces one Agent's memory file atomically with owner-only permissions. */
export async function writeMemory(agent: MemoryAgent, entries: MemoryEntry[]): Promise<void> {
  const file = memoryFile(agent);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Inserts or updates one entry by case-insensitive key, then enforces the size limit. */
export async function saveMemory(agent: MemoryAgent, input: Record<string, unknown>): Promise<MemorySaveResult> {
  const key = normalizeKey(input.key);
  const value = normalizeValue(input.value);
  const confidence = input.confidence === undefined ? 'confirmed' : input.confidence;
  if (confidence !== 'confirmed' && confidence !== 'tentative') {
    throw new Error('confidence 须为 confirmed 或 tentative。');
  }
  const source = optionalString(input.source, 'source');
  const staleAfterHours = optionalHours(input.staleAfterHours);
  const now = new Date().toISOString();
  return serialized(agent, async () => {
    const entries = await readMemory(agent);
    const existing = entries.find((entry) => entry.key.toLowerCase() === key.toLowerCase());
    let entry: MemoryEntry;
    if (existing) {
      existing.value = value;
      existing.confidence = confidence;
      if (source === undefined) delete existing.source;
      else existing.source = source;
      if (staleAfterHours === undefined) delete existing.staleAfterHours;
      else existing.staleAfterHours = staleAfterHours;
      existing.updatedAt = now;
      entry = existing;
    } else {
      entry = {
        key,
        value,
        confidence,
        ...(source === undefined ? {} : { source }),
        ...(staleAfterHours === undefined ? {} : { staleAfterHours }),
        createdAt: now,
        updatedAt: now,
      };
      entries.push(entry);
    }
    const evicted = evict(entries);
    await writeMemory(agent, entries);
    return { entry, added: !existing, evicted };
  });
}

/** Deletes one entry by case-insensitive key; returns whether anything was removed. */
export async function forgetMemory(agent: MemoryAgent, key: string): Promise<boolean> {
  const target = key.trim().toLowerCase();
  if (!target) return false;
  return serialized(agent, async () => {
    const entries = await readMemory(agent);
    const index = entries.findIndex((entry) => entry.key.toLowerCase() === target);
    if (index < 0) return false;
    entries.splice(index, 1);
    await writeMemory(agent, entries);
    return true;
  });
}

/** Markdown block injected into the Agent's turn; empty when there is nothing to show. */
export function renderMemory(entries: readonly MemoryEntry[], now = new Date()): string {
  if (!entries.length) return '';
  const grouped = [
    { title: '### 已确认', items: [] as MemoryEntry[] },
    { title: '### 待确认', items: [] as MemoryEntry[] },
    { title: '### 缓存/有时效', items: [] as MemoryEntry[] },
  ];
  for (const entry of entries) {
    if (entry.source !== undefined || entry.staleAfterHours !== undefined) grouped[2].items.push(entry);
    else if (entry.confidence === 'tentative') grouped[1].items.push(entry);
    else grouped[0].items.push(entry);
  }
  const sections = grouped
    .filter(({ items }) => items.length)
    .map(({ title, items }) => [title, ...items.map((entry) => `- [${entry.key}] ${entry.value}${memoryMeta(entry, now)}`)].join('\n'));
  if (!sections.length) return '';
  return [
    '## 长期记忆',
    '以下为此前为当前 Agent 保留的信息，可直接使用；与实际不符时先向用户确认并更新。',
    ...sections,
  ].join('\n\n');
}

const MEMORY_RULES: Record<MemoryAgent, string> = {
  chat: '用户透露常用语言、操作系统或设备、工作习惯等个人偏好时，用 remember_memory 记录；一次性信息不要记录。用户说“忘掉”某项信息时，用 forget_memory 按 key 删除。',
  coder: '记录用户实际工作过的项目绝对路径、技术栈、常用命令和约定，key 建议使用 project:<路径或名称>。后续任务优先从记忆定位项目，减少重复询问和搜索。',
  miniprogram: '记录用户拥有或管理的小程序与游戏、AppID、账号归属、审核和备案状态。平台接口查询结果作为缓存写入，source 使用“小程序平台”，staleAfterHours 可用 24。用户再次询问“我有哪些小程序”时先读记忆直接回答；除非用户要求刷新，才重新调用平台接口并用相同 key 覆盖记忆。',
};

/** Read errors never escape: the Agent's turn continues without the memory block. */
export async function memoryInstructions(agent: MemoryAgent): Promise<string> {
  try {
    const rendered = renderMemory(await readMemory(agent));
    return [rendered, `### 记忆使用规则\n${MEMORY_RULES[agent]}`].filter(Boolean).join('\n\n');
  } catch (error) {
    logger.warn(`读取记忆失败，已跳过注入（${agent}）：${message(error)}`);
    return '';
  }
}

function serialized<T>(agent: MemoryAgent, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(agent) ?? Promise.resolve();
  const result = previous.then(task, task);
  queues.set(agent, result.then(() => undefined, () => undefined));
  return result;
}

function evict(entries: MemoryEntry[]): string[] {
  const evicted: string[] = [];
  while (entries.length > MAX_ENTRIES) {
    const index = oldestIndex(entries, 'tentative') ?? oldestIndex(entries, 'confirmed');
    if (index === undefined) break;
    evicted.push(entries.splice(index, 1)[0].key);
  }
  return evicted;
}

function oldestIndex(entries: readonly MemoryEntry[], confidence: MemoryConfidence): number | undefined {
  let index: number | undefined;
  for (let cursor = 0; cursor < entries.length; cursor++) {
    if (entries[cursor].confidence !== confidence) continue;
    if (index === undefined || Date.parse(entries[cursor].updatedAt) < Date.parse(entries[index].updatedAt)) index = cursor;
  }
  return index;
}

function memoryMeta(entry: MemoryEntry, now: Date): string {
  const parts: string[] = [];
  if (entry.source) parts.push(`来源：${entry.source}`);
  parts.push(`更新：${entry.updatedAt}`);
  if (entry.staleAfterHours !== undefined && Date.parse(entry.updatedAt) + entry.staleAfterHours * HOUR < now.getTime()) {
    parts.push('已过期，需要时可刷新');
  }
  return `（${parts.join('；')}）`;
}

function normalizeKey(value: unknown): string {
  if (typeof value !== 'string') throw new Error('key 须为字符串。');
  const key = value.trim();
  if (!key) throw new Error('key 不能为空。');
  if (key.length > MAX_KEY) throw new Error(`key 最长 ${MAX_KEY} 个字符。`);
  return key;
}

function normalizeValue(value: unknown): string {
  if (typeof value !== 'string') throw new Error('value 须为字符串。');
  const text = value.trim();
  if (!text) throw new Error('value 不能为空。');
  if (text.length > MAX_VALUE) throw new Error(`value 最长 ${MAX_VALUE} 个字符。`);
  return text;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${name} 须为字符串。`);
  return value.trim() || undefined;
}

function optionalHours(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error('staleAfterHours 须为正数。');
  }
  return value;
}

function isEntry(value: unknown): value is MemoryEntry {
  if (!isRecord(value)) return false;
  if (typeof value.key !== 'string' || typeof value.value !== 'string') return false;
  if (value.confidence !== 'confirmed' && value.confidence !== 'tentative') return false;
  if (typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') return false;
  if (value.source !== undefined && typeof value.source !== 'string') return false;
  if (value.staleAfterHours !== undefined && (typeof value.staleAfterHours !== 'number' || !Number.isFinite(value.staleAfterHours))) return false;
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
