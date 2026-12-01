import { get } from 'node:http';
import { SubscriptionCliError } from './rpc.ts';

type Authorization = { url: string; redirect: URL; state: string };

const GOOGLE_REDIRECT = 'https://antigravity.google/oauth-callback';

function parameter(url: URL, name: string): string | undefined {
  const values = url.searchParams.getAll(name);
  return values.length === 1 && values[0] ? values[0] : undefined;
}

function authorization(value: unknown, endpoint: string): Authorization | undefined {
  if (typeof value !== 'string' || value.length > 16_384 || /\s/.test(value)) return undefined;
  const url = URL.parse(value);
  if (!url || url.origin + url.pathname !== endpoint || url.username || url.password || url.hash
    || parameter(url, 'response_type') !== 'code') return undefined;
  const state = parameter(url, 'state');
  const redirect = URL.parse(parameter(url, 'redirect_uri') ?? '');
  if (!state || !redirect || redirect.username || redirect.password || redirect.search || redirect.hash) return undefined;
  return { url: url.href, redirect, state };
}

export function codexAuthorization(value: unknown): Authorization | undefined {
  const auth = authorization(value, 'https://auth.openai.com/oauth/authorize');
  if (!auth || auth.redirect.protocol !== 'http:' || auth.redirect.hostname !== '127.0.0.1'
    || Number(auth.redirect.port) < 1024 || auth.redirect.pathname !== '/auth/callback') return undefined;
  return auth;
}

export function antigravityAuthorization(value: unknown): Authorization | undefined {
  const auth = authorization(value, 'https://accounts.google.com/o/oauth2/auth');
  return auth?.redirect.href === GOOGLE_REDIRECT ? auth : undefined;
}

function authorizationCallback(auth: Authorization, value: string): URL | undefined {
  const callback = URL.parse(value);
  if (!callback || callback.origin !== auth.redirect.origin || callback.pathname !== auth.redirect.pathname
    || callback.username || callback.password || callback.hash
    || parameter(callback, 'state') !== auth.state || !parameter(callback, 'code')) return undefined;
  return callback;
}

export async function forwardCodexCallback(auth: Authorization, value: string, signal: AbortSignal): Promise<void> {
  const callback = authorizationCallback(auth, value);
  if (!callback) throw new SubscriptionCliError('Paste the complete callback URL for this Codex sign-in.', 400);
  await new Promise<void>((resolve, reject) => {
    const failure = () => reject(new SubscriptionCliError('Could not deliver the callback to the Codex sign-in.', 502));
    get({
      hostname: '127.0.0.1', port: auth.redirect.port, path: callback.pathname + callback.search,
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    }, (response) => {
      response.resume();
      const status = response.statusCode ?? 500;
      if (status >= 200 && status < 400) resolve();
      else failure();
    }).once('error', failure);
  });
}

export function antigravityLoginResponse(auth: Authorization, value: string): string {
  if (/^[\w./~-]{1,2048}$/.test(value) || authorizationCallback(auth, value)) return value;
  throw new SubscriptionCliError('Paste the Antigravity sign-in code or the complete callback URL for this sign-in.', 400);
}
