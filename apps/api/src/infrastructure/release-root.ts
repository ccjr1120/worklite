import { basename, dirname, resolve } from 'node:path';

export function workliteReleaseRoot(): string {
  const cwd = process.cwd();
  return process.env.WORKLITE_RELEASE_ROOT || (
    basename(cwd) === 'api' && basename(dirname(cwd)) === 'apps' ? resolve(cwd, '../..') : cwd
  );
}
