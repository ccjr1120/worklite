import { randomBytes } from 'node:crypto';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../.data/cliproxyapi', import.meta.url));
const configPath = join(directory, 'config.yaml');

async function installFile(stagingDirectory, name, content) {
  const stagedPath = join(stagingDirectory, name);
  await writeFile(stagedPath, content, { mode: 0o600 });
  try {
    await link(stagedPath, join(directory, name));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

await mkdir(join(directory, 'auth'), { recursive: true, mode: 0o700 });
const stagingDirectory = await mkdtemp(join(directory, 'setup-'));
try {
  await installFile(stagingDirectory, 'config.yaml', `config-version: 8
server:
  port: 8317
management:
  disable-control-panel: true
access:
  api-keys:
    - "worklite-${randomBytes(32).toString('hex')}"
oauth:
  auth-dir: /root/.cli-proxy-api
`);
  await installFile(stagingDirectory, 'management.env', `MANAGEMENT_PASSWORD=worklite-${randomBytes(32).toString('hex')}\n`);
} finally {
  await rm(stagingDirectory, { recursive: true });
}

console.log(`CLIProxyAPI configuration: ${configPath}`);
