import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { SubscriptionSignInError } from '@worklite/contracts';

export type JsonObject = Record<string, unknown>;

export function jsonObject(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

export function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

type RpcId = number | string;
type PendingCall = { method: string; finish: (error: Error | undefined, result?: unknown) => void };

export class SubscriptionCliError extends Error {
  readonly status: number;
  readonly signInError?: SubscriptionSignInError;

  constructor(message: string, status = 502, signInError?: SubscriptionSignInError) {
    super(message);
    this.status = status;
    this.signInError = signInError;
  }
}

export function codexDeviceAuthDisabled(message: unknown): SubscriptionCliError | undefined {
  if (typeof message === 'string' && /enable device code sign-in.*ChatGPT Security Settings/i.test(message)) {
    return new SubscriptionCliError('Enable device code sign-in in ChatGPT Security Settings or use the signed-in Codex CLI.', 409, 'deviceCodeDisabled');
  }
}

export function cliNotSignedIn(executable: string): SubscriptionCliError {
  return new SubscriptionCliError(`Sign in to the ${executable} CLI as the user running WorkLite, then try again.`, 409, 'cliNotSignedIn');
}

export function openSubscriptionCli(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  onNotice: (method: string, params: JsonObject) => void,
  onRequest: (method: string, params: JsonObject) => Promise<unknown>,
  onFailure: (error: Error) => void,
) {
  const child = spawn(executable, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const pending = new Map<RpcId, PendingCall>();
  const lines = createInterface({ input: child.stdout });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let sequence = 0;
  let failure: Error | undefined;
  let closing = false;

  function fail(error: Error) {
    if (failure || closing) return;
    failure = error;
    for (const { finish } of pending.values()) finish(error);
    onFailure(error);
  }

  function send(message: JsonObject) {
    if (failure || closing) return;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  child.once('error', (error: NodeJS.ErrnoException) => {
    fail(new SubscriptionCliError(error.code === 'ENOENT'
      ? `Install the official ${executable} CLI on the WorkLite server.`
      : `Could not start the ${executable} CLI.`, 503));
  });
  child.stdin.on('error', () => fail(new SubscriptionCliError(`The ${executable} CLI stopped accepting requests.`)));
  child.once('close', () => fail(new SubscriptionCliError(`The ${executable} CLI exited before finishing the request.`)));

  lines.on('line', (line) => {
    let message: JsonObject;
    try { message = jsonObject(JSON.parse(line)); } catch { return; }
    const id = typeof message.id === 'number' || typeof message.id === 'string' ? message.id : undefined;
    if (typeof message.method === 'string') {
      const method = message.method;
      const params = jsonObject(message.params);
      if (id === undefined) {
        try { onNotice(method, params); }
        catch (error) { fail(error instanceof Error ? error : new SubscriptionCliError('Invalid CLI notification.')); }
      } else {
        void Promise.resolve().then(() => onRequest(method, params)).then(
          (result) => send({ id, result }),
          () => send({ id, error: { code: -32000, message: 'The WorkLite request was denied or cancelled.' } }),
        );
      }
    } else if (id !== undefined) {
      const call = pending.get(id);
      if (!call) return;
      if (message.error !== undefined) {
        const detail = jsonObject(message.error).message;
        const signInError = call.method === 'account/login/start' ? codexDeviceAuthDisabled(detail) : undefined;
        if (call.method === 'session/new' && typeof detail === 'string' && /authentication required/i.test(detail)) {
          call.finish(cliNotSignedIn('Antigravity'));
          return;
        }
        const quota = typeof detail === 'string' && /quota|rate.limit|usage limit|too many requests/i.test(detail);
        call.finish(signInError ?? new SubscriptionCliError(quota
          ? `The ${executable} CLI reported a subscription limit.`
          : `The ${executable} CLI rejected a request.`, quota ? 429 : 502));
      } else call.finish(undefined, message.result);
    }
  });

  return {
    notify: (method: string, params: unknown) => send({ method, params }),
    call(method: string, params: unknown, timeoutMs = 30_000): Promise<JsonObject> {
      if (failure || closing) return Promise.reject(failure ?? new SubscriptionCliError('The CLI session has ended.'));
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const finish: PendingCall['finish'] = (error, result) => {
          clearTimeout(timer);
          pending.delete(id);
          if (error) reject(error);
          else resolve(jsonObject(result));
        };
        const timer = setTimeout(() => finish(new SubscriptionCliError(`The ${executable} CLI timed out during ${method}.`, 504)), timeoutMs);
        timer.unref();
        pending.set(id, { method, finish });
        send({ id, method, params });
      });
    },
    async close() {
      if (!closing) {
        closing = true;
        for (const { finish } of pending.values()) finish(new SubscriptionCliError('The CLI session has ended.'));
        lines.close();
        child.stdin.end();
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 2_000);
        timer.unref();
        void closed.then(() => clearTimeout(timer));
      }
      await closed;
    },
  };
}
