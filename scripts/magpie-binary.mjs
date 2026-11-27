import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const magpieVersion = '0.1.4940';
const hashes = {
  'darwin-amd64': 'bf9c1d5200de2ed28e287a79c121ddd28cfc0e3233fd476e99caf72058a96c83',
  'darwin-arm64': '864373e3bfbe2dcf5cd65288d7ce4c355e5c7867f3b86aa93f610e5606287178',
  'linux-amd64': '6e8665fcade8fdac325484450f5fbd9e77218b77ce3b7feec85f11ce7af01329',
  'linux-arm64': '4c69cda69a51cd32fa70a4566d7463b531bf91c39736ca0c251f564e66aa8fd7',
  'windows-amd64.exe': '92c6cf1bcd0b82cbd6d8eda5ca4f0cdc3fd17da7d7545e2c6f404f256612d130',
  'windows-arm64.exe': '73fa1ab517a0efed1a913bf78ac37c18d05915b36a3b1310404d07e1417e8748',
};
const platform = process.platform === 'win32' ? 'windows' : process.platform;
const architecture = process.arch === 'x64' ? 'amd64' : process.arch;
const target = `${platform}-${architecture}${platform === 'windows' ? '.exe' : ''}`;
const repository = fileURLToPath(new URL('..', import.meta.url));
const binary = join(repository, 'apps/gateway/bin', magpieVersion, `magpie-cli-${target}`);

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function prepareMagpie() {
  const digest = hashes[target];
  if (!digest) throw new Error(`No Magpie binary is published for ${target}.`);
  try {
    if (await sha256(binary) === digest) return binary;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(dirname(binary), { recursive: true });
  const temporary = `${binary}.${randomUUID()}.download`;
  try {
    const response = await fetch(`https://usemagpie.ai/files/v${magpieVersion}/${basename(binary)}`, {
      signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok || !response.body) throw new Error(`Magpie download failed (HTTP ${response.status}).`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { mode: 0o755, flags: 'wx' }));
    if (await sha256(temporary) !== digest) throw new Error('Magpie download SHA-256 did not match the pinned release.');
    await rename(temporary, binary);
    return binary;
  } finally {
    await rm(temporary, { force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await prepareMagpie();
}
