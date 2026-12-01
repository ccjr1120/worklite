import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const HISTORY_LIMIT = 200;

export class InputHistory {
  constructor(baseUrl, directory = process.env.WORKLITE_CLI_HOME || join(homedir(), '.worklite', 'cli')) {
    const server = createHash('sha256').update(baseUrl).digest('hex');
    this.directory = join(directory, 'input-history', server);
  }

  files() {
    return readdirSync(this.directory).filter((name) => name.endsWith('.txt')).sort().reverse();
  }

  load() {
    const messages = new Set();
    try {
      for (const file of this.files().slice(0, HISTORY_LIMIT)) {
        try { messages.add(readFileSync(join(this.directory, file), 'utf8')); }
        catch { /* Another terminal may have pruned this entry. */ }
      }
    } catch { /* The first launch has no history directory. */ }
    return [...messages];
  }

  record(text) {
    if (!text.trim() || text.trimStart().startsWith('/')) return;
    // Publish each submission separately so concurrent CLI processes never overwrite each other's history.
    const id = `${Date.now()}-${process.hrtime.bigint().toString().padStart(20, '0')}-${randomUUID()}`;
    const temporary = join(this.directory, id + '.tmp');
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, join(this.directory, id + '.txt'));
      for (const file of this.files().slice(HISTORY_LIMIT)) rmSync(join(this.directory, file), { force: true });
    } catch {
      // Failure to save recall history must not prevent sending the message.
      try { rmSync(temporary, { force: true }); } catch { /* Read-only directory. */ }
    }
  }
}
