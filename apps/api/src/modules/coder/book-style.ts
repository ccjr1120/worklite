import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { insideDirectory } from '../../infrastructure/working-directory';

export const bookStyleFile = 'skills/book-video-style/SKILL.md';
const header = `---
name: book-video-style
description: 读书短片选题、分镜、旁白与交付复核时采用的长期成片标准。
---
`;

export const initialBookStyle = header + `
# 读书短片成片标准

- 默认制作 2–3 分钟的中文竖屏短片，使用中文旁白和字幕。所有作品固定用微软晓晓普通话女声，以标准语速朗读，按标点自然停顿。
- 围绕一个问题选材。以具体情节或论证解释作品思想，区分文本事实、作者观点和解读。引语和轶事须有可核实的出处。
- 逐句安排旁白和画面，用关系、行动或阶段变化解释内容。字幕清晰，避开重要画面。
- 交付前核对论点与来源、实际时长、抽样画面和字幕，确认成片有音视频轨且能完整解码。
`;

function revision(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export function bookStyleTools(directory: string) {
  const file = resolve(directory, bookStyleFile);
  const read = () => readFileSync(file, 'utf8');
  return [{
    name: 'read_book_style',
    description: '读取当前长期标准和修订标识。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => {
      const text = read();
      return JSON.stringify({ text, revision: revision(text) });
    },
  }, {
    name: 'update_book_style',
    description: '仅按用户明确的长期要求修改标准。先读取，保留其他规则，提交完整 Markdown 正文。',
    inputSchema: {
      type: 'object', properties: { revision: { type: 'string' }, body: { type: 'string' } },
      required: ['revision', 'body'], additionalProperties: false,
    },
    execute: async (input: Record<string, unknown>) => {
      // Keep the revision check and atomic replacement in one event-loop turn across conversations.
      const current = read();
      if (input.revision !== revision(current)) throw new Error('标准已更新，请重新读取并合入本次修改。');
      const body = String(input.body ?? '').trim();
      if (!body || body.startsWith('---')) throw new Error('请输入不含 frontmatter 的标准正文。');
      const updated = header + '\n' + body + '\n';
      const temporary = file + '.' + randomUUID();
      try {
        writeFileSync(temporary, updated, { flag: 'wx', mode: 0o600 });
        renameSync(temporary, file);
      } finally {
        rmSync(temporary, { force: true });
      }
      return updated;
    },
  }];
}

export async function productionStyle(directory: string, workspace: string, input: Record<string, unknown>) {
  const version = resolve(workspace, String(input.versionDirectory || ''));
  if (version === workspace || !insideDirectory(workspace, version)) throw new Error('请指定本会话内的作品版本目录。');
  const target = resolve(version, 'book-video-style.md');
  if (!insideDirectory(workspace, target)) throw new Error('快照须在作品目录内。');
  let source = resolve(directory, bookStyleFile);
  if (input.styleVersion) {
    source = resolve(workspace, String(input.styleVersion), 'book-video-style.md');
    if (!insideDirectory(workspace, source)) throw new Error('原版快照须在本会话内。');
  }
  const content = await readFile(source, 'utf8');
  await mkdir(version, { recursive: true });
  try {
    await writeFile(target, content, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (await readFile(target, 'utf8') !== content) throw new Error('版本已有不同标准。请创建新版本，或指定该版本的快照续办。');
  }
  return `版本目录：${version}。在此目录保存本版工程和 film.mp4。按以下 Skill 写稿、制作和复核；用户明确的本片要求优先。回报复核结果。\n${content}`;
}
