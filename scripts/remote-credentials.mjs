import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export const hash = (value) => createHash('sha256').update(value).digest();

export function readCredentials(path) {
  let file;
  try { file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077)) {
      throw new Error(`WorkLite credentials require a private regular file: ${path}`);
    }
    return JSON.parse(readFileSync(file, 'utf8'));
  } finally { closeSync(file); }
}

export function writeCredentials(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}
