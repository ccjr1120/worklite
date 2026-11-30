import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SubscriptionAccount } from '@worklite/contracts';
import { jsonObject, openSubscriptionCli, type JsonObject, SubscriptionCliError } from './rpc.ts';

export const AGY_DATA_DIR = 'antigravity-acp';
const execFileAsync = promisify(execFile);

export function cliEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|TMPDIR|TEMP|TMP|LANG|LC_.*|.*_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_(FILE|DIR))$/i.test(name)));
}

export function codexEnvironment(profile: string): NodeJS.ProcessEnv {
  return { ...cliEnvironment(), CODEX_HOME: profile };
}

export function codexArguments(): string[] {
  return ['app-server', '--listen', 'stdio://', '-c', 'cli_auth_credentials_store="file"'];
}

export async function hasCodexCredentials(profile: string): Promise<boolean> {
  const credentials = await lstat(join(profile, 'auth.json')).catch(() => undefined);
  return credentials?.isFile() ?? false;
}

export function agyEnvironment(profile: string): NodeJS.ProcessEnv {
  return {
    ...cliEnvironment(),
    GEMINI_HOME: profile,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
  };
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

export async function codexAccount(rpc: SubscriptionRpc): Promise<{ label: string; identity: string }> {
  const result = await rpc.call('account/read', { refreshToken: false });
  const account = jsonObject(result.account);
  if (account.type !== 'chatgpt' || typeof account.email !== 'string' || !account.email) {
    throw new SubscriptionCliError('Codex did not identify the signed-in ChatGPT account.');
  }
  const workspace = jsonObject(result.workspaceRouting).chatgptAccountId;
  return { label: account.email, identity: `${account.email.toLowerCase()}/${typeof workspace === 'string' ? workspace : ''}` };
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

export async function readAgyQuotas(profile: string): Promise<SubscriptionAccount['quota']> {
  const appData = join(profile, AGY_DATA_DIR);
  const credentials = await lstat(join(appData, 'antigravity-oauth-token')).catch(() => undefined);
  if (!credentials?.isFile()) return [];
  const executable = await agyExecutable();
  const directory = await mkdtemp(join(tmpdir(), 'worklite-agy-usage-'));
  try {
    // The standalone usage command resolves its data beneath its home directory.
    const gemini = join(directory, '.gemini');
    await mkdir(gemini, { mode: 0o700 });
    await symlink(appData, join(gemini, 'antigravity-cli'), 'junction');
    const usage = execFileAsync(executable, [
      '-p', '/usage', '--output-format', 'json', '--print-timeout', '15s', '--sandbox', '--log-file', join(directory, 'usage.log'),
    ], {
      cwd: directory, timeout: 18_000, maxBuffer: 256_000, killSignal: 'SIGKILL',
      env: { ...agyEnvironment(gemini), HOME: directory, USERPROFILE: directory, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
    usage.child.stdin?.end();
    const { stdout } = await usage;
    const result = jsonObject(JSON.parse(stdout));
    const command = jsonObject(result.command);
    const groups = jsonObject(command.data).groups;
    if (result.status !== 'SUCCESS' || result.num_turns !== 0 || result.conversation_id !== '' ||
      command.name !== 'usage' || !Array.isArray(groups)) return [];
    return groups.flatMap((group) => {
      const { name, buckets } = jsonObject(group);
      if (typeof name !== 'string' || !name || !Array.isArray(buckets)) return [];
      return buckets.flatMap((bucket) => {
        const { window, remaining_fraction: remaining, reset_time: resetTime } = jsonObject(bucket);
        if (typeof window !== 'string' || !window || typeof remaining !== 'number' || !Number.isFinite(remaining)) return [];
        const reset = typeof resetTime === 'string' ? Date.parse(resetTime) : NaN;
        return [{ name: `${name} · ${window}`, remaining: Math.min(100, Math.max(0, remaining * 100)),
          ...(Number.isFinite(reset) && reset > 0 ? { resetsAt: new Date(reset).toISOString() } : {}) }];
      });
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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

export function codexResetCredits(data: unknown): SubscriptionAccount['resetCredits'] {
  const { availableCount, credits } = jsonObject(data);
  if (typeof availableCount !== 'number' || !Number.isSafeInteger(availableCount) || availableCount < 0) return undefined;
  if (availableCount === 0 || !Array.isArray(credits)) return { availableCount };
  const now = Date.now();
  let nextExpiry = Infinity;
  for (const credit of credits) {
    const { status, expiresAt } = jsonObject(credit);
    if (status !== 'available' || typeof expiresAt !== 'number') continue;
    const timestamp = expiresAt * 1000;
    if (timestamp > now && timestamp < nextExpiry) nextExpiry = timestamp;
  }
  const date = new Date(nextExpiry);
  return { availableCount, nextExpiresAt: Number.isFinite(date.getTime()) ? date.toISOString() : undefined };
}
