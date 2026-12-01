import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadStatusPanels } from './status-panel-config';
import { loadStatusProviders } from './provider-plugins';
import { BUILTIN_STATUS_PROVIDERS } from './providers';
import { githubActionsProvider, githubRunsUrl, mapGithubStatus } from './providers/github-actions';
import { StatusPanelsService } from './status-panels.service';
import type { HostNotificationsService } from '../notifications/host-notifications.service';

const builtins = new Map(BUILTIN_STATUS_PROVIDERS.map((provider) => [provider.type, provider]));
const panelYaml = (extra = '', id = 'deploys') => `
id: ${id}
title: Deploys
provider: github-actions
auth: { tokenEnv: TEST_STATUS_TOKEN }
rules:
  - { id: broke, when: { status: failed }, highlight: danger, notify: true }
items:
  - id: web
    title: Web
    source: { repo: acme/web, workflow: deploy.yml, branch: main }
${extra}`;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'status-panels-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.TEST_STATUS_TOKEN; vi.restoreAllMocks(); });

describe('panel config', () => {
  it('isolates invalid files and supports yaml, yml and json', () => {
    writeFileSync(join(dir, 'a.yaml'), panelYaml());
    writeFileSync(join(dir, 'b.json'), JSON.stringify({ id: 'json-one', title: 'J', provider: 'github-actions', items: [{ id: 'x', title: 'X', source: { repo: 'a/b', workflow: 'w.yml', branch: 'main' } }] }));
    writeFileSync(join(dir, 'c.yml'), 'id: Bad Id\n');
    writeFileSync(join(dir, 'd.yaml'), 'id: [unclosed\n  token: ghp_secretsecret');
    writeFileSync(join(dir, 'e.yaml'), panelYaml('', 'deploys'));
    writeFileSync(join(dir, 'f.yaml'), panelYaml().replace('acme/web', '../evil'));
    writeFileSync(join(dir, 'notes.txt'), 'ignored');
    const result = loadStatusPanels(dir, builtins);
    expect(result.panels.map((panel) => panel.id)).toEqual(['deploys', 'json-one']);
    expect(result.invalid.map((issue) => issue.file)).toEqual(['c.yml', 'd.yaml', 'e.yaml', 'f.yaml']);
    expect(result.invalid.find((issue) => issue.file === 'e.yaml')?.message).toContain('already used by a.yaml');
    expect(result.invalid.find((issue) => issue.file === 'f.yaml')?.message).toContain('repo must look like owner/repo');
    expect(JSON.stringify(result.invalid)).not.toContain('ghp_secretsecret');
  });

  it('rejects unknown providers, short refresh intervals and bad rules', () => {
    writeFileSync(join(dir, 'a.yaml'), panelYaml().replace('provider: github-actions', 'provider: nope'));
    writeFileSync(join(dir, 'b.yaml'), panelYaml('refreshSeconds: 5', 'two'));
    writeFileSync(join(dir, 'c.yaml'), panelYaml().replace('when: { status: failed }', 'when: { field: sha }').replace('id: deploys', 'id: three'));
    const { invalid } = loadStatusPanels(dir, builtins);
    expect(invalid.map((issue) => issue.file)).toEqual(['a.yaml', 'b.yaml', 'c.yaml']);
  });

  it('returns nothing for a missing directory', () => {
    expect(loadStatusPanels(join(dir, 'missing'), builtins)).toEqual({ panels: [], invalid: [] });
  });
});

describe('provider discovery', () => {
  it('returns built-ins and loads trusted .mjs plugins without overriding built-ins', async () => {
    mkdirSync(join(dir, 'providers'));
    writeFileSync(join(dir, 'providers', 'fake.mjs'), `export default { type: 'fake', validateSource: (v) => v, fetchItem: async ({ id, title }) => ({ id, title, status: 'success', timestamps: {}, fields: {}, links: {} }) };`);
    writeFileSync(join(dir, 'providers', 'clash.mjs'), `export default { type: 'github-actions', validateSource: (v) => v, fetchItem: async () => { throw new Error('no'); } };`);
    writeFileSync(join(dir, 'providers', 'broken.mjs'), `export default 42;`);
    // Vitest's sandbox cannot run the production Function-based import, so the test loads the .mjs files through require(esm).
    const providers = await loadStatusProviders(dir, undefined, async (specifier) => ({ default: (createRequire(__filename)(fileURLToPath(specifier)) as { default: unknown }).default }));
    expect([...providers.keys()].sort()).toEqual(['fake', 'github-actions']);
    expect(providers.get('github-actions')).toBe(githubActionsProvider);
  });
});

describe('github-actions provider', () => {
  const source = { repo: 'acme/web', workflow: 'deploy.yml', branch: 'feature/a b' };
  const item = { id: 'web', title: 'Web', source };
  const run = { id: 9, run_number: 4, event: 'push', status: 'completed', conclusion: 'success', head_sha: 'abcdef1234567', html_url: 'https://github.com/acme/web/actions/runs/9',
    run_started_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:05:00Z', head_commit: { message: 'ship it\n\nbody' } };
  const context = (fetch: (url: string, init: RequestInit) => Promise<Response>, token?: string, statusMap = {}) => ({ token, statusMap, signal: new AbortController().signal, fetch });

  it('encodes the request, sends auth without following redirects, and normalizes the run', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ workflow_runs: [run] })));
    const result = await githubActionsProvider.fetchItem({ ...item, source: githubActionsProvider.validateSource(source) }, context(fetch, 'tok'));
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/acme/web/actions/workflows/deploy.yml/runs?branch=feature%2Fa%20b&per_page=1&exclude_pull_requests=true');
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(result).toMatchObject({
      id: 'web', title: 'Web', status: 'success',
      timestamps: { startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:05:00Z' },
      fields: { commitMessage: 'ship it', sha: 'abcdef1234567', rawStatus: 'completed', conclusion: 'success' },
      links: { run: 'https://github.com/acme/web/actions/runs/9', commit: 'https://github.com/acme/web/commit/abcdef1234567' },
    });
    expect(JSON.stringify(result)).not.toContain('tok"');
  });

  it('omits auth without a token, ignores foreign run URLs and leaves completion empty while running', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ workflow_runs: [{ ...run, status: 'in_progress', conclusion: null, html_url: 'https://evil.example/x' }] })));
    const result = await githubActionsProvider.fetchItem(item, context(fetch));
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).not.toHaveProperty('Authorization');
    expect(result.status).toBe('running');
    expect(result.timestamps.completedAt).toBeUndefined();
    expect(result.links.run).toBe('https://github.com/acme/web/actions/runs/9');
  });

  it('reads repository-wide runs or a successful deployment push on the selected branch', () => {
    expect(githubRunsUrl({ repo: 'acme/web' })).toBe('https://api.github.com/repos/acme/web/actions/runs?per_page=1&exclude_pull_requests=true');
    expect(githubRunsUrl({ repo: 'acme/web', workflow: 'ship.yml', branch: 'daily', event: 'push', status: 'success' }))
      .toContain('/actions/workflows/ship.yml/runs?branch=daily&event=push&status=success&per_page=1');
  });

  it('maps statuses with overridable defaults and reports empty or failing responses', async () => {
    expect(mapGithubStatus('completed', 'cancelled', {})).toBe('unknown');
    expect(mapGithubStatus('completed', 'cancelled', { cancelled: 'failed' })).toBe('failed');
    expect(mapGithubStatus('completed', 'timed_out', {})).toBe('failed');
    expect(mapGithubStatus('waiting', null, {})).toBe('queued');
    expect(mapGithubStatus('completed', 'constructor', {})).toBe('unknown');
    const empty = await githubActionsProvider.fetchItem(item, context(async () => new Response(JSON.stringify({ workflow_runs: [] }))));
    expect(empty.status).toBe('unknown');
    await expect(githubActionsProvider.fetchItem(item, context(async () => new Response('x', { status: 403 })))).rejects.toThrow('HTTP 403');
    await expect(githubActionsProvider.fetchItem(item, context(async () => new Response('{"workflow_runs":3}')))).rejects.toThrow('unexpected');
  });

  it('leaves example placeholders unknown without requesting GitHub, and rejects oversized bodies', async () => {
    const fetch = vi.fn(async () => new Response('é'.repeat(500_001)));
    const placeholder = await githubActionsProvider.fetchItem({ ...item, source: { ...source, repo: 'owner/repo' } }, context(fetch));
    expect(placeholder.status).toBe('unknown');
    expect(fetch).not.toHaveBeenCalled();
    await expect(githubActionsProvider.fetchItem(item, context(fetch))).rejects.toThrow('too large');
  });

  it('validates sources before any request is built', () => {
    for (const bad of [{ repo: 'a/b/c' }, { repo: '../x', workflow: 'w.yml', branch: 'm' }, { repo: 'a/b', workflow: '../w.yml', branch: 'm' }, { repo: 'a/b', workflow: 'w.yml', branch: 'a\nb' }, { repo: 'a/b', workflow: 'w.yml', branch: 'm', extra: 1 }]) {
      expect(() => githubActionsProvider.validateSource(bad)).toThrow();
    }
    expect(githubRunsUrl({ repo: 'a/b', workflow: '123', branch: 'm' })).toContain('/workflows/123/runs');
  });
});

describe('StatusPanelsService', () => {
  const runs: Array<{ status: string; conclusion: string | null }> = [];
  let clock = 1_000_000;
  const notify = vi.fn();
  const build = () => {
    const service = new StatusPanelsService({ notify } as unknown as HostNotificationsService);
    service.options.directory = dir;
    service.options.now = () => clock;
    service.options.fetch = async (_url, init) => {
      (build as unknown as { seenAuth?: unknown }).seenAuth = (init.headers as Record<string, string>).Authorization;
      const next = runs[0];
      if (!next) throw new Error(`Failed request with ${String((init.headers as Record<string, string>).Authorization)}`);
      return new Response(JSON.stringify({ workflow_runs: [{ id: 1, head_sha: 'abcdef1', updated_at: '2026-01-01T00:00:00Z', head_commit: { message: 'm' }, ...next }] }));
    };
    return service;
  };
  const settle = async (service: StatusPanelsService) => { await service.tick(); await vi.waitFor(() => expect(service.list().panels.every((panel) => !panel.refreshing)).toBe(true)); };

  beforeEach(() => { runs.length = 0; notify.mockClear(); clock = 1_000_000; writeFileSync(join(dir, 'a.yaml'), panelYaml()); process.env.TEST_STATUS_TOKEN = 'secret-token'; });

  it('is pending before the first refresh, stays quiet on a failing baseline, and notifies once per transition', async () => {
    runs.push({ status: 'completed', conclusion: 'failure' });
    const service = build();
    await settle(service);
    const panel = service.list().panels[0]!;
    expect(panel).toMatchObject({ kind: 'status', state: 'ready', summary: { total: 1, finished: 1, counts: { failed: 1 } } });
    expect(panel.items[0]).toMatchObject({ status: 'failed', highlight: 'danger' });
    expect(notify).not.toHaveBeenCalled(); // restart baseline never alerts

    clock += 60_000; runs[0] = { status: 'completed', conclusion: 'success' };
    await settle(service);
    clock += 60_000; runs[0] = { status: 'completed', conclusion: 'failure' };
    await settle(service);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toMatchObject({ title: 'Deploys', subtitle: 'Web', body: expect.stringContaining('failed') });

    clock += 60_000; // still failing: no repeat
    await settle(service);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('does not refresh before the interval, and refreshes each panel once at a time', async () => {
    runs.push({ status: 'completed', conclusion: 'success' });
    const service = build();
    const fetch = vi.fn(service.options.fetch);
    let release!: () => void;
    service.options.fetch = (url, init) => new Promise((resolve) => { release = () => resolve(fetch(url, init)); });
    await service.tick(); await service.tick(); await service.tick();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(service.list().panels[0]).toMatchObject({ state: 'pending', refreshing: true });
    release();
    await vi.waitFor(() => expect(service.list().panels[0]!.state).toBe('ready'));
    expect(fetch).toHaveBeenCalledTimes(1);
    await service.tick();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps last good data on a failed fetch without changing notification state, and reports the error per item', async () => {
    runs.push({ status: 'completed', conclusion: 'success' });
    const service = build();
    await settle(service);
    clock += 60_000; runs.length = 0;
    await settle(service);
    const failedItem = service.list().panels[0]!.items[0];
    expect(failedItem).toMatchObject({ status: 'unknown', fields: { sha: 'abcdef1' }, error: 'Failed request with Bearer [redacted]' });
    expect(JSON.stringify(failedItem)).not.toContain('secret-token');
    clock += 60_000; runs.push({ status: 'completed', conclusion: 'failure' });
    await settle(service);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('does not run while runtime admission is closed', async () => {
    runs.push({ status: 'completed', conclusion: 'success' });
    vi.stubEnv('WORKLITE_PREFLIGHT', '1');
    const service = build();
    await service.tick();
    expect(service.list().panels).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('never exposes the token or provider source through the API view', async () => {
    runs.push({ status: 'completed', conclusion: 'success' });
    const service = build();
    await settle(service);
    expect((build as unknown as { seenAuth?: string }).seenAuth).toBe('Bearer secret-token');
    const body = JSON.stringify(service.list());
    expect(body).not.toContain('secret-token');
    expect(body).not.toContain('TEST_STATUS_TOKEN');
    expect(service.get('missing')).toBeUndefined();
  });

  it('resets state when a panel file changes, so edits never notify', async () => {
    runs.push({ status: 'completed', conclusion: 'success' });
    const service = build();
    await settle(service);
    writeFileSync(join(dir, 'a.yaml'), panelYaml('# edited\n'));
    runs[0] = { status: 'completed', conclusion: 'failure' };
    await settle(service);
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not start an overlapping refresh when a panel is edited mid-request', async () => {
    runs.push({ status: 'completed', conclusion: 'success' });
    const service = build();
    const fetch = service.options.fetch;
    let finish!: () => void;
    const heldFetch = vi.fn<typeof fetch>((url, init) => new Promise((resolve) => {
      finish = () => resolve(fetch(url, init));
    }));
    service.options.fetch = heldFetch;
    await service.tick();
    writeFileSync(join(dir, 'a.yaml'), panelYaml().replace('title: Deploys', 'title: Edited deploys'));
    await service.tick();
    expect(heldFetch).toHaveBeenCalledTimes(1);
    finish();
    await vi.waitFor(async () => {
      await service.tick();
      expect(heldFetch).toHaveBeenCalledTimes(2);
    });
    expect(service.get('deploys')).toMatchObject({ title: 'Edited deploys', state: 'pending', items: [] });
    finish();
    await vi.waitFor(() => expect(service.get('deploys')?.state).toBe('ready'));
    expect(notify).not.toHaveBeenCalled();
  });
});
