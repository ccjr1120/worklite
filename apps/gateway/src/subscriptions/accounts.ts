import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { SubscriptionAccount, SubscriptionProvider, SubscriptionSignIn } from '@worklite/contracts';
import { AGY_DATA_DIR, agyArguments, agyEnvironment, agyExecutable, agyModels, codexEnvironment, codexModels, codexQuotas, initializeAgy, initializeCodex } from './cli.ts';
import { deferred, jsonObject, openSubscriptionCli, SubscriptionCliError } from './rpc.ts';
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

function authPath(id: string): string {
  return join(subscriptionDirectory(id), 'auth');
}

async function codexSignIn(signIn: SignIn, profile: string, cwd: string): Promise<AccountDetails> {
  const completion = deferred<void>();
  void completion.promise.catch(() => undefined);
  const rpc = openSubscriptionCli('codex', ['app-server', '--listen', 'stdio://', '-c', 'cli_auth_credentials_store="file"'], cwd, codexEnvironment(profile),
    (method, params) => {
      if (method !== 'account/login/completed') return;
      if (params.success) completion.resolve();
      else completion.reject(new SubscriptionCliError('Codex sign-in did not complete.', 409));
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
    const started = await rpc.call('account/login/start', { type: 'chatgptDeviceCode' });
    const url = httpsUrl(started.verificationUrl, 'auth.openai.com');
    if (!url || typeof started.userCode !== 'string') throw new SubscriptionCliError('Codex did not return a device sign-in code.');
    signIn.view = { ...signIn.view, url, code: started.userCode };
    await completion.promise;
    signal.throwIfAborted();
    const account = jsonObject((await rpc.call('account/read', { refreshToken: false })).account);
    if (account.type !== 'chatgpt' || typeof account.email !== 'string' || !account.email) {
      throw new SubscriptionCliError('Codex did not identify the signed-in ChatGPT account.');
    }
    const auth = jsonObject(JSON.parse(await readFile(join(profile, 'auth.json'), 'utf8')));
    const workspace = jsonObject(auth.tokens).account_id;
    const [models, quota] = await Promise.all([
      codexModels(rpc),
      rpc.call('account/rateLimits/read', {}).then((r) => codexQuotas(r.rateLimits)).catch(() => []),
    ]);
    return { label: account.email, identity: `${account.email.toLowerCase()}/${typeof workspace === 'string' ? workspace : ''}`, models, quota };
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

async function antigravitySignIn(signIn: SignIn, profile: string, cwd: string): Promise<AccountDetails> {
  const executable = await agyExecutable();
  await antigravityLogin(signIn, executable, profile, cwd);
  const appData = join(profile, AGY_DATA_DIR);
  const state = jsonObject(JSON.parse(await readFile(join(appData, 'antigravity-oauth-token'), 'utf8')));
  if (typeof state.id_token_email !== 'string' || !state.id_token_email || !state.token) {
    throw new SubscriptionCliError('Antigravity did not create an isolated Google sign-in.');
  }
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
  const rpc = openSubscriptionCli(executable, [...agyArguments(profile), '--sandbox'], cwd, agyEnvironment(profile),
    () => undefined, async () => { throw new Error('Unexpected Antigravity sign-in request.'); }, () => undefined);
  const { signal } = signIn.controller;
  const cancel = () => void rpc.close();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    await initializeAgy(rpc);
    const models = agyModels(await rpc.call('session/new', { cwd, mcpServers: [] }));
    return { label: state.id_token_email, identity: state.id_token_email.toLowerCase(), models, quota: [] };
  } finally {
    signal.removeEventListener('abort', cancel);
    await rpc.close();
  }
}

async function finishSignIn(signIn: SignIn, provider: SubscriptionProvider): Promise<void> {
  const { id } = signIn.view;
  const cwd = join(subscriptionDirectory(id), 'workspace');
  const profile = authPath(id);
  const deadline = setTimeout(() => signIn.controller.abort(new Error('Sign-in timed out.')), SIGN_IN_TIMEOUT);
  deadline.unref();
  try {
    await Promise.all([mkdir(profile, { mode: 0o700 }), mkdir(cwd, { mode: 0o700 })]);
    const account = provider === 'codex' ? await codexSignIn(signIn, profile, cwd) : await antigravitySignIn(signIn, profile, cwd);
    const { signal } = signIn.controller;
    signal.throwIfAborted();
    if (!account.models.length) throw new SubscriptionCliError('This subscription did not return any available models.', 409);
    const key = provider + '\0' + account.identity;
    const duplicate = () => new SubscriptionCliError('This subscription account is already connected.', 409);
    if (registering.has(key)) throw duplicate();
    registering.add(key);
    try {
      const existing = (await subscriptionProfiles()).some((saved) => saved.provider === provider && saved.identity === account.identity);
      if (existing) throw duplicate();
      signal.throwIfAborted();
      await writeSubscriptionProfile({ ...account, id, provider, enabled: true, createdAt: Date.now() });
      signal.throwIfAborted();
      signIn.view = { id, state: 'done' };
    } finally {
      registering.delete(key);
    }
  } catch (error) {
    if (signIn.view.state !== 'canceled') {
      signIn.view = { id, state: 'failed',
        error: error instanceof SubscriptionCliError ? error.message : 'Could not complete the isolated CLI sign-in.' };
    }
    await rm(subscriptionDirectory(id), { recursive: true, force: true }).catch(() => undefined);
  } finally {
    clearTimeout(deadline);
    const forget = setTimeout(() => signIns.delete(id), SIGN_IN_TIMEOUT);
    forget.unref();
  }
}

export async function startSubscriptionSignIn(provider: unknown): Promise<SubscriptionSignIn> {
  if (!subscriptionProvider(provider)) throw new SubscriptionCliError('Unsupported subscription provider.', 400);
  const id = await createSubscriptionProfile();
  const signIn: SignIn = { view: { id, state: 'waiting' }, controller: new AbortController(), done: Promise.resolve() };
  signIns.set(id, signIn);
  signIn.done = finishSignIn(signIn, provider);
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
