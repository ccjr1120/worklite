import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';

/** Direct actions Fast Router runs itself. Each is one fixed command with no arguments taken from the message. */
export const ROUTER_ACTIONS = {
  redeploy: {
    /** The Jev question that decides this action. */
    judgment: 'redeploy_action',
    /** Said in the group before the action starts. */
    started: '已开始重新部署，服务将短暂重启。',
    /** Said in the group when the action is refused because a member is running. */
    refused: '有成员正在运行，已拒绝重新部署；运行结束后再试。',
  },
} as const;

export type RouterAction = keyof typeof ROUTER_ACTIONS;

/**
 * Starts `pnpm deploy:local` then `worklite restart` in the project root as a detached process, so
 * the restart that ends this API process does not end the deployment. Output goes to
 * `.data/deployment/router-redeploy.log`. Resolves once the process is spawned; rejects when it cannot start.
 */
export function startRedeploy(projectRoot: string): Promise<void> {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('WORKLITE_')));
  const logDirectory = join(projectRoot, '.data', 'deployment');
  mkdirSync(logDirectory, { recursive: true });
  const log = openSync(join(logDirectory, 'router-redeploy.log'), 'w');
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', 'pnpm deploy:local && "$0" scripts/worklite.mjs restart', process.execPath], { cwd: projectRoot, env: environment, detached: true, stdio: ['ignore', log, log] });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
