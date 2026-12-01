import { homedir } from 'node:os';
import { join } from 'node:path';

export function bgTaskRoot() {
  return process.env.WORKLITE_BG_TASKS_DIR || join(homedir(), '.worklite', 'bg-tasks');
}
