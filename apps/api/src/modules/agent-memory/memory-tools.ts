import type { Tool } from '@worklite/agent-runtime';
import { FORGET_MEMORY_TOOL, REMEMBER_MEMORY_TOOL } from './memory-definitions';
import { forgetMemory, saveMemory, type MemoryAgent } from './memory-store';

/** Writes a memory entry; failures become tool text so the turn is never aborted. */
export async function runRememberMemory(agent: MemoryAgent, input: Record<string, unknown>): Promise<string> {
  try {
    const { entry, added, evicted } = await saveMemory(agent, input);
    const base = added ? `已记住 [${entry.key}]（新增）。` : `已记住 [${entry.key}]（已更新）。`;
    return evicted.length ? `${base}记忆已达上限，已淘汰：${evicted.join('、')}。` : base;
  } catch (error) {
    return `记忆写入失败，已跳过：${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Deletes a memory entry; failures become tool text so the turn is never aborted. */
export async function runForgetMemory(agent: MemoryAgent, input: Record<string, unknown>): Promise<string> {
  try {
    if (typeof input.key !== 'string' || !input.key.trim()) throw new Error('key 不能为空。');
    const key = input.key.trim();
    const removed = await forgetMemory(agent, key);
    return removed ? `已忘记 [${key}]。` : `未找到记忆 [${key}]。`;
  } catch (error) {
    return `记忆删除失败，已跳过：${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Both tools bound to one Agent; the runtime sees them on every turn. */
export function makeMemoryTools(agent: MemoryAgent): Tool[] {
  return [
    { ...REMEMBER_MEMORY_TOOL, execute: (input) => runRememberMemory(agent, input) },
    { ...FORGET_MEMORY_TOOL, execute: (input) => runForgetMemory(agent, input) },
  ];
}
