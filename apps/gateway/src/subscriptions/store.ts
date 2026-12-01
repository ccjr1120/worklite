import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SUBSCRIPTION_PROVIDERS, type SubscriptionAccount, type SubscriptionProvider } from '@worklite/contracts';
import { gatewayDatabasePath } from '../worklite/data-path.ts';
import { hasCodexCredentials } from './cli.ts';
import { SubscriptionCliError } from './rpc.ts';

export type SubscriptionProfile = SubscriptionAccount & {
  models: string[];
  identity: string;
  createdAt: number;
};

const leased = new Set<string>();
const writing = new Set<string>();
type SubscriptionUsage = Partial<Pick<SubscriptionAccount, 'quota' | 'resetCredits'>> & { refreshAfter?: number };
const usageByAccount = new Map<string, SubscriptionUsage>();
const profileId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function subscriptionDirectory(id?: string): string {
  const directory = join(dirname(gatewayDatabasePath()), 'subscriptions');
  if (id === undefined) return directory;
  if (!profileId.test(id)) throw new SubscriptionCliError('Invalid subscription account ID.', 400);
  return join(directory, id);
}

export async function createSubscriptionProfile(): Promise<string> {
  const id = randomUUID();
  await mkdir(subscriptionDirectory(id), { recursive: true, mode: 0o700 });
  return id;
}

export async function readSubscriptionProfile(id: string): Promise<SubscriptionProfile | undefined> {
  const directory = subscriptionDirectory(id);
  try {
    const profile = JSON.parse(await readFile(join(directory, 'account.json'), 'utf8')) as SubscriptionProfile;
    if (profile.id !== id || !SUBSCRIPTION_PROVIDERS.includes(profile.provider)) {
      throw new SubscriptionCliError('The subscription account profile is invalid.', 503);
    }
    if (profile.provider === 'codex' && !await hasCodexCredentials(join(directory, 'auth'))) return undefined;
    const quota = profile.provider === 'codex' ? usageByAccount.get(id)?.quota : undefined;
    return { ...profile, quota: quota ?? profile.quota };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function writeSubscriptionProfile(profile: SubscriptionProfile): Promise<void> {
  const directory = subscriptionDirectory(profile.id);
  const temporary = join(directory, `account.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(profile), { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(directory, 'account.json'));
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function subscriptionProfiles(): Promise<SubscriptionProfile[]> {
  let ids: string[];
  try { ids = await readdir(subscriptionDirectory()); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const profiles = await Promise.all(ids.filter((id) => profileId.test(id)).map(readSubscriptionProfile));
  return profiles.filter((profile): profile is SubscriptionProfile => profile !== undefined).sort((a, b) => a.createdAt - b.createdAt);
}

export function subscriptionUsage(id: string): SubscriptionUsage | undefined {
  return usageByAccount.get(id);
}

export function updateSubscriptionUsage(id: string, usage: SubscriptionUsage): void {
  usageByAccount.set(id, { ...usageByAccount.get(id), ...usage });
}

export function claimSubscription(id: string): (() => void) | undefined {
  if (leased.has(id) || writing.has(id)) return undefined;
  leased.add(id);
  return () => leased.delete(id);
}

export async function changeSubscription(id: unknown, action: unknown): Promise<void> {
  if (typeof id !== 'string' || (typeof action !== 'string' || !['enable', 'disable', 'remove'].includes(action))) {
    throw new SubscriptionCliError('An account and a valid action are required.', 400);
  }
  if (writing.has(id)) throw new SubscriptionCliError('This account is already being updated.', 409);
  if (action === 'remove' && leased.has(id)) throw new SubscriptionCliError('This account has a CLI request in progress.', 409);
  writing.add(id);
  try {
    const profile = await readSubscriptionProfile(id);
    if (!profile) throw new SubscriptionCliError('Subscription account not found.', 404);
    if (action === 'remove') {
      await rm(subscriptionDirectory(id), { recursive: true });
      usageByAccount.delete(id);
    } else {
      await writeSubscriptionProfile({ ...profile, enabled: action === 'enable' });
    }
  } finally {
    writing.delete(id);
  }
}

export function subscriptionProvider(value: unknown): value is SubscriptionProvider {
  return SUBSCRIPTION_PROVIDERS.some((provider) => provider === value);
}
