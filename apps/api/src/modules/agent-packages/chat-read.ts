import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export const CHAT_READ_LIMITS = { calls: 2, lines: 100, bytes: 4 * 1024 };

export async function readChatFile(input: Record<string, unknown>, signal: AbortSignal): Promise<string> {
  const { path, offset, limit } = input;
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('path 须为绝对路径。');
  const firstLine = typeof offset === 'number' && Number.isSafeInteger(offset) ? Math.max(1, offset) : 1;
  const lineLimit = typeof limit === 'number' && Number.isSafeInteger(limit)
    ? Math.min(Math.max(1, limit), CHAT_READ_LIMITS.lines)
    : CHAT_READ_LIMITS.lines;
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('Chat 只支持读取普通文件。');
    const stream = file.createReadStream({ encoding: 'utf8', highWaterMark: CHAT_READ_LIMITS.bytes, autoClose: false, signal });
    let skip = firstLine - 1;
    let text = '';
    for await (const chunk of stream) {
      const decoded = String(chunk);
      let start = 0;
      while (skip > 0) {
        const newline = decoded.indexOf('\n', start);
        if (newline === -1) { start = decoded.length; break; }
        start = newline + 1;
        skip--;
      }
      if (start === decoded.length) continue;
      text += decoded.slice(start);
      const lines = text.split('\n');
      if (lines.length > lineLimit || Buffer.byteLength(text) >= CHAT_READ_LIMITS.bytes) break;
    }
    if (!text) return '';
    const numbered = text.split('\n').slice(0, lineLimit).map((line, index) => `${firstLine + index}\t${line}`).join('\n');
    return limitReadBytes(numbered);
  } finally {
    await file.close();
  }
}

export function limitReadBytes(text: string): string {
  if (Buffer.byteLength(text) <= CHAT_READ_LIMITS.bytes) return text;
  const suffix = '…（已截断）';
  let remaining = CHAT_READ_LIMITS.bytes - Buffer.byteLength(suffix);
  let end = 0;
  for (const character of text) {
    remaining -= Buffer.byteLength(character);
    if (remaining < 0) break;
    end += character.length;
  }
  return text.slice(0, end) + suffix;
}
