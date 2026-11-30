import { spawn } from 'node:child_process';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { SubscriptionAccount, SubscriptionProvider, SubscriptionSignIn, SubscriptionSignInMethod } from '@worklite/contracts';
import {
  AGY_DATA_DIR, agyArguments, agyEnvironment, agyExecutable, agyModels,
  codexAccount, codexArguments, codexEnvironment, codexModels, codexQuotas, initializeAgy, initializeCodex,
} from './cli.ts';
import { codexDeviceAuthDisabled, deferred, jsonObject, openSubscriptionCli, SubscriptionCliError } from './rpc.ts';
import { createSubscriptionProfile, subscriptionDirectory, subscriptionProfiles, subscriptionProvider, writeSubscriptionProfile, type SubscriptionProfile } from './store.ts';

type SignIn = {
  view: SubscriptionSignIn;
  controller: AbortController;
  done: Promise<void>;
  submit?: (value: string) => void;
};

type AccountDetails = Pick<SubscriptionProfile, 'label' | 'identity' | 'models' | 'quota'>;
const signIns = new Map<string, SignIn>();
const registering = new Set<string>();
const SIGN_IN_TIMEOUT = 10 * 60_000;

export async function subscriptionAccounts(): Promise<SubscriptionAccount[]> {
  return (await subscriptionProfiles()).map(({ id, provider, label, enabled, quota }) => ({ id, provider, label, enabled, quota }));
}

function httpsUrl(value: unknown, host: string): string | undefined {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return url?.protocol === 'https:' && url.hostname === host && !url.username && !url.password ? url.href : undefined;
}

async function codexSignIn(signIn: SignIn, profile: string, cwd: string, useHostCli: boolean): Promise<AccountDetails> {
  const completion = deferred<void>();
  void completion.promise.catch(() => undefined);
  const rpc = openSubscriptionCli('codex', codexArguments(useHostCli), cwd, codexEnvironment(profile, useHostCli),
    (method, params) => {
      if (method !== 'account/login/completed') return;
      if (params.success) completion.resolve();
      else completion.reject(codexDeviceAuthDisabled(params.error) ?? new SubscriptionCliError('Codex sign-in did not complete.', 409));
    },
    async () => { throw new Error('Unexpected Codex sign-in request.'); },
    completion.reject,
  );
  const { signal } = signIn.controller;
  const cancel = () => { completion.reject(signal.reason); void rpc.close(); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    await initializeCodex(rpc);
    if (!useHostCli) {
      const started = await rpc.call('account/login/start', { type: 'chatgptDeviceCode' });
      const url = httpsUrl(started.verificationUrl, 'auth.openai.com');
      if (!url || typeof started.userCode !== 'string') throw new SubscriptionCliError('Codex did not return a device sign-in code.');
      signIn.view = { ...signIn.view, url, code: started.userCode };
      await completion.promise;
      signal.throwIfAborted();
      await access(join(profile, 'auth.json'));
    }
    const account = await codexAccount(rpc, useHostCli);
    const [models, quota] = await Promise.all([
      codexModels(rpc),
      rpc.call('account/rateLimits/read', {}).then((r) => codexQuotas(r.rateLimits)).catch(() => []),
    ]);
    return { ...account, models, quota };
  } finally {
    signal.removeEventListener('abort', cancel);
    await rpc.close();
  }
}

async function antigravityLogin(signIn: SignIn, executable: string, profile: string, cwd: string): Promise<void> {
  const { signal } = signIn.controller;
  signal.throwIfAborted();
  // The CLI's terminal auth flow prints the authorization URL and waits for the code on stdin.
  const child = spawn(executable, [...agyArguments(profile), '--login'], {
    cwd, env: { ...agyEnvironment(profile), SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 2' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let captured = '';
  function output(chunk: Buffer) {
    if (signIn.view.url || signal.aborted) return;
    captured = (captured + chunk.toString()).slice(-32_768);
    const match = /https:\/\/accounts\.google\.com\/[^\s<>"']+/.exec(stripVTControlCharacters(captured));
    const url = httpsUrl(match?.[0], 'accounts.google.com');
    if (url) signIn.view = { ...signIn.view, url, paste: 'code' };
  }
  child.stdout.on('data', output);
  child.stderr.on('data', output);
  child.stdin.on('error', () => { /* Process exit reports the sign-in result. */ });
  signIn.submit = (value) => {
    child.stdin.write(value + '\n');
    signIn.view = { id: signIn.view.id, state: 'waiting' };
  };
  let kill: NodeJS.Timeout | undefined;
  const cancel = () => {
    child.kill('SIGTERM');
    kill = setTimeout(() => child.kill('SIGKILL'), 2_000);
    kill.unref();
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', () => reject(new SubscriptionCliError('Could not start Antigravity terminal sign-in.', 503)));
      child.once('close', (code) => code === 0 ? resolve() : reject(new SubscriptionCliError('Antigravity sign-in did not complete.', 409)));
    });
    signal.throwIfAborted();
  } finally {
    if (kill) clearTimeout(kill);
    signal.removeEventListener('abort', cancel);
    signIn.submit = undefined;
  }
}

async function antigravityAccount(appData: string) {
  const state = jsonObject(JSON.parse(await readFile(join(appData, 'antigravity-oauth-token'), 'utf8')));
  if (typeof state.id_token_email !== 'string' || !state.id_token_email || !state.token) {
    throw new SubscriptionCliError('Antigravity did not create an isolated Google sign-in.');
  }
  return { label: state.id_token_email, identity: state.id_token_email.toLowerCase() };
}

async function antigravitySignIn(signIn: SignIn, profile: string, cwd: string, useHostCli: boolean): Promise<AccountDetails> {
  const executable = await agyExecutable();
  const appData = join(profile, AGY_DATA_DIR);
  if (useHostCli) await mkdir(appData, { mode: 0o700 });
  else await antigravityLogin(signIn, executable, profile, cwd);
  // ACP validates the cached keyring login through session/new and does not expose the user's email.
  const account = useHostCli ? { label: 'Antigravity CLI', identity: 'host-cli' } : await antigravityAccount(appData);
  const settingsPath = join(appData, 'settings.json');
  const settings = await readFile(settingsPath, 'utf8').then((contents) => jsonObject(JSON.parse(contents)), (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
  // A subscription turn exposes only the tools supplied by the WorkLite caller.
  await writeFile(settingsPath, JSON.stringify({
    ...settings, agentMode: '', toolPermission: 'request-review',
    permissions: {
      allow: ['mcp(worklite/*)'],
      deny: ['command(*)', 'unsandboxed(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'],
    },
  }), { mode: 0o600 });
  const rpc = openSubscriptionCli(executable, [...agyArguments(profile), '--sandbox', '--include-default-customizations=false'],
    cwd, agyEnvironment(profile, useHostCli),
    () => undefined, async () => { throw new Error('Unexpected Antigravity sign-in request.'); }, () => undefined);
  const { signal } = signIn.controller;
  const cancel = () => void rpc.close();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    await initializeAgy(rpc);
    const models = agyModels(await rpc.call('session/new', { cwd, mcpServers: [] }));
    return { ...account, models, quota: [] };
  } finally {
    signal.removeEventListener('abort', cancel);
    await rpc.close();
  }
}

async function finishSignIn(signIn: SignIn, provider: SubscriptionProvider, method: SubscriptionSignInMethod): Promise<void> {
  const { id } = signIn.view;
  const cwd = join(subscriptionDirectory(id), 'workspace');
  const profile = join(subscriptionDirectory(id), 'auth');
  const useHostCli = method === 'cli';
  const deadline = setTimeout(() => signIn.controller.abort(new Error('Sign-in timed out.')), SIGN_IN_TIMEOUT);
  deadline.unref();
  try {
    await Promise.all([mkdir(profile, { mode: 0o700 }), mkdir(cwd, { mode: 0o700 })]);
    const signInWithProvider = provider === 'codex' ? codexSignIn : antigravitySignIn;
    const account = await signInWithProvider(signIn, profile, cwd, useHostCli);
    const { signal } = signIn.controller;
    signal.throwIfAborted();
    if (!account.models.length) throw new SubscriptionCliError('This subscription did not return any available models.', 409);
    const keys = [provider + '\0' + account.identity];
    if (useHostCli) keys.push(provider + '\0');
    const duplicate = () => new SubscriptionCliError('This subscription account is already connected.', 409);
    if (keys.some((key) => registering.has(key))) throw duplicate();
    for (const key of keys) registering.add(key);
    try {
      const existing = (await subscriptionProfiles()).some((saved) => saved.provider === provider &&
        (saved.identity === account.identity || (useHostCli && saved.hostCli)));
      if (existing) throw duplicate();
      signal.throwIfAborted();
      await writeSubscriptionProfile({ ...account, id, provider, enabled: true, createdAt: Date.now(), ...(useHostCli ? { hostCli: true } : {}) });
      signal.throwIfAborted();
      signIn.view = { id, state: 'done' };
    } finally {
      for (const key of keys) registering.delete(key);
    }
  } catch (error) {
    if (signIn.view.state !== 'canceled') {
      const detail = error instanceof SubscriptionCliError ? error : undefined;
      signIn.view = { id, state: 'failed',
        error: detail?.message ?? 'Could not complete the CLI sign-in.', errorCode: detail?.signInError };
    }
    await rm(subscriptionDirectory(id), { recursive: true, force: true }).catch(() => undefined);
  } finally {
    clearTimeout(deadline);
    const forget = setTimeout(() => signIns.delete(id), SIGN_IN_TIMEOUT);
    forget.unref();
  }
}

export async function startSubscriptionSignIn(provider: unknown, method: unknown): Promise<SubscriptionSignIn> {
  if (!subscriptionProvider(provider)) throw new SubscriptionCliError('Unsupported subscription provider.', 400);
  if (method !== 'authorize' && method !== 'cli') throw new SubscriptionCliError('Unsupported sign-in method.', 400);
  const id = await createSubscriptionProfile();
  const signIn: SignIn = { view: { id, state: 'waiting' }, controller: new AbortController(), done: Promise.resolve() };
  signIns.set(id, signIn);
  signIn.done = finishSignIn(signIn, provider, method);
  return signIn.view;
}

function getSignIn(id: string): SignIn {
  const signIn = signIns.get(id);
  if (!signIn) throw new SubscriptionCliError('Subscription sign-in not found.', 404);
  return signIn;
}

export async function subscriptionSignIn(id: string): Promise<SubscriptionSignIn> {
  return getSignIn(id).view;
}

export function completeSubscriptionSignIn(id: string, value: unknown): void {
  const signIn = getSignIn(id);
  if (signIn.view.state !== 'waiting' || !signIn.view.paste || !signIn.submit) throw new SubscriptionCliError('No sign-in code is expected.', 409);
  if (typeof value !== 'string' || !/^[\x21-\x7E]{1,8192}$/.test(value.trim())) {
    throw new SubscriptionCliError('A valid sign-in code is required.', 400);
  }
  signIn.submit(value.trim());
}

export async function cancelSubscriptionSignIn(id: string): Promise<void> {
  const signIn = getSignIn(id);
  if (signIn.view.state === 'waiting') {
    signIn.view = { id, state: 'canceled' };
    signIn.controller.abort();
  }
  await signIn.done;
}

export async function closeSubscriptionSignIns(): Promise<void> {
  await Promise.all([...signIns.keys()].map(cancelSubscriptionSignIn));
}
