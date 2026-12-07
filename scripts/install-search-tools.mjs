import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const versions = { fd: 'v10.5.2', rg: '16.0.0' };
// SHA-256 digests published with the official fd and ripgrep GitHub releases.
const platforms = {
  'darwin-arm64': ['aarch64-apple-darwin', '81bf98a16d3d7230e4a9123fcede243d71ea31a577113476ed43f1cdf4773162', '5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1'],
  'darwin-x64': ['x86_64-apple-darwin', '0f02e6000a8c896cd254cf4dccc7da1e604e77a32c6783609eed5e4cb07785e3', 'aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa'],
  'linux-arm64': ['aarch64-unknown-linux-musl', '63ea52cb31586e6d98efa2f06d73d542f16c7d0c4af0f07b579aaf9714cf907a', '374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110'],
  'linux-x64': ['x86_64-unknown-linux-musl', '7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694', '54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0'],
  'win32-arm64': ['aarch64-pc-windows-msvc', '0ee570ad513e6e1909642dbd79bf7177cf3457652e912c27726582c0f49df86e', '3302ede09745d33ca2b287bf3c6434c54cb35c3b408a7d3a265939961add5a1a'],
  'win32-x64': ['x86_64-pc-windows-msvc', '7edac75ef96b7e9a01ebb251a21ee86ea365a09adcfb865f1ec3346a906153b6', 'f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931'],
};
const platform = `${process.platform}-${process.arch}`;
const asset = platforms[platform];
if (!asset) throw new Error(`No managed search binaries are available for ${platform}.`);
const [triple, fdDigest, rgDigest] = asset;
const windows = process.platform === 'win32';
const directory = fileURLToPath(new URL('../.data/search-tools/', import.meta.url));
await mkdir(directory, { recursive: true });
await Promise.all([
  install('fd', 'sharkdp/fd', 'fd', fdDigest),
  install('rg', 'BurntSushi/ripgrep', 'ripgrep', rgDigest),
]);

async function install(name, repo, prefix, digest) {
  const binary = windows ? `${name}.exe` : name;
  const target = join(directory, binary);
  const stamp = `${target}.sha256`;
  const current = await readFile(stamp, 'utf8').catch(() => '');
  if (current === digest && await access(target, constants.X_OK).then(() => true, () => false)) return;

  const version = versions[name];
  const expanded = `${prefix}-${version}-${triple}`;
  const archiveName = `${expanded}.${windows ? 'zip' : 'tar.gz'}`;
  const url = `https://github.com/${repo}/releases/download/${version}/${archiveName}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Could not fetch ${archiveName}: HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(archive).digest('hex') !== digest) throw new Error(`Checksum mismatch for ${archiveName}.`);

  const staging = await mkdtemp(join(directory, `.${name}-`));
  try {
    const archivePath = join(staging, archiveName);
    await writeFile(archivePath, archive);
    const contents = execFileSync('tar', ['-xOf', archivePath, `${expanded}/${binary}`], { maxBuffer: 64 * 1024 * 1024 });
    const executable = join(staging, binary);
    await writeFile(executable, contents, { mode: 0o755 });
    await rename(executable, target);
    await writeFile(stamp, digest);
    console.log(`Prepared ${name} ${version} for ${platform}.`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
