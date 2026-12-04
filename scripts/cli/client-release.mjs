import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const clientReleaseFile = 'apps/cli/dist/client-release.json';
export const clientReleaseRoute = '/worklite/client-release';
export const maxClientReleaseBytes = 8 * 1024 * 1024;
export const clientReleaseVersion = (content) => createHash('sha256').update(content).digest('hex');

const requiredFiles = [
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'apps/cli/package.json',
  'scripts/worklite.mjs', 'scripts/worklite-chat.mjs', 'apps/cli/src/main.mjs',
];

function clientSourceFile(path) {
  return /^(?:apps\/cli\/src|scripts\/cli)\/[\w/-]+\.mjs$/.test(path) && !path.endsWith('.test.mjs');
}

export function readClientRelease(content) {
  const files = JSON.parse(content);
  if (!files || typeof files !== 'object' || Array.isArray(files)
    || !requiredFiles.every((file) => Object.hasOwn(files, file))
    || Object.entries(files).some(([path, source]) => typeof source !== 'string'
      || (!requiredFiles.includes(path) && !clientSourceFile(path)))) {
    throw new Error('The WorkLite server returned an invalid client release.');
  }
  return files;
}

export function publishClientRelease(root) {
  const paths = new Set(requiredFiles);
  for (const directory of ['apps/cli/src', 'scripts/cli']) {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true, recursive: true })) {
      const path = relative(root, join(entry.parentPath, entry.name));
      if (entry.isFile() && clientSourceFile(path)) paths.add(path);
    }
  }
  const files = Object.fromEntries([...paths].sort().map((path) => [path, readFileSync(join(root, path), 'utf8')]));
  const content = JSON.stringify(files);
  if (Buffer.byteLength(content) > maxClientReleaseBytes) throw new Error('The WorkLite client release is too large.');
  const output = join(root, clientReleaseFile);
  mkdirSync(dirname(output), { recursive: true });
  const temporary = `${output}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, output);
  } finally {
    rmSync(temporary, { force: true });
  }
  return clientReleaseVersion(content);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  console.log(`Published WorkLite client ${publishClientRelease(root).slice(0, 12)}`);
}
