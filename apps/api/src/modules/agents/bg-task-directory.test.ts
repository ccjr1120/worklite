import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bgTaskCategories, prepareBgTaskDirectory } from './bg-task-directory';

describe('background task categories', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bg-categories-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('offers Agent on a fresh installation and discovers chosen categories without including engine data', () => {
    expect(bgTaskCategories(join(root, 'new-install'))).toEqual(['agents']);
    mkdirSync(join(root, '.runtime'));
    mkdirSync(join(root, 'agents.stage-temp'));
    mkdirSync(join(root, 'loose-task'));
    writeFileSync(join(root, 'loose-task', 'check.sh'), 'exit 0');
    expect(() => prepareBgTaskDirectory('loose-task', 'nested', root)).toThrow();
    const task = prepareBgTaskDirectory('监控', 'rex-hub', root);
    expect(task.directory).toBe(join(root, '监控', 'rex-hub'));
    writeFileSync(join(task.directory, 'status.json'), '{"value":1}');
    expect(prepareBgTaskDirectory('监控', 'rex-hub', root)).toEqual(task);
    expect(readFileSync(join(task.directory, 'status.json'), 'utf8')).toBe('{"value":1}');
    expect(bgTaskCategories(root)).toEqual(['agents', '监控']);
  });

  it('rejects paths outside a category, catalog collisions and symbolic links', () => {
    for (const category of ['..', '../outside', '.runtime', 'Agent', 'agents']) {
      expect(() => prepareBgTaskDirectory(category, 'task', root)).toThrow();
    }
    expect(() => prepareBgTaskDirectory('scripts', 'a/b', root)).toThrow();
    mkdirSync(join(root, '.outside'));
    symlinkSync(join(root, '.outside'), join(root, 'linked'));
    expect(bgTaskCategories(root)).not.toContain('linked');
    expect(() => prepareBgTaskDirectory('linked', 'task', root)).toThrow();
    mkdirSync(join(root, 'scripts'));
    symlinkSync(join(root, '.outside'), join(root, 'scripts', 'task'));
    expect(() => prepareBgTaskDirectory('scripts', 'task', root)).toThrow();
  });
});
