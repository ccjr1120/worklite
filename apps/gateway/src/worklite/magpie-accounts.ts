import {
  MAGPIE_SUBSCRIPTION_PROVIDERS, type MagpieSignIn, type MagpieSubscriptionAccount,
  type MagpieSubscriptionAction, type MagpieSubscriptionProvider,
} from '@worklite/contracts';
import { invalidateMagpieModels, MagpieError, magpieJson } from '../magpie.ts';

const admin = '/v1/magpie/admin';
const actions = { enable: 'on', disable: 'off', remove: 'forget' } as const;

type NativeAccount = {
  pin: string;
  provider: MagpieSubscriptionProvider;
  kind: string;
  label: string;
  user: string;
  on: boolean;
};

type NativeQuota = {
  provider: string;
  user: string;
  windows?: Array<{ name: string; remaining?: number; resetsAt?: string; text?: boolean }>;
};

type NativeSignIn = MagpieSignIn & { pasteCode?: boolean; pasteCallback?: boolean };

async function accounts(): Promise<NativeAccount[]> {
  const { data } = await magpieJson<{ data: NativeAccount[] }>('/v1/magpie/accounts');
  return data.filter((account) => account.kind === 'account' &&
    MAGPIE_SUBSCRIPTION_PROVIDERS.includes(account.provider) && account.pin && account.user);
}

export async function magpieSubscriptionAccounts(): Promise<MagpieSubscriptionAccount[]> {
  const [available, quotas] = await Promise.all([
    accounts(),
    magpieJson<{ data: NativeQuota[] }>('/v1/magpie/quotas').then(({ data }) => data).catch(() => []),
  ]);
  return available.map(({ pin, provider, label, user, on }) => ({
    id: pin,
    provider,
    label: label || user,
    enabled: on,
    quota: (quotas.find((quota) => quota.provider === provider && quota.user === user)?.windows ?? [])
      .flatMap(({ name, remaining, resetsAt, text }) => !text && typeof remaining === 'number' && Number.isFinite(remaining)
        ? [{ name, remaining, resetsAt }] : []),
  }));
}

export async function changeMagpieSubscription(id: unknown, action: unknown): Promise<void> {
  if (typeof id !== 'string' || !id || typeof action !== 'string' || !Object.hasOwn(actions, action)) {
    throw new MagpieError(400, 'An account and a valid action are required.');
  }
  const account = (await accounts()).find(({ pin }) => pin === id);
  if (!account) throw new MagpieError(404, 'Subscription account not found.');
  await magpieJson(`${admin}/login/${actions[action as MagpieSubscriptionAction]}`, { agent: account.provider, user: account.user });
  invalidateMagpieModels();
}

function signInPath(id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new MagpieError(400, 'Invalid sign-in session.');
  return `${admin}/signin/${id}`;
}

function signInView({ id, state, url, code, error, pasteCallback, pasteCode }: NativeSignIn): MagpieSignIn {
  const destination = url ? URL.parse(url) : null;
  if (state === 'done') invalidateMagpieModels();
  return {
    id, state, code, error,
    url: destination?.protocol === 'https:' && !destination.username && !destination.password ? destination.href : undefined,
    paste: pasteCode ? 'code' : pasteCallback ? 'callback' : undefined,
  };
}

export async function startMagpieSignIn(provider: unknown): Promise<MagpieSignIn> {
  if (!MAGPIE_SUBSCRIPTION_PROVIDERS.includes(provider as MagpieSubscriptionProvider)) {
    throw new MagpieError(400, 'Unsupported subscription provider.');
  }
  return signInView(await magpieJson<NativeSignIn>(`${admin}/signin`, { agent: provider, linkOnly: true }));
}

export async function magpieSignIn(id: string): Promise<MagpieSignIn> {
  return signInView(await magpieJson<NativeSignIn>(signInPath(id)));
}

export async function completeMagpieSignIn(id: string, value: unknown): Promise<void> {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192) throw new MagpieError(400, 'A sign-in callback or code is required.');
  await magpieJson(`${signInPath(id)}/callback`, { url: value.trim() });
  invalidateMagpieModels();
}

export async function cancelMagpieSignIn(id: string): Promise<void> {
  await magpieJson(`${signInPath(id)}/cancel`, {});
}
