import { BadRequestException } from '@nestjs/common';
import { lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function bgTaskRoot() {
  return process.env.WORKLITE_BG_TASKS_DIR || join(homedir(), '.worklite', 'bg-tasks');
}

// Use visible, single path components for categories and tasks. Dot-prefixed directories are platform-owned.
const directoryName = /^[\p{L}\p{N}][\p{L}\p{N}_ -]{0,79}$/u;

function isCategoryDirectory(directory: string) {
  const entries = readdirSync(directory, { withFileTypes: true }).filter((entry) => !entry.name.startsWith('.'));
  return entries.length === 0 || entries.some((entry) => entry.isDirectory() && directoryName.test(entry.name));
}

export function bgTaskCategories(root = bgTaskRoot()): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ['agents'];
    throw error;
  }
  const categories = entries
    .filter((entry) => entry.isDirectory() && directoryName.test(entry.name) && !/^agents?$/i.test(entry.name))
    .map((entry) => entry.name)
    .filter((name) => isCategoryDirectory(join(root, name)));
  return ['agents', ...categories.sort()];
}

export function prepareBgTaskDirectory(category: string, taskName?: string, root = bgTaskRoot()) {
  const names = taskName === undefined ? [category] : [category, taskName];
  if (!names.every((name) => typeof name === 'string' && name === name.trim() && directoryName.test(name))) {
    throw new BadRequestException('Use a single directory name for the category and task (letters, numbers, spaces, underscores or hyphens).');
  }
  if (/^agents?$/i.test(category)) throw new BadRequestException('Agent packages use the Agent catalog under agents/.');
  if (taskName !== undefined && taskName.normalize().toLowerCase() === category.normalize().toLowerCase()) {
    throw new BadRequestException('For a category choice alone omit taskName. Use the resolved task name when preparing its directory.');
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let directory = root;
  for (const name of names) {
    directory = join(directory, name);
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!lstatSync(directory).isDirectory()) throw new BadRequestException('Task paths must be real directories.');
      if (directory === join(root, category) && !isCategoryDirectory(directory)) {
        throw new BadRequestException('This name is already used by a task directory.');
      }
    }
  }
  return { category, taskName, directory };
}
