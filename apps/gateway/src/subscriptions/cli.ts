import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { SubscriptionAccount } from '@worklite/contracts';
import { cliNotSignedIn, jsonObject, openSubscriptionCli, type JsonObject, SubscriptionCliError } from './rpc.ts';

export const AGY_DATA_DIR = 'antigravity-acp';

export function cliEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|TMPDIR|TEMP|TMP|LANG|LC_.*|.*_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_(FILE|DIR))$/i.test(name)));
}

export function codexEnvironment(profile: string, useHostCli = false): NodeJS.ProcessEnv {
  const home = useHostCli ? resolve(process.env.CODEX_HOME || join(homedir(), '.codex')) : profile;
  return {
    ...cliEnvironment(),
    CODEX_HOME: home,
    ...(useHostCli ? { CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1' } : {}),
  };
}

export function codexArguments(useHostCli = false): string[] {
  return [
    'app-server', '--listen', 'stdio://',
    ...(useHostCli
      ? [
        '--disable', 'hooks', '--disable', 'plugins', '--disable', 'remote_control',
        '--disable', 'browser_use', '--disable', 'in_app_browser', '--disable', 'multi_agent_v2',
      ]
      : ['-c', 'cli_auth_credentials_store="file"']),
  ];
}

export function agyEnvironment(profile: string, useHostCli = false): NodeJS.ProcessEnv {
  const env = { ...cliEnvironment(), GEMINI_HOME: profile };
  return useHostCli
    ? { ...env, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }
    : { ...env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
}

export function agyArguments(profile: string): string[] {
  return ['acp', '--gemini-dir', profile, '--app-data-dir', AGY_DATA_DIR, '--disable-telemetry'];
}

export async function agyExecutable(): Promise<string> {
  const installed = join(homedir(), '.local', 'bin', 'agy');
  const executable = process.env.WORKLITE_AGY_BIN || (existsSync(installed) ? installed : 'agy');
  const version = await new Promise<string>((resolve, reject) => {
    execFile(executable, ['--version'], { timeout: 5_000, env: cliEnvironment() }, (error, stdout) => {
      if (error) reject(new SubscriptionCliError('Install the official Antigravity CLI on the WorkLite server.', 503));
      else resolve(stdout.trim());
    });
  });
  const match = /^(?:agy\s+)?v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match || Number(match[1]) === 0 || (Number(match[1]) === 1 && Number(match[2]) < 5) ||
    (Number(match[1]) === 1 && Number(match[2]) === 5 && Number(match[3]) < 16)) {
    throw new SubscriptionCliError('Antigravity CLI 1.5.16 or later is required for isolated subscription sign-ins.', 503);
  }
  return executable;
}

export type SubscriptionRpc = ReturnType<typeof openSubscriptionCli>;

const CLIENT = { name: 'worklite', title: 'WorkLite', version: '1.0.0' };

export async function initializeCodex(rpc: SubscriptionRpc): Promise<void> {
  await rpc.call('initialize', { clientInfo: CLIENT, capabilities: { experimentalApi: true } });
  rpc.notify('initialized', {});
}

export async function initializeAgy(rpc: SubscriptionRpc): Promise<void> {
  const initialized = await rpc.call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: CLIENT });
  if (initialized.protocolVersion !== 1) throw new SubscriptionCliError('Antigravity must support ACP protocol version 1.', 503);
}

export async function codexAccount(rpc: SubscriptionRpc, useHostCli: boolean): Promise<{ label: string; identity: string }> {
  const result = await rpc.call('account/read', { refreshToken: false });
  const account = jsonObject(result.account);
  if (account.type !== 'chatgpt' || typeof account.email !== 'string' || !account.email) {
    throw useHostCli ? cliNotSignedIn('Codex') : new SubscriptionCliError('Codex did not identify the signed-in ChatGPT account.');
  }
  const workspace = jsonObject(result.workspaceRouting).chatgptAccountId;
  return { label: account.email, identity: `${account.email.toLowerCase()}/${typeof workspace === 'string' ? workspace : ''}` };
}

export async function codexToolOverrides(rpc: SubscriptionRpc, cwd: string): Promise<JsonObject> {
  // The host's credentials are shared with Codex, but the turn only uses WorkLite tools.
  const { config } = await rpc.call('config/read', { cwd, includeLayers: false });
  const servers = Object.keys(jsonObject(jsonObject(config).mcp_servers));
  return { mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])) };
}

export async function codexModels(rpc: SubscriptionRpc): Promise<string[]> {
  const result = await rpc.call('model/list', { limit: 100, includeHidden: false });
  return [...new Set((Array.isArray(result.data) ? result.data : []).map(jsonObject)
    .flatMap(({ model, hidden }) => typeof model === 'string' && model && !hidden ? [model] : []))];
}

export function agyModels(session: JsonObject): string[] {
  const options = Array.isArray(session.configOptions) ? session.configOptions.map(jsonObject) : [];
  const modelConfig = options.find((option) => option.id === 'model' || option.category === 'model');
  const models: string[] = [];
  function collect(values: unknown) {
    if (!Array.isArray(values)) return;
    for (const value of values) {
      const item = jsonObject(value);
      const name = item.modelId ?? item.value;
      if (typeof name === 'string' && name) models.push(name);
      collect(item.options);
    }
  }
  collect(jsonObject(session.models).availableModels);
  collect(modelConfig?.options);
  if (typeof modelConfig?.currentValue === 'string') models.push(modelConfig.currentValue);
  return [...new Set(models)];
}

export function codexQuotas(data: unknown): SubscriptionAccount['quota'] {
  const windows = jsonObject(data);
  return [windows.primary, windows.secondary].map(jsonObject).flatMap(({ usedPercent, windowDurationMins, resetsAt }) => {
    if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || typeof windowDurationMins !== 'number' || windowDurationMins <= 0) return [];
    const name = windowDurationMins === 10_080 ? 'Week' : windowDurationMins % 60 === 0 ? `${windowDurationMins / 60}h` : `${windowDurationMins}min`;
    const reset = typeof resetsAt === 'number' ? new Date(resetsAt * 1000) : undefined;
    return [{ name, remaining: Math.max(0, Math.min(100, 100 - usedPercent)), ...(!reset || Number.isNaN(reset.getTime()) ? {} : { resetsAt: reset.toISOString() }) }];
  });
}
