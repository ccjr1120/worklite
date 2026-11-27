#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const releaseRoot = process.env.WORKLITE_RELEASE_ROOT;
const port = Number(process.env.WORKLITE_GATEWAY_PORT);
if (!releaseRoot || !Number.isInteger(port) || port < 1) throw new Error('A managed release root and Gateway port are required.');

const gatewayDirectory = join(releaseRoot, 'apps/gateway');
const entry = join(gatewayDirectory, 'src/start-server.ts');
const dataDirectory = process.env.WORKLITE_DATA_DIRECTORY;
if (!dataDirectory) throw new Error('A managed data directory is required.');

let stopping = false;
let child;
let stopTimer;

async function run() {
  let failures = 0;
  while (!stopping) {
    await new Promise((resolve) => {
      child = spawn(process.execPath, [entry], {
        cwd: gatewayDirectory,
        env: {
          ...process.env,
          WORKLITE_GATEWAY_PORT: String(port),
          WORKLITE_GATEWAY_DB_PATH: join(dataDirectory, 'worklite-gateway.db'),
          WORKLITE_GATEWAY_PID: String(process.pid),
        },
        stdio: 'inherit',
      });
      child.once('error', (error) => {
        process.stderr.write(`Gateway launch failed: ${error.message}\n`);
        resolve();
      });
      child.once('exit', (code, signal) => {
        if (!stopping) process.stderr.write(`Gateway exited (${code ?? 'no code'}${signal ? `, ${signal}` : ''}); restarting.\n`);
        resolve();
      });
    });
    child = undefined;
    if (stopping) break;
    const delay = Math.min(500 * (2 ** Math.min(failures, 5)), 15_000);
    failures += 1;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

function stop() {
  if (stopping) return;
  stopping = true;
  child?.kill('SIGTERM');
  stopTimer = setTimeout(() => child?.kill('SIGKILL'), 15_000);
  stopTimer.unref();
}

process.once('SIGTERM', stop);
process.once('SIGINT', stop);
await run();
if (stopTimer) clearTimeout(stopTimer);
