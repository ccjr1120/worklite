import { spawn } from 'node:child_process';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import type { SubscriptionAccount, SubscriptionProvider, SubscriptionSignIn, SubscriptionSignInMethod } from '@worklite/contracts';
import {
  AGY_DATA_DIR, agyArguments, agyEnvironment, agyExecutable, agyModels,
  codexAccount, codexArguments, codexEnvironment, codexModels, codexQuotas, initializeAgy, initializeCodex, linkCodexCredentials,
} from './cli.ts';
import { antigravityAuthorization, antigravityLoginResponse, codexAuthorization, forwardCodexCallback } from './oauth.ts';
import { deferred, jsonObject, openSubscriptionCli, SubscriptionCliError, type JsonObject } from './rpc.ts';
import { createSubscriptionProfile, subscriptionDirectory, subscriptionProfiles, subscriptionProvider, writeSubscriptionProfile, type SubscriptionProfile } from './store.ts';

type SignIn = {
  view: SubscriptionSignIn;
  controller: AbortController;
  done: Promise<void>;
  submit?: (value: string) => Promise<void>;
  submitting?: boolean;
};

type AccountDetails = Pick<SubscriptionProfile, 'label' | 'identity' | 'models' | 'quota'>;
const signIns = new Map<string, SignIn>();
const registering = new Set<string>();
const SIGN_IN_TIMEOUT = 10 * 60_000;
let codexBrowserSignInActive = false;

export async function subscriptionAccounts(): Promise<SubscriptionAccount[]> {
  return (await subscriptionProfiles()).map(({ id, provider, label, enabled, quota }) => ({ id, provider, label, enabled, quota }));
}

async function codexSignIn(signIn: SignIn, profile: string, cwd: string, useHostCli: boolean): Promise<AccountDetails> {
  if (useHostCli) await linkCodexCredentials(profile);
  const completion = deferred<void>();
  void completion.promise.catch(() => undefined);
  let loginId: string | undefined;
  let earlyCompletion: JsonObject | undefined;
  function complete(params: JsonObject) {
    if (params.loginId !== loginId) return;
    if (params.success === true) completion.resolve();
    else completion.reject(new SubscriptionCliError('Codex sign-in did not complete.', 409));
  }
  const rpc = openSubscriptionCli('codex', codexArguments(), cwd, codexEnvironment(profile),
    (method, params) => {
      if (method !== 'account/login/completed') return;
      if (loginId === undefined) earlyCompletion = params;
      else complete(params);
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
      const started = await rpc.call('account/login/start', { type: 'chatgpt' });
      const auth = codexAuthorization(started.authUrl);
      if (started.type !== 'chatgpt' || typeof started.loginId !== 'string' || !auth) {
        throw new SubscriptionCliError('Codex did not return a valid browser sign-in.');
      }
      loginId = started.loginId;
      if (earlyCompletion) complete(earlyCompletion);
      signIn.submit = (value) => forwardCodexCallback(auth, value, signal);
      signIn.view = { ...signIn.view, url: auth.url, paste: 'callback' };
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
    signIn.submit = undefined;
    signal.removeEventListener('abort', cancel);
    await rpc.close();
  }
}

async function antigravityLogin(signIn: SignIn, executable: string, profile: string, cwd: string): Promise<void> {
  const { signal } = signIn.controller;
  signal.throwIfAborted();
  // The CLI's terminal auth flow prints the authorization URL and waits for the code on stdin.
  const child = spawn(executable, [...agyArguments(profile), '--login'], {
    cwd, env: agyEnvironment(profile), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const stdout = createInterface({ input: child.stdout });
  const stderr = createInterface({ input: child.stderr });
  function output(line: string) {
    if (signIn.view.url || signal.aborted) return;
    const match = /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s<>"']+/.exec(stripVTControlCharacters(line));
    const auth = antigravityAuthorization(match?.[0]);
    if (!auth) return;
    signIn.submit = (value) => {
      const response = antigravityLoginResponse(auth, value);
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(response + '\n', (error) => {
          if (error) reject(new SubscriptionCliError('Could not deliver the Antigravity sign-in response.', 502));
          else resolve();
        });
      });
    };
    signIn.view = { ...signIn.view, url: auth.url, paste: 'code' };
  }
  stdout.on('line', output);
  stderr.on('line', output);
  child.stdin.on('error', () => { /* Process exit reports the sign-in result. */ });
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
    stdout.close();
    stderr.close();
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

async function antigravitySignIn(signIn: SignIn, profile: string, cwd: string): Promise<AccountDetails> {
  const executable = await agyExecutable();
  const appData = join(profile, AGY_DATA_DIR);
  await antigravityLogin(signIn, executable, profile, cwd);
  const account = await antigravityAccount(appData);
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
    cwd, agyEnvironment(profile),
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
  let reservedCodexBrowser = false;
  const deadline = setTimeout(() => signIn.controller.abort(new Error('Sign-in timed out.')), SIGN_IN_TIMEOUT);
  deadline.unref();
  try {
    if (provider === 'codex' && !useHostCli) {
      // Codex App Server uses a machine-wide browser callback port.
      if (codexBrowserSignInActive) throw new SubscriptionCliError('Finish the current Codex browser sign-in first.', 409);
      codexBrowserSignInActive = true;
      reservedCodexBrowser = true;
    }
    await Promise.all([mkdir(profile, { mode: 0o700 }), mkdir(cwd, { mode: 0o700 })]);
    const account = await (provider === 'codex'
      ? codexSignIn(signIn, profile, cwd, useHostCli)
      : antigravitySignIn(signIn, profile, cwd));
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
    if (reservedCodexBrowser) codexBrowserSignInActive = false;
    clearTimeout(deadline);
    const forget = setTimeout(() => signIns.delete(id), SIGN_IN_TIMEOUT);
    forget.unref();
  }
}

export async function startSubscriptionSignIn(provider: unknown, method: unknown): Promise<SubscriptionSignIn> {
  if (!subscriptionProvider(provider)) throw new SubscriptionCliError('Unsupported subscription provider.', 400);
  if (method !== 'authorize' && (provider !== 'codex' || method !== 'cli')) {
    throw new SubscriptionCliError('Unsupported sign-in method for this provider.', 400);
  }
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

export async function completeSubscriptionSignIn(id: string, value: unknown): Promise<void> {
  const signIn = getSignIn(id);
  const view = signIn.view;
  if (view.state !== 'waiting' || !view.paste || !signIn.submit || signIn.submitting) {
    throw new SubscriptionCliError('No sign-in response is expected.', 409);
  }
  if (typeof value !== 'string' || !/^[\x21-\x7E]{1,16384}$/.test(value.trim())) {
    throw new SubscriptionCliError('A valid sign-in response is required.', 400);
  }
  signIn.submitting = true;
  try {
    await signIn.submit(value.trim());
    if (signIn.view === view) signIn.view = { id, state: 'waiting' };
  } finally {
    signIn.submitting = false;
  }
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
