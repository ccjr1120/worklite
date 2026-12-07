/* @vitest-environment node */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { findProjects } from './project-search';

let home: string;

beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'worklite-project-search-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

async function project(path: string, marker = 'package.json'): Promise<string> {
  const directory = join(home, path);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, marker), '{}');
  return directory;
}

it('matches project directory names, ranks exact names first and skips excluded paths', async () => {
  const exact = await project('development/self/work-lite', '.git');
  const related = await project('development/references/work-lite-notes');
  await project('Library/work-lite');
  await project('node_modules/work-lite');
  await mkdir(join(home, 'Documents/work-lite'), { recursive: true });
  await symlink(exact, join(home, 'work-lite-link'));

  expect(await findProjects({ query: 'Work Lite', match: 'name' }, undefined, home)).toEqual([
    { path: exact, match: 'name' },
    { path: related, match: 'name' },
  ]);
});

it('finds projects by manifest and source keywords without returning file contents', async () => {
  const first = await project('development/alpha', 'pyproject.toml');
  const second = await project('development/beta');
  await writeFile(join(first, 'README.md'), 'Project nickname: northern wind');
  await mkdir(join(second, 'src'));
  await writeFile(join(second, 'src/labels.ts'), 'export const label = "Northern Wind";');
  await mkdir(join(second, 'node_modules'));
  await writeFile(join(second, 'node_modules/secret.txt'), 'skip this keyword');

  expect(await findProjects({ query: 'northern wind' }, undefined, home)).toEqual([
    { path: first, match: 'content' },
    { path: second, match: 'content' },
  ]);
  expect(await findProjects({ query: 'skip this keyword' }, undefined, home)).toEqual([]);
  expect(await findProjects({ query: 'northern wind', match: 'name' }, undefined, home)).toEqual([]);
});

it('stops when the Chat turn is aborted', async () => {
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await expect(findProjects({ query: 'work-lite' }, controller.signal, home)).rejects.toThrow('cancelled');
});
