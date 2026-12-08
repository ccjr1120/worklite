#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRemoteWeb, loadRemoteWebConfig } from './remote-web.mjs';
import { clientReleaseFile } from './cli/client-release.mjs';

const releaseRoot = process.env.WORKLITE_RELEASE_ROOT;
if (!releaseRoot) throw new Error('A managed release root is required.');
const children = [];
let stopping = false;
const environment = { ...process.env, WORKLITE_RUNTIME_PID: String(process.pid) };
const commands = [
  [process.execPath, [join(releaseRoot, 'apps/api/dist/main.js')], join(releaseRoot, 'apps/api')],
  ['pnpm', ['exec', 'vite', 'preview', '--host', '127.0.0.1', '--strictPort', '--port', environment.WEB_PORT], join(releaseRoot, 'apps/web')],
];
environment.WORKLITE_MANAGED_GATEWAY = '1';
for (const [executable, args, cwd] of commands) {
  const child = spawn(executable, args, { cwd, env: environment, stdio: 'inherit' });
  children.push(child);
  child.once('error', () => void stop(1));
  child.once('exit', () => { if (!stopping) void stop(1); });
}
if (environment.WORKLITE_PREFLIGHT !== '1') {
  try {
    const config = loadRemoteWebConfig(join(homedir(), '.worklite', 'remote-web.json'));
    if (config) {
      const remote = createRemoteWeb(config, Number(environment.WEB_PORT), join(releaseRoot, clientReleaseFile));
      remote.on('error', (error) => console.error(`WorkLite remote access unavailable: ${error.message}`));
      if (config.caddyExecutable) {
        remote.listen(0, '127.0.0.1', () => {
          if (stopping) { remote.close(); return; }
          children.push(startCaddy(config, remote));
        });
      } else {
        remote.listen(config.port, config.listenHost, () => console.log(`WorkLite remote access: ${config.origin}`));
      }
    }
  } catch (error) {
    console.error(`WorkLite remote access unavailable: ${error.message}`);
  }
}
function startCaddy(config, remote) {
  const caddy = spawn(config.caddyExecutable, ['run', '--config', '-', '--adapter', 'caddyfile'], {
    cwd: releaseRoot,
    env: { ...environment, XDG_DATA_HOME: join(homedir(), '.worklite', 'caddy-data') },
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  caddy.once('error', (error) => {
    console.error(`WorkLite Caddy unavailable: ${error.message}`);
    remote.close();
  });
  caddy.once('exit', (code, signal) => {
    remote.close();
    if (!stopping) console.error(`WorkLite Caddy exited: ${signal ?? code}`);
  });
  caddy.stdin.on('error', (error) => console.error(`WorkLite Caddy configuration: ${error.message}`));
  caddy.stdin.end(`{
  admin off
  persist_config off
  auto_https disable_redirects
  skip_install_trust
  default_sni ${new URL(config.origin).hostname}
  servers {
    listener_wrappers {
      proxy_protocol {
        allow 127.0.0.1/32 ::1/128
      }
      tls
    }
  }
}
${config.origin} {
  bind ${config.listenHost}
  tls internal
  reverse_proxy 127.0.0.1:${remote.address().port} {
    header_up X-Real-IP {remote_host}
  }
}
`);
  return caddy;
}

async function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
  const deadline = Date.now() + 15_000;
  while (children.some((child) => child.exitCode === null && child.signalCode === null) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  process.exit(code);
}
process.once('SIGTERM', () => void stop(0));
process.once('SIGINT', () => void stop(0));
