import { randomBytes } from 'node:crypto';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../.data/cliproxyapi', import.meta.url));
const configPath = join(directory, 'config.yaml');

await mkdir(join(directory, 'auth'), { recursive: true, mode: 0o700 });
const stagingDirectory = await mkdtemp(join(directory, 'setup-'));
try {
  const stagedConfig = join(stagingDirectory, 'config.yaml');
  await writeFile(stagedConfig, `config-version: 8
server:
  port: 8317
management:
  disable-control-panel: true
access:
  api-keys:
    - "worklite-${randomBytes(32).toString('hex')}"
oauth:
  auth-dir: /root/.cli-proxy-api
`, { mode: 0o600 });
  try {
    await link(stagedConfig, configPath);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
} finally {
  await rm(stagingDirectory, { recursive: true });
}

console.log(`CLIProxyAPI configuration: ${configPath}`);
