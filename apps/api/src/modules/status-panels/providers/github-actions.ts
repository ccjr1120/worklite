import { z } from 'zod';
import type { StatusItemStatus } from '@worklite/contracts';
import type { StatusProvider } from '../status-provider';

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const WORKFLOW = /^(?:[A-Za-z0-9_.-]+\.ya?ml|\d{1,20})$/;
// eslint-disable-next-line no-control-regex -- Reject control characters in branch names.
const CONTROL = /[\u0000-\u001f\u007f]/;

const sourceSchema = z.object({
  repo: z.string().regex(REPO, 'repo must look like owner/repo').refine((value) => !value.split('/').some((part) => part === '.' || part === '..'), 'repo must look like owner/repo'),
  workflow: z.string().regex(WORKFLOW, 'workflow must be a workflow file name such as deploy.yml, or a numeric id'),
  branch: z.string().min(1).max(255).refine((value) => !CONTROL.test(value), 'branch contains control characters'),
}).strict();
type GithubActionsSource = z.infer<typeof sourceSchema>;

const runSchema = z.object({
  id: z.number().int().positive(),
  run_number: z.number().optional(),
  event: z.string().optional(),
  status: z.string().nullable(),
  conclusion: z.string().nullable().optional(),
  head_sha: z.string().optional(),
  run_started_at: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  head_commit: z.object({ message: z.string().nullish() }).nullish(),
});
const responseSchema = z.object({ workflow_runs: z.array(runSchema) });

/** Defaults; a panel's `statusMap` overrides any key, including `cancelled`. */
const GITHUB_DEFAULT_STATUS_MAP: Readonly<Record<string, StatusItemStatus>> = {
  queued: 'queued', waiting: 'queued', pending: 'queued', requested: 'queued',
  in_progress: 'running',
  success: 'success',
  failure: 'failed', timed_out: 'failed', startup_failure: 'failed',
  cancelled: 'unknown', skipped: 'unknown', neutral: 'unknown', stale: 'unknown', action_required: 'unknown',
};

const TIMEOUT_MS = 10_000;
const MAX_BODY = 1_000_000;

export function githubRunsUrl(source: GithubActionsSource): string {
  const [owner, repo] = source.repo.split('/') as [string, string];
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(source.workflow)}/runs?branch=${encodeURIComponent(source.branch)}&per_page=1&exclude_pull_requests=true`;
}

export function mapGithubStatus(status: string | null, conclusion: string | null | undefined, overrides: Readonly<Record<string, StatusItemStatus>>): StatusItemStatus {
  const map = { ...GITHUB_DEFAULT_STATUS_MAP, ...overrides };
  const key = status === 'completed' ? conclusion ?? 'unknown' : status ?? 'unknown';
  return Object.hasOwn(map, key) ? map[key]! : 'unknown';
}

async function readBounded(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel();
        throw new Error('GitHub response was too large');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export const githubActionsProvider: StatusProvider = {
  type: 'github-actions',
  validateSource(raw) {
    const parsed = sourceSchema.safeParse(raw);
    if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'source'}: ${issue.message}`).join('; '));
    return parsed.data;
  },
  async fetchItem({ id, title, source: raw }, context) {
    const source = raw as GithubActionsSource;
    const unknown = { id, title, status: 'unknown' as const, timestamps: {}, fields: {}, links: {} };
    if (source.repo === 'owner/repo') return unknown;
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'worklite-status-panels' };
    if (context.token) headers.Authorization = `Bearer ${context.token}`;
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    // `redirect: 'error'` keeps the Authorization header from following a redirect to another host.
    const response = await context.fetch(githubRunsUrl(source), { method: 'GET', headers, redirect: 'error', signal });
    if (!response.ok) throw new Error(`GitHub responded with HTTP ${response.status}`);
    const text = await readBounded(response);
    let json: unknown;
    try { json = JSON.parse(text); } catch { throw new Error('GitHub returned an unexpected response'); }
    const body = responseSchema.safeParse(json);
    if (!body.success) throw new Error('GitHub returned an unexpected response');
    const run = body.data.workflow_runs[0];
    if (!run) return unknown;

    const status = mapGithubStatus(run.status, run.conclusion, context.statusMap);
    const terminal = run.status === 'completed';
    const message = run.head_commit?.message?.split('\n', 1)[0]?.trim() || null;
    const sha = run.head_sha && /^[0-9a-f]{7,64}$/i.test(run.head_sha) ? run.head_sha : null;
    const links: Record<string, string> = { run: `https://github.com/${source.repo}/actions/runs/${run.id}` };
    if (sha) links.commit = `https://github.com/${source.repo}/commit/${sha}`;
    return {
      id, title, status,
      timestamps: {
        startedAt: run.run_started_at ?? run.created_at ?? undefined,
        updatedAt: run.updated_at ?? undefined,
        completedAt: terminal ? run.updated_at ?? undefined : undefined,
      },
      fields: {
        commitMessage: message, sha, runNumber: run.run_number ?? null, event: run.event ?? null,
        rawStatus: run.status, conclusion: run.conclusion ?? null, repo: source.repo, workflow: source.workflow, branch: source.branch,
      },
      links,
    };
  },
};
