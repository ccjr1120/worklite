import { basename } from 'node:path';

/** Model ids an Agent config file would set: `model` in model.json, or the `model:` front matter of an AGENT.md. */
export function configModelIds(path: string, content: string): string[] {
  const name = basename(path);
  if (name === 'model.json') {
    let value: unknown;
    try { value = (JSON.parse(content) as { model?: unknown } | null)?.model; } catch { return []; }
    const ids = Array.isArray(value) ? value : [value];
    return ids.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim());
  }
  if (name === 'AGENT.md') {
    const front = /^---\n([\s\S]*?)\n---/.exec(content.replace(/\r\n?/g, '\n'))?.[1] ?? '';
    const line = /^model:\s*(.+)$/m.exec(front)?.[1]?.trim().replace(/^["'](.*)["']$/, '$1').trim();
    return line && line !== 'null' ? [line] : [];
  }
  return [];
}

/** Rejects ids the Gateway does not offer, naming the closest valid ids. */
export function checkConfigModels(ids: readonly string[], available: readonly string[]): void {
  const unknown = ids.filter((id) => !available.includes(id));
  if (!unknown.length) return;
  const hints = unknown.flatMap((id) => {
    const tail = id.split('/').at(-1)!.toLowerCase();
    return available.filter((candidate) => candidate.toLowerCase().endsWith(tail));
  });
  throw new Error(`模型 ${unknown.join('、')} 不在可用列表中，未写入。` + (hints.length
    ? `请改用完整公开 ID，例如：${[...new Set(hints)].slice(0, 6).join('、')}。`
    : '先用 read_worklite_guide（topic: models, includeCurrent: true）查看可用的完整公开 ID。'));
}
