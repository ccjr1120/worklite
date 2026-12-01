import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { githubActionsQuerySchema } from './providers/github-actions';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { STATUS_ITEM_STATUSES, type StatusColumn, type StatusItem, type StatusItemField, type StatusPanelConfigIssue } from '@worklite/contracts';
import type { StatusProvider, StatusProviderItem } from './status-provider';

const MIN_REFRESH_SECONDS = 30;
const MAX_FILE_BYTES = 256 * 1024;
const FILE_EXTENSIONS = new Set(['.yaml', '.yml', '.json']);

export function statusPanelsDirectory(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.WORKLITE_STATUS_PANELS_DIR?.trim() || join(home, '.worklite', 'status-panels');
}

const statusEnum = z.enum(STATUS_ITEM_STATUSES);
const identifier = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'must be lowercase letters, digits, "-" or "_"');

const ruleSchema = z.object({
  id: identifier,
  when: z.object({
    status: z.union([statusEnum, z.array(statusEnum).min(1)]).optional(),
    field: z.string().min(1).max(64).optional(),
    equals: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  }).strict().refine((when) => when.status !== undefined || (when.field !== undefined && when.equals !== undefined), 'when needs a status, or both field and equals')
    .refine((when) => (when.field === undefined) === (when.equals === undefined), 'field and equals must be given together'),
  highlight: z.enum(['success', 'info', 'warning', 'danger']).optional(),
  notify: z.boolean().default(false),
}).strict().refine((rule) => rule.highlight !== undefined || rule.notify, 'rule needs a highlight or notify');

const columnSchema = z.object({
  field: z.string().min(1).max(64),
  label: z.string().min(1).max(64),
  display: z.enum(['text', 'badge', 'relativeTime', 'shortSha']).default('text'),
  link: z.string().min(1).max(32).optional(),
}).strict();

const panelSchema = z.object({
  id: identifier,
  title: z.string().min(1).max(120),
  refreshSeconds: z.number().int().min(MIN_REFRESH_SECONDS).max(86_400).default(60),
  provider: z.string().min(1).max(64),
  auth: z.object({ tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, 'must be an environment variable name') }).strict().optional(),
  layout: z.enum(['table', 'cards', 'timeline', 'metrics']).default('table'),
  statusMap: z.record(z.string().min(1).max(64), statusEnum).default({}),
  columns: z.array(columnSchema).min(1).max(12).optional(),
  rules: z.array(ruleSchema).max(20).default([]),
  items: z.array(z.object({ id: identifier, title: z.string().min(1).max(120), source: z.unknown() }).strict()).min(1).max(50),
}).strict();

const chatPanel = panelSchema.pick({ id: true, title: true }).extend({
  useLocalGh: z.boolean().optional().describe('Use the local GitHub CLI login for a private repository when the server GitHub token is unset.'),
  items: z.array(panelSchema.shape.items.element.extend({ source: githubActionsQuerySchema })).min(1).max(50),
});
export const chatStatusPanelInput = z.toJSONSchema(chatPanel, { target: 'draft-7' });

export function saveChatStatusPanel(raw: unknown, intervalSeconds: unknown, directory: string, providers: ReadonlyMap<string, StatusProvider>) {
  const { useLocalGh, items, ...identity } = chatPanel.parse(raw);
  const text = JSON.stringify({
    ...identity, refreshSeconds: intervalSeconds, provider: 'github-actions', auth: { tokenEnv: 'WORKLITE_STATUS_GITHUB_TOKEN' },
    items: items.map(item => ({ ...item, source: { ...item.source, ...(useLocalGh && { useLocalGh: true }) } })),
    columns: [
      { field: 'workflow', label: 'Workflow' }, { field: 'status', label: 'Status', display: 'badge' },
      { field: 'sha', label: 'Commit', display: 'shortSha', link: 'commit' },
    ],
  }, null, 2);
  const config = parseStatusPanel(text, providers, '');
  const existing = () => loadStatusPanels(directory, providers).panels.find(panel => panel.id === config.id);
  const match = (panel: StatusPanelConfig | undefined) => {
    if (!panel || !isDeepStrictEqual({ ...panel, fingerprint: '' }, config)) {
      throw new Error(`Status panel "${config.id}" already exists with a different configuration.`);
    }
  };
  const prior = existing();
  if (prior) match(prior);
  else {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const staged = join(directory, randomUUID() + '.tmp');
    try {
      writeFileSync(staged, text, { flag: 'wx', mode: 0o600 });
      try { linkSync(staged, join(directory, config.id + '.json')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        match(existing());
      }
    } finally { rmSync(staged, { force: true }); }
  }
  return { kind: 'status', status: 'scheduled', panelId: config.id, intervalSeconds: config.refreshSeconds, snapshotPath: '/api/status-panels/' + config.id };
}

export type StatusRule = z.infer<typeof ruleSchema>;

export type StatusPanelConfig = {
  id: string;
  title: string;
  refreshSeconds: number;
  provider: StatusProvider;
  tokenEnv?: string;
  layout: 'table' | 'cards' | 'timeline' | 'metrics';
  statusMap: Record<string, (typeof STATUS_ITEM_STATUSES)[number]>;
  columns: StatusColumn[];
  rules: StatusRule[];
  items: StatusProviderItem[];
  /** File name + mtime; a change re-reads the panel. */
  fingerprint: string;
};

const DEFAULT_COLUMNS: StatusColumn[] = [
  { field: 'title', label: 'Name', display: 'text' },
  { field: 'status', label: 'Status', display: 'badge' },
  { field: 'updatedAt', label: 'Updated', display: 'relativeTime' },
];

const issueText = (error: z.ZodError) => error.issues.map((issue) => `${issue.path.join('.') || 'file'}: ${issue.message}`).join('; ');

function parseStatusPanel(text: string, providers: ReadonlyMap<string, StatusProvider>, fingerprint: string): StatusPanelConfig {
  let document: unknown;
  // YAML errors quote the offending source lines; keep only the first line of the message.
  try { document = parseYaml(text); } catch (error) { throw new Error(`file: ${error instanceof Error ? error.message.split('\n', 1)[0] : 'invalid YAML'}`); }
  const parsed = panelSchema.safeParse(document);
  if (!parsed.success) throw new Error(issueText(parsed.error));
  const value = parsed.data;
  const provider = providers.get(value.provider);
  if (!provider) throw new Error(`provider: unknown provider "${value.provider}"`);
  const seen = new Set<string>();
  const items = value.items.map((item, index) => {
    if (seen.has(item.id)) throw new Error(`items.${index}.id: duplicate item id "${item.id}"`);
    seen.add(item.id);
    try { return { id: item.id, title: item.title, source: provider.validateSource(item.source) }; }
    catch (error) { throw new Error(`items.${index}.source: ${error instanceof Error ? error.message : 'invalid source'}`); }
  });
  const ruleIds = new Set<string>();
  for (const rule of value.rules) {
    if (ruleIds.has(rule.id)) throw new Error(`rules: duplicate rule id "${rule.id}"`);
    ruleIds.add(rule.id);
  }
  return { id: value.id, title: value.title, refreshSeconds: value.refreshSeconds, provider, tokenEnv: value.auth?.tokenEnv, layout: value.layout,
    statusMap: value.statusMap, columns: value.columns ?? DEFAULT_COLUMNS, rules: value.rules, items, fingerprint };
}

type LoadedStatusPanels = { panels: StatusPanelConfig[]; invalid: StatusPanelConfigIssue[] };

/** Reads every panel file; a broken file is reported in `invalid` and never affects the others. */
export function loadStatusPanels(directory: string, providers: ReadonlyMap<string, StatusProvider>): LoadedStatusPanels {
  const panels: StatusPanelConfig[] = [];
  const invalid: StatusPanelConfigIssue[] = [];
  let names: string[];
  try { names = readdirSync(directory).filter((name) => FILE_EXTENSIONS.has(extname(name).toLowerCase())).sort(); }
  catch { return { panels, invalid }; }
  const owners = new Map<string, string>();
  for (const name of names) {
    try {
      const path = join(directory, name);
      const stats = statSync(path);
      if (!stats.isFile()) continue;
      if (stats.size > MAX_FILE_BYTES) throw new Error('file is larger than 256 KB');
      const panel = parseStatusPanel(readFileSync(path, 'utf8'), providers, `${name}:${stats.mtimeMs}:${stats.size}`);
      const owner = owners.get(panel.id);
      if (owner) throw new Error(`id: "${panel.id}" is already used by ${owner}`);
      owners.set(panel.id, name);
      panels.push(panel);
    } catch (error) {
      invalid.push({ file: name, message: error instanceof Error ? error.message : 'invalid file' });
    }
  }
  return { panels, invalid };
}

/** Value a column or rule reads: item fields plus the normalized core attributes. */
function statusItemValue(item: StatusItem, field: string): StatusItemField | undefined {
  switch (field) {
    case 'id': return item.id;
    case 'title': return item.title;
    case 'status': return item.status;
    case 'startedAt': case 'updatedAt': case 'completedAt': return item.timestamps[field] ?? null;
    default: return Object.hasOwn(item.fields, field) ? item.fields[field] : undefined;
  }
}

export function ruleMatches(rule: StatusRule, item: StatusItem): boolean {
  const { status, field, equals } = rule.when;
  if (status !== undefined && !(Array.isArray(status) ? status : [status]).includes(item.status)) return false;
  if (field !== undefined && statusItemValue(item, field) !== equals) return false;
  return true;
}
