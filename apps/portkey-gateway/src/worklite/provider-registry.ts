import { codexAuthStatus } from './codex-auth';
import { codexModels } from './codex-transport';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { deflateSync, inflateSync } from 'node:zlib';
import { dirname, resolve } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { requestBodyCaptureEnabled, requestLogBodyLimit, requestSectionBytes } from './request-log-capture';
import { freshPromptTokens, type InputTokenSemantics } from './token-usage';
import { isStatsGroupBy, UNATTRIBUTED_SURFACE, type GatewayAttribution, type GatewayStatsGroupBy, type GatewaySurface } from './attribution';

export type GatewayProviderProtocol = 'openai/chat' | 'openai/responses' | 'anthropic/messages' | 'codex/responses' | 'typesafe/systemone';

export type GatewayProvider = {
  id: string;
  name: string;
  protocol: GatewayProviderProtocol;
  baseURL: string;
  apiKey: string;
  models: string[];
  headers?: Record<string, string>;
  updatedAt: string;
};

type GatewayProviderView = Omit<GatewayProvider, 'headers'> & {
  status: 'connected' | 'unconfigured' | 'invalid';
  maskedKey: string;
  headerNames: string[];
};

type GatewayTimeRangeQuery = {
  from?: string;
  to?: string;
};

/**
 * Filters that select one platform surface's traffic. They apply to both the
 * retained statistics and request details, so the same question can be
 * asked of either store.
 */
type GatewayAttributionQuery = {
  surface?: string;
  conversationId?: string;
  agentRunId?: string;
  agentExecutionId?: string;
  executor?: string;
  coderId?: string;
  /** One id, or a comma-separated list of ids so a page of Runs is one query. */
  teamRunId?: string;
  workflowId?: string;
  workflowRunId?: string;
  /** One id, or a comma-separated list. A node is one Run role task attempt or one Workflow node run. */
  nodeRunId?: string;
};

type GatewayUsageTotals = {
  requests: number;
  successful: number;
  failed: number;
  averageLatencyMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  totalTokens: number | null;
  usageRequests: number;
};

/**
 * One row of the attribution breakdown. Only the identifiers the active groupBy
 * actually groups on are populated; the rest stay null rather than carrying an
 * arbitrary member of the group.
 */
type GatewayAttributionGroup = GatewayUsageTotals & {
  key: string;
  lastRequestAt: string;
  surface: GatewaySurface | null;
  conversationId: string | null;
  agentRunId: string | null;
  agentExecutionId: string | null;
  executor: string | null;
  coderId: string | null;
  teamRunId: string | null;
  workflowId: string | null;
  workflowRunId: string | null;
  nodeRunId: string | null;
};

type GatewayStats = {
  from: string;
  to: string;
  summary: {
    requests: number;
    successful: number;
    failed: number;
    successRate: number | null;
    averageLatencyMs: number | null;
    promptTokens: number | null;
    completionTokens: number | null;
    cacheReadTokens: number | null;
    cacheCreationTokens: number | null;
    totalTokens: number | null;
    usageRequests: number;
  };
  breakdown: Array<{
    provider: string;
    model: string;
    requests: number;
    successful: number;
    failed: number;
    averageLatencyMs: number | null;
    promptTokens: number | null;
    completionTokens: number | null;
    cacheReadTokens: number | null;
    cacheCreationTokens: number | null;
    totalTokens: number | null;
    usageRequests: number;
    endpoints: Array<{ endpoint: string; requests: number }>;
    statuses: Array<{ status: number; requests: number }>;
  }>;
  /**
   * Usage grouped by platform surface instead of provider and model. It is always
   * present so a reader never has to ask twice, and it is additive: `summary` and
   * `breakdown` keep their original meaning and shape.
   */
  attribution: {
    groupBy: GatewayStatsGroupBy;
    groups: GatewayAttributionGroup[];
  };
};

type ProviderRow = {
  id: string;
  name: string;
  base_url: string | null;
  protocol: GatewayProviderProtocol;
  models: string;
  api_key: string | null;
  headers: string | null;
  updated_at: number | string | null;
};

const VALID_PROTOCOLS: GatewayProviderProtocol[] = ['openai/chat', 'openai/responses', 'anthropic/messages', 'codex/responses', 'typesafe/systemone'];
const GATEWAY_PROVIDER_ID = 'gateway-provider';
let database: BetterSqlite3.Database | null = null;

const CODEX_PROVIDER_ID = 'codex-provider';
const CODEX_PROVIDER_NAME = 'codex';
const CODEX_PROVIDER_BASE_URL = 'https://chatgpt.com/backend-api/codex';
const CODEX_IMAGE_MODEL_ID = 'gpt-image-2';
let codexSyncPromise: Promise<void> | null = null;
let codexSyncedAt = 0;

function databasePath(): string {
  const configured = process.env.PORTKEY_GATEWAY_DB_PATH?.trim();
  return configured ? resolve(process.cwd(), configured) : resolve(process.cwd(), '../../.data/deployment/worklite-gateway.db');
}

function getDatabase(): BetterSqlite3.Database {
  if (database) return database;
  const path = databasePath();
  mkdirSync(dirname(path), { recursive: true });
  database = new BetterSqlite3(path);
  // WAL keeps /logs and stats reads off the write lock that every captured request
  // body insert takes; rollback mode serialized all gateway traffic behind them.
  if (database.pragma('page_count', { simple: true }) === 0) database.pragma('auto_vacuum = INCREMENTAL');
  database.pragma('journal_mode = WAL');
  database.pragma('busy_timeout = 5000');
  // Captured request and response bodies are large, so the journal outgrows the database
  // within hours. Without a size limit SQLite only shrinks the WAL when it happens to
  // reset it, and a passive checkpoint under continuous traffic never does.
  database.pragma(`journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
  database.exec(`
    CREATE TABLE IF NOT EXISTS gateway_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      base_url TEXT,
      protocol TEXT NOT NULL DEFAULT 'openai/chat',
      status TEXT NOT NULL DEFAULT 'unconfigured',
      masked_key TEXT NOT NULL DEFAULT '',
      models TEXT NOT NULL DEFAULT '[]',
      api_key TEXT,
      headers TEXT,
      updated_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS gateway_providers_name_idx ON gateway_providers(name);
    DROP TABLE IF EXISTS retired_codex_providers;
    CREATE TABLE IF NOT EXISTS gateway_request_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      occurred_at INTEGER NOT NULL,
      provider_name TEXT NOT NULL,
      model TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      status INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      prompt_tokens INTEGER,
      input_token_semantics TEXT,
      cache_read_tokens INTEGER,
      cache_creation_tokens INTEGER,
      completion_tokens INTEGER,
      total_tokens INTEGER,
      surface TEXT,
      conversation_id TEXT,
      executor TEXT,
      workflow_id TEXT,
      workflow_run_id TEXT,
      coder_id TEXT,
      team_run_id TEXT,
      team_role TEXT,
      node_run_id TEXT
    );
    CREATE INDEX IF NOT EXISTS gateway_request_stats_occurred_idx ON gateway_request_stats(occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_stats_provider_model_idx ON gateway_request_stats(provider_name, model);
    CREATE TABLE IF NOT EXISTS gateway_request_logs (
      id TEXT PRIMARY KEY,
      occurred_at INTEGER NOT NULL,
      provider_name TEXT NOT NULL,
      model TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      status INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      streaming INTEGER NOT NULL DEFAULT 0,
      surface TEXT,
      conversation_id TEXT,
      executor TEXT,
      workflow_id TEXT,
      workflow_run_id TEXT,
      node_run_id TEXT,
      coder_id TEXT,
      team_run_id TEXT,
      team_role TEXT,
      team_task_attempt_id TEXT,
      team_operation_key TEXT,
      prompt_tokens INTEGER,
      input_token_semantics TEXT,
      cache_read_tokens INTEGER,
      cache_creation_tokens INTEGER,
      completion_tokens INTEGER,
      total_tokens INTEGER,
      request_body TEXT,
      response_kind TEXT NOT NULL,
      response_body TEXT
    );
    CREATE INDEX IF NOT EXISTS gateway_request_logs_occurred_idx ON gateway_request_logs(occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_logs_provider_model_idx ON gateway_request_logs(provider_name, model);
    CREATE INDEX IF NOT EXISTS gateway_request_logs_workflow_run_idx ON gateway_request_logs(workflow_run_id);
  `);
  addMissingRequestStatColumns(database);
  addMissingRequestLogColumns(database);
  return database;
}

// Attribution columns the two tables share. Statistics have their own configured retention window, so this is
// where a surface's token totals have to land for a question asked after the 12-hour
// detail window to still have an answer.
const ATTRIBUTION_COLUMNS: Array<[string, string]> = [
  ['surface', 'TEXT'],
  ['conversation_id', 'TEXT'],
  // Historical rows stay NULL: time-window overlap is not run attribution.
  ['agent_run_id', 'TEXT'],
  ['agent_execution_id', 'TEXT'],
  ['executor', 'TEXT'],
  ['workflow_id', 'TEXT'],
  ['workflow_run_id', 'TEXT'],
  ['coder_id', 'TEXT'],
  ['team_run_id', 'TEXT'],
  ['team_role', 'TEXT'],
  // Statistics recorded before node attribution keep NULL here: they still count
  // toward their Run, but no node can claim them.
  ['node_run_id', 'TEXT'],
];

function addMissingRequestStatColumns(database: BetterSqlite3.Database): void {
  const columns = new Set(database.prepare('PRAGMA table_info(gateway_request_stats)').all().map((column) => (column as { name: string }).name));
  const additions: Array<[string, string]> = [
    ['input_token_semantics', 'TEXT'],
    ['cache_read_tokens', 'INTEGER'],
    ['cache_creation_tokens', 'INTEGER'],
    ...ATTRIBUTION_COLUMNS,
  ];
  for (const [name, type] of additions) {
    if (!columns.has(name)) { database.prepare(`ALTER TABLE gateway_request_stats ADD COLUMN ${name} ${type}`).run(); columns.add(name); }
  }
  // Rows recorded before attribution existed stay NULL rather than being backfilled
  // to a surface nobody observed; `requestStats` reports them as 'unattributed'.
  if (columns.has('project_task_id')) database.prepare('ALTER TABLE gateway_request_stats DROP COLUMN project_task_id').run();
  database.exec(`
    CREATE INDEX IF NOT EXISTS gateway_request_stats_surface_idx ON gateway_request_stats(surface, occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_stats_conversation_idx ON gateway_request_stats(conversation_id, occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_stats_agent_run_idx ON gateway_request_stats(agent_run_id, occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_stats_agent_execution_idx ON gateway_request_stats(agent_execution_id, occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_stats_coder_idx ON gateway_request_stats(coder_id, occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_stats_workflow_idx ON gateway_request_stats(workflow_id, occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_stats_team_run_idx ON gateway_request_stats(team_run_id, occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_stats_node_run_idx ON gateway_request_stats(node_run_id, occurred_at);
  `);
}

function addMissingRequestLogColumns(database: BetterSqlite3.Database): void {
  const columns = new Set(database.prepare('PRAGMA table_info(gateway_request_logs)').all().map((column) => (column as { name: string }).name));
  const additions: Array<[string, string]> = [
    ['team_run_id', 'TEXT'],
    ['team_task_attempt_id', 'TEXT'],
    ['team_operation_key', 'TEXT'],
    ['input_token_semantics', 'TEXT'],
    ['cache_read_tokens', 'INTEGER'],
    ['cache_creation_tokens', 'INTEGER'],
    ...ATTRIBUTION_COLUMNS,
  ];
  for (const [name, type] of additions) {
    if (!columns.has(name)) { database.prepare(`ALTER TABLE gateway_request_logs ADD COLUMN ${name} ${type}`).run(); columns.add(name); }
  }
  // `source` was replaced by `surface`; drop the column structurally.
  if (columns.has('source')) database.prepare('ALTER TABLE gateway_request_logs DROP COLUMN source').run();
  if (columns.has('project_task_id')) database.prepare('ALTER TABLE gateway_request_logs DROP COLUMN project_task_id').run();
  database.exec(`
    CREATE INDEX IF NOT EXISTS gateway_request_logs_team_run_idx ON gateway_request_logs(team_run_id);
    CREATE INDEX IF NOT EXISTS gateway_request_logs_surface_idx ON gateway_request_logs(surface, occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_logs_conversation_idx ON gateway_request_logs(conversation_id, occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_logs_agent_run_idx ON gateway_request_logs(agent_run_id, occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_logs_agent_execution_idx ON gateway_request_logs(agent_execution_id, occurred_at);
    CREATE INDEX IF NOT EXISTS gateway_request_logs_node_run_idx ON gateway_request_logs(node_run_id);
  `);
}

function configuredBound(name: string, fallback: number, allowZero = false): number {
  const raw = process.env[name]?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && (allowZero ? value >= 0 : value > 0) ? value : fallback;
}
const REQUEST_LOG_RETENTION_HOURS = configuredBound('GATEWAY_REQUEST_LOG_RETENTION_HOURS', 12, true);
const REQUEST_LOG_RETENTION_MS = REQUEST_LOG_RETENTION_HOURS * 3_600_000;
const WAL_SIZE_LIMIT_BYTES = configuredBound('SQLITE_WAL_SIZE_LIMIT_MEGABYTES', 64) * 1024 * 1024;
const MAINTENANCE_INTERVAL_MS = configuredBound('SQLITE_MAINTENANCE_INTERVAL_MINUTES', 15) * 60_000;
const MAINTENANCE_CATCH_UP_INTERVAL_MS = configuredBound('SQLITE_MAINTENANCE_CATCH_UP_SECONDS', 5) * 1000;

/** Opening a legacy file never performs a full, blocking rewrite on the Gateway thread. */
export function prepareGatewayDatabase(): void { getDatabase(); }
let maintenanceTimer: ReturnType<typeof setTimeout> | null = null;
let maintenanceWorker: Worker | null = null;
let maintenanceStopped = true;
function scheduleGatewayMaintenance(delayMs: number): void {
  if (maintenanceTimer) clearTimeout(maintenanceTimer);
  if (maintenanceStopped) return;
  maintenanceTimer = setTimeout(() => {
    maintenanceTimer = null;
    maintenanceWorker?.postMessage('run');
  }, delayMs);
  maintenanceTimer.unref();
}
export function startGatewayDatabaseMaintenance(): void {
  if (maintenanceWorker || process.env.WORKLITE_PREFLIGHT === '1') return;
  getDatabase();
  const script = ['scripts/sqlite-maintenance.cjs', '../../scripts/sqlite-maintenance.cjs'].map((path) => resolve(process.cwd(), path)).find(existsSync);
  if (!script) throw new Error('SQLite maintenance worker script could not be located.');
  maintenanceStopped = false;
  maintenanceWorker = new Worker(script, { workerData: { path: databasePath(), kind: 'gateway' } });
  maintenanceWorker.unref();
  maintenanceWorker.on('message', (value: { report?: { backlog: boolean }; error?: string }) => {
    if (value.error) console.warn(`Gateway database maintenance failed: ${value.error}`);
    scheduleGatewayMaintenance(value.report?.backlog || /locked|busy/i.test(value.error ?? '') ? MAINTENANCE_CATCH_UP_INTERVAL_MS : MAINTENANCE_INTERVAL_MS);
  });
  maintenanceWorker.on('error', (error) => console.warn(`Gateway database maintenance worker failed: ${error.message}`));
  maintenanceWorker.on('exit', () => {
    maintenanceWorker = null;
    if (!maintenanceStopped) {
      maintenanceTimer = setTimeout(startGatewayDatabaseMaintenance, MAINTENANCE_INTERVAL_MS);
      maintenanceTimer.unref();
    }
  });
  scheduleGatewayMaintenance(MAINTENANCE_CATCH_UP_INTERVAL_MS);
}
export function stopGatewayDatabaseMaintenance(): void {
  maintenanceStopped = true;
  if (maintenanceTimer) clearTimeout(maintenanceTimer);
  maintenanceTimer = null;
  void maintenanceWorker?.terminate();
  maintenanceWorker = null;
}

function secretKey(): Buffer {
  return createHash('sha256').update(process.env.SECRET_ENCRYPTION_KEY ?? 'worklite-development-secret').digest();
}

function encryptSecret(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey() as unknown as Uint8Array<ArrayBufferLike>, iv as unknown as Uint8Array<ArrayBufferLike>);
  const encrypted = cipher.update(value, 'utf8', 'base64') + cipher.final('base64');
  return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted}`;
}

function decryptSecret(value: string): string {
  const [ivValue, tagValue, encryptedValue] = value.split('.');
  if (!ivValue || !tagValue || !encryptedValue) throw new Error('Invalid encrypted secret');
  const decipher = createDecipheriv('aes-256-gcm', secretKey() as unknown as Uint8Array<ArrayBufferLike>, Buffer.from(ivValue, 'base64url') as unknown as Uint8Array<ArrayBufferLike>);
  decipher.setAuthTag(new Uint8Array(Buffer.from(tagValue, 'base64url')));
  return decipher.update(encryptedValue, 'base64', 'utf8') + decipher.final('utf8');
}

function readSecret(value: string | null): string {
  if (!value) return '';
  try { return decryptSecret(value); } catch { return value; }
}

function parseModels(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? [...new Set(parsed.filter((model): model is string => typeof model === 'string').map((model) => model.trim()).filter(Boolean))] : [];
  } catch {
    return [];
  }
}

function parseHeaders(value: string | null): Record<string, string> | undefined {
  const raw = readSecret(value);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed).filter(([, header]) => typeof header === 'string').map(([name, header]) => [name, header as string]))
      : undefined;
  } catch {
    return undefined;
  }
}

function updatedAt(value: number | string | null): string {
  if (typeof value === 'number') return new Date(value).toISOString();
  if (typeof value === 'string' && value) {
    const date = new Date(value);
    if (!Number.isNaN(date.valueOf())) return date.toISOString();
  }
  return new Date(0).toISOString();
}

function providerFromRow(row: ProviderRow): GatewayProvider {
  const headers = parseHeaders(row.headers);
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    baseURL: row.base_url ?? '',
    apiKey: readSecret(row.api_key),
    models: parseModels(row.models),
    ...(headers ? { headers } : {}),
    updatedAt: updatedAt(row.updated_at),
  };
}

function maskSecret(value: string): string {
  return value.length > 4 ? `****${value.slice(-4)}` : '****';
}

function configured(provider: GatewayProvider): boolean {
  if (!VALID_PROTOCOLS.includes(provider.protocol)) return false;
  return provider.protocol === 'codex/responses'
    ? codexAuthStatus().status === 'connected'
    : Boolean(provider.apiKey);
}

function view(provider: GatewayProvider): GatewayProviderView {
  const status = !VALID_PROTOCOLS.includes(provider.protocol) ? 'invalid' : configured(provider) ? 'connected' : 'unconfigured';
  return { id: provider.id, name: provider.name, protocol: provider.protocol, baseURL: provider.baseURL, models: provider.models, updatedAt: provider.updatedAt, status, apiKey: provider.apiKey, maskedKey: provider.apiKey ? maskSecret(provider.apiKey) : '', headerNames: Object.keys(provider.headers ?? {}) };
}

/**
 * Claude Code and provider switchers configure an Anthropic-compatible upstream with the base URL that the
 * client itself completes as `<base>/v1/messages`. The Portkey Anthropic adapter appends only `/messages`,
 * so an Anthropic base without `/v1` (for example Volcengine Ark's `/api/plan`) must be completed here;
 * otherwise the request lands on `<base>/messages` and providers reject it with a misleading auth error.
 */
export function portkeyCustomHost(provider: Pick<GatewayProvider, 'protocol' | 'baseURL'>): string {
  if (provider.protocol !== 'anthropic/messages') return provider.baseURL;
  const normalized = provider.baseURL.trim().replace(/\/+$/, '');
  return /\/v1$/i.test(normalized) ? normalized : `${normalized}/v1`;
}

function validateInput(input: unknown, partial = false): Partial<GatewayProvider> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Provider configuration must be an object.');
  const value = input as Record<string, unknown>;
  const result: Partial<GatewayProvider> = {};
  if (!partial || 'name' in value) {
    if (typeof value.name !== 'string' || !value.name.trim()) throw new Error('Provider name is required.');
    result.name = value.name.trim();
    if (result.name.includes('/')) throw new Error('Provider name cannot contain "/".');
  }
  if (!partial || 'baseURL' in value) {
    if (typeof value.baseURL !== 'string' || !value.baseURL.trim()) throw new Error('Base URL is required.');
    result.baseURL = value.baseURL.trim();
  }
  if (!partial || 'protocol' in value) {
    if (!VALID_PROTOCOLS.includes(value.protocol as GatewayProviderProtocol)) throw new Error('Unsupported model provider protocol.');
    result.protocol = value.protocol as GatewayProviderProtocol;
  }
  if (!partial || 'models' in value) {
    if (!Array.isArray(value.models) || value.models.some((model) => typeof model !== 'string')) throw new Error('Models must be an array of strings.');
    result.models = [...new Set(value.models.map((model) => model.trim()).filter(Boolean))];
  }
  if ('apiKey' in value && value.apiKey !== undefined) {
    if (typeof value.apiKey !== 'string') throw new Error('API key must be a string.');
    result.apiKey = value.apiKey.trim();
  }
  if ('headers' in value && value.headers !== undefined) {
    if (!value.headers || typeof value.headers !== 'object' || Array.isArray(value.headers) || Object.values(value.headers).some((header) => typeof header !== 'string')) throw new Error('Custom headers must be an object with string values.');
    result.headers = Object.fromEntries(Object.entries(value.headers).map(([name, header]) => [name.trim().toLowerCase(), header as string]));
  }
  return result;
}

function rows(): GatewayProvider[] {
  const records = getDatabase().prepare('SELECT id, name, base_url, protocol, models, api_key, headers, updated_at FROM gateway_providers WHERE id <> ? ORDER BY name').all(GATEWAY_PROVIDER_ID) as ProviderRow[];
  const codexConfigured = codexAuthStatus().status === 'connected';
  return records.map(providerFromRow).filter((provider) => !isAutomaticCodexProvider(provider) || codexConfigured);
}

function isAutomaticCodexProvider(provider: Pick<GatewayProvider, 'id' | 'name' | 'protocol'>): boolean {
  return provider.id === CODEX_PROVIDER_ID || (provider.name === CODEX_PROVIDER_NAME && provider.protocol === 'codex/responses');
}

async function syncCodexProvider(): Promise<void> {
  if (codexAuthStatus().status !== 'connected') return;
  if (codexSyncPromise) return codexSyncPromise;
  if (Date.now() - codexSyncedAt < 30_000) return;
  codexSyncPromise = (async () => {
    const database = getDatabase();
    const row = database.prepare("SELECT id, name, base_url, protocol, models, api_key, headers, updated_at FROM gateway_providers WHERE id = ? OR (name = ? AND protocol = 'codex/responses') ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1").get(CODEX_PROVIDER_ID, CODEX_PROVIDER_NAME, CODEX_PROVIDER_ID) as ProviderRow | undefined;
    const current = row ? providerFromRow(row) : undefined;
    if (!current && database.prepare('SELECT 1 FROM gateway_providers WHERE name = ?').get(CODEX_PROVIDER_NAME)) {
      codexSyncedAt = Date.now();
      return;
    }
    let models = [...new Set([...current?.models ?? [], CODEX_IMAGE_MODEL_ID])];
    try {
      const response = await codexModels(new Request('http://127.0.0.1/v1/models'));
      if (response.ok) {
        const payload = await response.json() as { data?: unknown };
        if (Array.isArray(payload.data)) {
          models = [...new Set(payload.data.flatMap((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
            const id = (item as Record<string, unknown>).id;
            return typeof id === 'string' && id.trim() ? [id.trim()] : [];
          }))];
          models = [...new Set([...models, CODEX_IMAGE_MODEL_ID])];
        }
      }
    } catch {
      // Keep the last known model catalog when the Codex endpoint is unavailable.
    }
    const id = current?.id ?? CODEX_PROVIDER_ID;
    const baseURL = process.env.CODEX_UPSTREAM_URL?.trim() || CODEX_PROVIDER_BASE_URL;
    const values: GatewayProvider = { id, name: CODEX_PROVIDER_NAME, protocol: 'codex/responses', baseURL, apiKey: '', models, updatedAt: new Date().toISOString() };
    if (current) {
      database.prepare('UPDATE gateway_providers SET name = ?, base_url = ?, protocol = ?, status = ?, masked_key = ?, models = ?, api_key = NULL, headers = NULL, updated_at = ? WHERE id = ?').run(values.name, values.baseURL, values.protocol, 'connected', '', JSON.stringify(values.models), Date.now(), id);
    } else {
      database.prepare('INSERT INTO gateway_providers (id, name, base_url, protocol, status, masked_key, models, api_key, headers, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(values.id, values.name, values.baseURL, values.protocol, 'connected', '', JSON.stringify(values.models), Date.now());
    }
    codexSyncedAt = Date.now();
  })().finally(() => { codexSyncPromise = null; });
  return codexSyncPromise;
}

export async function listProviders(): Promise<GatewayProviderView[]> {
  await syncCodexProvider();
  return rows().map(view);
}

export async function createProvider(input: unknown): Promise<GatewayProviderView> {
  const values = validateInput(input);
  const provider: GatewayProvider = { id: `prov_${randomUUID()}`, name: values.name!, protocol: values.protocol!, baseURL: values.baseURL!, apiKey: values.protocol === 'codex/responses' ? '' : values.apiKey ?? '', models: values.models ?? [], ...(values.headers ? { headers: values.headers } : {}), updatedAt: new Date().toISOString() };
  if (provider.name === CODEX_PROVIDER_NAME) throw new Error('The codex Provider is managed automatically by the Gateway.');
  const db = getDatabase();
  if (rows().some((candidate) => candidate.name === provider.name)) throw new Error('A provider with this name already exists.');
  db.prepare('INSERT INTO gateway_providers (id, name, base_url, protocol, status, masked_key, models, api_key, headers, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(provider.id, provider.name, provider.baseURL, provider.protocol, configured(provider) ? 'connected' : 'unconfigured', provider.apiKey ? maskSecret(provider.apiKey) : '', JSON.stringify(provider.models), provider.apiKey ? encryptSecret(provider.apiKey) : null, provider.headers ? encryptSecret(JSON.stringify(provider.headers)) : null, Date.now());
  return view(provider);
}

export async function updateProvider(id: string, input: unknown): Promise<GatewayProviderView> {
  const current = await getProvider(id);
  if (!current) throw new Error('Model provider not found.');
  if (isAutomaticCodexProvider(current)) throw new Error('The codex Provider is managed automatically by the Gateway.');
  const values = validateInput(input, true);
  if (values.name === CODEX_PROVIDER_NAME) throw new Error('The codex Provider is managed automatically by the Gateway.');
  if (values.name && rows().some((provider) => provider.id !== id && provider.name === values.name)) throw new Error('A provider with this name already exists.');
  const provider: GatewayProvider = { ...current, ...values, updatedAt: new Date().toISOString() };
  const apiKey = provider.protocol === 'codex/responses' ? '' : values.apiKey === undefined ? current.apiKey : provider.apiKey;
  const headers = values.headers === undefined ? current.headers : provider.headers;
  getDatabase().prepare('UPDATE gateway_providers SET name = ?, base_url = ?, protocol = ?, status = ?, masked_key = ?, models = ?, api_key = ?, headers = ?, updated_at = ? WHERE id = ?').run(provider.name, provider.baseURL, provider.protocol, configured({ ...provider, apiKey, ...(headers ? { headers } : {}) }) ? 'connected' : 'unconfigured', apiKey ? maskSecret(apiKey) : '', JSON.stringify(provider.models), apiKey ? encryptSecret(apiKey) : null, headers ? encryptSecret(JSON.stringify(headers)) : null, Date.now(), id);
  return view({ ...provider, apiKey, ...(headers ? { headers } : {}) });
}

export function addProviderModels(id: string, input: unknown): { providerId: string; models: string[] } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Provider model additions must be an object.');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some((key) => key !== 'addModels')) throw new Error('Only addModels is supported.');
  const addModels = value.addModels;
  if (!Array.isArray(addModels) || addModels.length < 1 || addModels.length > 100) throw new Error('addModels must contain 1 to 100 model ids.');
  const additions = addModels.map((model) => typeof model === 'string' ? model.trim() : '');
  if (additions.some((model) => !model || model.length > 240)) throw new Error('Every added model id must be a non-empty string of at most 240 characters.');
  if (id === GATEWAY_PROVIDER_ID) throw new Error('Model provider not found.');

  const database = getDatabase();
  const add = database.transaction(() => {
    const row = database.prepare('SELECT id, name, base_url, protocol, models, api_key, headers, updated_at FROM gateway_providers WHERE id = ?').get(id) as ProviderRow | undefined;
    if (!row) throw new Error('Model provider not found.');
    const current = providerFromRow(row);
    if (isAutomaticCodexProvider(current)) throw new Error('The codex Provider is managed automatically by the Gateway.');
    const models = [...new Set([...current.models, ...additions])];
    database.prepare('UPDATE gateway_providers SET models = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(models), Date.now(), id);
    return { providerId: current.id, models };
  });
  return add.immediate();
}

export async function deleteProvider(id: string): Promise<void> {
  const row = getDatabase().prepare('SELECT id, name, base_url, protocol, models, api_key, headers, updated_at FROM gateway_providers WHERE id = ?').get(id) as ProviderRow | undefined;
  const current = row ? providerFromRow(row) : undefined;
  if (current && isAutomaticCodexProvider(current)) throw new Error('The codex Provider is managed automatically by the Gateway.');
  const result = getDatabase().prepare('DELETE FROM gateway_providers WHERE id = ? AND id <> ?').run(id, GATEWAY_PROVIDER_ID);
  if (result.changes === 0) throw new Error('Model provider not found.');
}

export async function getProvider(id: string): Promise<GatewayProvider | undefined> {
  if (id === GATEWAY_PROVIDER_ID) return undefined;
  const row = getDatabase().prepare('SELECT id, name, base_url, protocol, models, api_key, headers, updated_at FROM gateway_providers WHERE id = ?').get(id) as ProviderRow | undefined;
  if (!row) return undefined;
  const provider = providerFromRow(row);
  return isAutomaticCodexProvider(provider) && codexAuthStatus().status !== 'connected' ? undefined : provider;
}

export function providerView(provider: GatewayProvider): GatewayProviderView {
  return view(provider);
}

const DEFAULT_RANGE_MS = 24 * 60 * 60 * 1000;

function parseInstant(value: string | undefined): number | null {
  if (!value?.trim()) return null;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Resolves an explicit absolute range. An absent bound falls back to the last 24
 * hours ending now, `to` never runs past the current instant, and an inverted
 * range is rejected rather than silently swapped: a caller that sent the bounds
 * the wrong way round asked for something different from what swapping produces.
 */
function resolveTimeRange(query: GatewayTimeRangeQuery = {}): { fromMs: number; toMs: number } {
  const now = Date.now();
  const requestedTo = parseInstant(query.to);
  const requestedFrom = parseInstant(query.from);
  const toMs = Math.min(requestedTo ?? now, now);
  const fromMs = requestedFrom ?? toMs - DEFAULT_RANGE_MS;
  if (fromMs > toMs) throw new RangeError('The range start must not be later than its end.');
  return { fromMs, toMs };
}

export function recordRequestStat(input: {
  provider: string;
  model: string;
  endpoint: string;
  status: number;
  durationMs: number;
  promptTokens?: number | null;
  inputTokenSemantics?: InputTokenSemantics | null;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  attribution?: GatewayAttribution;
}): void {
  const attribution = input.attribution;
  getDatabase().prepare(`INSERT INTO gateway_request_stats (occurred_at, provider_name, model, endpoint, status, duration_ms, prompt_tokens, input_token_semantics, cache_read_tokens, cache_creation_tokens, completion_tokens, total_tokens, surface, conversation_id, executor, workflow_id, workflow_run_id, coder_id, team_run_id, team_role, node_run_id, agent_run_id, agent_execution_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    Date.now(),
    input.provider || 'Unknown',
    input.model || 'Unknown',
    input.endpoint || '/',
    input.status,
    Math.max(0, Math.round(input.durationMs)),
    input.promptTokens ?? null,
    input.inputTokenSemantics ?? null,
    input.cacheReadTokens ?? null,
    input.cacheCreationTokens ?? null,
    input.completionTokens ?? null,
    input.totalTokens ?? null,
    attribution?.surface ?? UNATTRIBUTED_SURFACE,
    attribution?.conversationId ?? null,
    attribution?.executor ?? null,
    attribution?.workflowId ?? null,
    attribution?.workflowRunId ?? null,
    attribution?.coderId ?? null,
    attribution?.teamRunId ?? null,
    attribution?.teamRole ?? null,
    attribution?.nodeRunId ?? null,
    attribution?.agentRunId ?? null,
    attribution?.agentExecutionId ?? null,
  );
}

// The stored prompt token count is either already cache-exclusive ('fresh') or a
// cache-inclusive total; the breakdown always reports the fresh part. This mirrors
// freshPromptTokens() so the SQL aggregation and the in-memory one agree.
const FRESH_INPUT_SQL = `CASE
  WHEN prompt_tokens IS NULL THEN NULL
  WHEN input_token_semantics = 'total' THEN MAX(0, prompt_tokens - COALESCE(cache_read_tokens, 0) - COALESCE(cache_creation_tokens, 0))
  ELSE prompt_tokens
END`;

// Grouping keys per dimension. Legacy rows have no surface, so every dimension reads
// the surface through the same 'unattributed' fallback used when writing new rows.
const SURFACE_SQL = `COALESCE(surface, '${UNATTRIBUTED_SURFACE}')`;

// The fields each dimension groups on, named as they appear on a group row. Every
// other field of the row stays null so a reader cannot mistake an arbitrary member of
// the group for a property of the group.
const GROUP_BY_FIELDS: Record<GatewayStatsGroupBy, Array<keyof typeof GROUP_FIELD_SQL>> = {
  surface: ['surface'],
  // A conversation's executor traffic is charged to the same conversation, so the
  // surface stays in the key: one row for its model loop, one for its project tasks.
  conversation: ['surface', 'conversationId'],
  agent_run: ['surface', 'agentExecutionId', 'agentRunId', 'executor'],
  executor: ['surface', 'executor'],
  coder: ['coderId', 'teamRunId'],
  workflow: ['workflowId', 'workflowRunId'],
  team_run: ['teamRunId'],
  // A node belongs to exactly one Run or one Workflow run, so both stay in the key and
  // the reader can map a node back to its parent without a second question.
  node_run: ['teamRunId', 'workflowRunId', 'nodeRunId'],
};

const GROUP_FIELD_SQL = {
  surface: { column: SURFACE_SQL, alias: 'surface' },
  conversationId: { column: 'conversation_id', alias: 'conversation_id' },
  agentRunId: { column: 'agent_run_id', alias: 'agent_run_id' },
  agentExecutionId: { column: 'agent_execution_id', alias: 'agent_execution_id' },
  executor: { column: 'executor', alias: 'executor' },
  coderId: { column: 'coder_id', alias: 'coder_id' },
  teamRunId: { column: 'team_run_id', alias: 'team_run_id' },
  workflowId: { column: 'workflow_id', alias: 'workflow_id' },
  workflowRunId: { column: 'workflow_run_id', alias: 'workflow_run_id' },
  nodeRunId: { column: 'node_run_id', alias: 'node_run_id' },
} as const;

/**
 * Rows a dimension is actually about. Grouping by conversation, executor, Team or
 * Workflow without this would collect every unrelated request into one null-keyed
 * row, which reads like a real group and is not one. `surface` has no scope because
 * every request belongs to exactly one surface.
 */
const GROUP_BY_SCOPE: Record<GatewayStatsGroupBy, string | null> = {
  surface: null,
  conversation: 'conversation_id IS NOT NULL',
  agent_run: '(agent_run_id IS NOT NULL OR agent_execution_id IS NOT NULL)',
  executor: 'executor IS NOT NULL',
  coder: 'coder_id IS NOT NULL',
  workflow: 'workflow_id IS NOT NULL',
  team_run: 'team_run_id IS NOT NULL',
  // A Run's traffic recorded before node attribution existed stays visible as one row with
  // a null nodeRunId under its Run, so a reader can tell "not attributed to a node" apart
  // from "no traffic".
  node_run: '(node_run_id IS NOT NULL OR team_run_id IS NOT NULL OR workflow_run_id IS NOT NULL)',
};

type AttributionGroupRow = {
  surface: string | null;
  conversation_id: string | null;
  agent_run_id: string | null;
  agent_execution_id: string | null;
  executor: string | null;
  coder_id: string | null;
  team_run_id: string | null;
  workflow_id: string | null;
  workflow_run_id: string | null;
  node_run_id: string | null;
  requests: number;
  successful: number;
  duration_total: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  total_tokens: number | null;
  usage_requests: number;
  last_request_at: number;
};

// Upper bound on ids in one list filter, well under SQLite's bound-parameter limit.
const ID_LIST_LIMIT = 500;

function idList(value: string | undefined): string[] {
  if (!value) return [];
  return [...new Set(value.split(',').map((id) => id.trim()).filter(Boolean))].slice(0, ID_LIST_LIMIT);
}

/**
 * Builds the attribution filter clause shared by statistics and request details.
 * Requesting 'unattributed' also matches rows stored before surfaces existed, which
 * have no surface at all. The clause compares the bare column rather than the
 * COALESCE expression so the (surface, occurred_at) index stays usable.
 */
function attributionConditions(query: GatewayAttributionQuery): { conditions: string[]; values: Array<string | number> } {
  const conditions: string[] = [];
  const values: Array<string | number> = [];
  const surface = query.surface?.trim();
  if (surface === UNATTRIBUTED_SURFACE) {
    conditions.push(`(surface IS NULL OR surface = '${UNATTRIBUTED_SURFACE}')`);
  } else if (surface) {
    conditions.push('surface = ?');
    values.push(surface);
  }
  const columns: Array<[string, string | undefined]> = [
    ['conversation_id', query.conversationId],
    ['agent_execution_id', query.agentExecutionId],
    ['executor', query.executor],
    ['coder_id', query.coderId],
    ['workflow_id', query.workflowId],
    ['workflow_run_id', query.workflowRunId],
  ];
  for (const [column, value] of columns) {
    const trimmed = value?.trim();
    if (!trimmed) continue;
    conditions.push(`${column} = ?`);
    values.push(trimmed);
  }
  // Run and node ids accept a comma-separated list, so a page of Runs or the nodes of
  // several Runs are answered by one query instead of one query per id.
  const listColumns: Array<[string, string | undefined]> = [
    ['agent_run_id', query.agentRunId],
    ['team_run_id', query.teamRunId],
    ['node_run_id', query.nodeRunId],
  ];
  for (const [column, value] of listColumns) {
    const ids = idList(value);
    if (!ids.length) continue;
    conditions.push(ids.length === 1 ? `${column} = ?` : `${column} IN (${ids.map(() => '?').join(', ')})`);
    values.push(...ids);
  }
  return { conditions, values };
}

/**
 * Aggregates one attribution dimension in SQL. Statistics have a longer retention window, so a
 * wide range can cover far more rows than a page of details; grouping in the database
 * keeps a conversation-level question from materializing every row in the range.
 */
function attributionGroups(
  database: BetterSqlite3.Database,
  fromMs: number,
  toMs: number,
  groupBy: GatewayStatsGroupBy,
  filters: { conditions: string[]; values: Array<string | number> },
): GatewayAttributionGroup[] {
  const fields = GROUP_BY_FIELDS[groupBy];
  const grouped = new Set<string>(fields);
  const projection = (Object.keys(GROUP_FIELD_SQL) as Array<keyof typeof GROUP_FIELD_SQL>).map((field) => {
    const { column, alias } = GROUP_FIELD_SQL[field];
    return grouped.has(field) ? `${column} AS ${alias}` : `NULL AS ${alias}`;
  });
  const keyColumns = fields.map((field) => GROUP_FIELD_SQL[field].column);
  const scope = GROUP_BY_SCOPE[groupBy];
  const where = ['occurred_at >= ?', 'occurred_at <= ?', ...filters.conditions, ...(scope ? [scope] : [])].join(' AND ');
  const rows = database.prepare(`SELECT
      ${projection.join(', ')},
      COUNT(*) AS requests,
      MAX(occurred_at) AS last_request_at,
      SUM(CASE WHEN status >= 200 AND status < 400 THEN 1 ELSE 0 END) AS successful,
      SUM(duration_ms) AS duration_total,
      SUM(${FRESH_INPUT_SQL}) AS prompt_tokens,
      SUM(completion_tokens) AS completion_tokens,
      SUM(cache_read_tokens) AS cache_read_tokens,
      SUM(cache_creation_tokens) AS cache_creation_tokens,
      SUM(total_tokens) AS total_tokens,
      SUM(CASE WHEN total_tokens IS NOT NULL THEN 1 ELSE 0 END) AS usage_requests
    FROM gateway_request_stats
    WHERE ${where}
    GROUP BY ${keyColumns.join(', ')}
    ORDER BY requests DESC`).all(fromMs, toMs, ...filters.values) as AttributionGroupRow[];
  const fieldValue = (row: AttributionGroupRow, field: keyof typeof GROUP_FIELD_SQL): string | null => {
    if (field === 'surface') return row.surface;
    if (field === 'conversationId') return row.conversation_id;
    if (field === 'agentRunId') return row.agent_run_id;
    if (field === 'agentExecutionId') return row.agent_execution_id;
    if (field === 'executor') return row.executor;
    if (field === 'coderId') return row.coder_id;
    if (field === 'teamRunId') return row.team_run_id;
    if (field === 'workflowId') return row.workflow_id;
    if (field === 'nodeRunId') return row.node_run_id;
    return row.workflow_run_id;
  };
  return rows.map((row) => ({
    key: fields.map((field) => fieldValue(row, field) ?? '').join('\u0000'),
    lastRequestAt: new Date(row.last_request_at).toISOString(),
    surface: row.surface as GatewaySurface | null,
    conversationId: row.conversation_id,
    agentRunId: row.agent_run_id,
    agentExecutionId: row.agent_execution_id,
    executor: row.executor,
    coderId: row.coder_id,
    teamRunId: row.team_run_id,
    workflowId: row.workflow_id,
    workflowRunId: row.workflow_run_id,
    nodeRunId: row.node_run_id,
    requests: row.requests,
    successful: row.successful,
    failed: row.requests - row.successful,
    averageLatencyMs: row.requests ? Math.round(row.duration_total / row.requests) : null,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheCreationTokens: row.cache_creation_tokens,
    totalTokens: row.total_tokens,
    usageRequests: row.usage_requests,
  }));
}

export function requestStats(
  query: GatewayTimeRangeQuery & GatewayAttributionQuery & { groupBy?: string } = {},
): GatewayStats {
  const { fromMs, toMs } = resolveTimeRange(query);
  const groupBy = isStatsGroupBy(query.groupBy) ? query.groupBy : 'surface';
  const database = getDatabase();
  return database.transaction(() => {
    const filters = attributionConditions(query);
    const where = ['occurred_at >= ?', 'occurred_at <= ?', ...filters.conditions].join(' AND ');
    const aggregation = `COUNT(*) AS requests, SUM(CASE WHEN status >= 200 AND status < 400 THEN 1 ELSE 0 END) AS successful,
    SUM(duration_ms) AS duration_total, SUM(${FRESH_INPUT_SQL}) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens,
    SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_creation_tokens) AS cache_creation_tokens, SUM(total_tokens) AS total_tokens,
    SUM(CASE WHEN total_tokens IS NOT NULL THEN 1 ELSE 0 END) AS usage_requests`;
    type Totals = {
      requests: number;
      successful: number | null;
      duration_total: number | null;
      prompt_tokens: number | null;
      completion_tokens: number | null;
      cache_read_tokens: number | null;
      cache_creation_tokens: number | null;
      total_tokens: number | null;
      usage_requests: number | null;
    };
    const values = [fromMs, toMs, ...filters.values];
    const rows = database
      .prepare(
        `SELECT provider_name, model, endpoint, status, ${aggregation} FROM gateway_request_stats WHERE ${where} GROUP BY provider_name, model, endpoint, status`,
      )
      .all(...values) as Array<
      Totals & { provider_name: string; model: string; endpoint: string; status: number }
    >;
    const empty = (): Totals => ({
      requests: 0,
      successful: 0,
      duration_total: 0,
      prompt_tokens: null,
      completion_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      total_tokens: null,
      usage_requests: 0,
    });
    const tokens = [
      'prompt_tokens',
      'completion_tokens',
      'cache_read_tokens',
      'cache_creation_tokens',
      'total_tokens',
    ] as const;
    const add = (target: Totals, row: Totals) => {
      target.requests += row.requests;
      target.successful = (target.successful ?? 0) + (row.successful ?? 0);
      target.duration_total = (target.duration_total ?? 0) + (row.duration_total ?? 0);
      target.usage_requests = (target.usage_requests ?? 0) + (row.usage_requests ?? 0);
      for (const token of tokens)
        if (row[token] !== null) target[token] = (target[token] ?? 0) + row[token]!;
    };
    const total = empty();
    const grouped = new Map<
      string,
      {
        provider: string;
        model: string;
        totals: Totals;
        endpoints: Map<string, number>;
        statuses: Map<number, number>;
      }
    >();
    // SQL returns one row per dimension combination, never the individual requests.
    for (const row of rows) {
      add(total, row);
      const key = `${row.provider_name}\u0000${row.model}`;
      let group = grouped.get(key);
      if (!group) {
        group = {
          provider: row.provider_name,
          model: row.model,
          totals: empty(),
          endpoints: new Map(),
          statuses: new Map(),
        };
        grouped.set(key, group);
      }
      add(group.totals, row);
      group.endpoints.set(row.endpoint, (group.endpoints.get(row.endpoint) ?? 0) + row.requests);
      group.statuses.set(row.status, (group.statuses.get(row.status) ?? 0) + row.requests);
    }
    const view = (row: Totals): GatewayUsageTotals => ({
      requests: row.requests,
      successful: row.successful ?? 0,
      failed: row.requests - (row.successful ?? 0),
      averageLatencyMs: row.requests ? Math.round((row.duration_total ?? 0) / row.requests) : null,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheCreationTokens: row.cache_creation_tokens,
      totalTokens: row.total_tokens,
      usageRequests: row.usage_requests ?? 0,
    });
    const breakdown = [...grouped.values()]
      .map((group) => ({
        ...view(group.totals),
        provider: group.provider,
        model: group.model,
        endpoints: [...group.endpoints].map(([endpoint, requests]) => ({ endpoint, requests })),
        statuses: [...group.statuses].map(([status, requests]) => ({ status, requests })),
      }))
      .sort(
        (a, b) =>
          b.requests - a.requests ||
          a.provider.localeCompare(b.provider) ||
          a.model.localeCompare(b.model),
      );
    return {
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      summary: {
        ...view(total),
        successRate: total.requests
          ? Math.round(((total.successful ?? 0) / total.requests) * 1000) / 10
          : null,
      },
      breakdown,
      attribution: { groupBy, groups: attributionGroups(database, fromMs, toMs, groupBy, filters) },
    };
  })();
}

export type GatewayRequestLogResponse =
  | { kind: 'json'; body: unknown }
  | { kind: 'text'; body: string }
  | { kind: 'stream'; body: string }
  | { kind: 'unavailable'; reason: string };

type GatewayRequestLogRow = {
  id: string;
  occurred_at: number;
  provider_name: string;
  model: string;
  endpoint: string;
  status: number;
  duration_ms: number;
  streaming: number;
  surface: string | null;
  conversation_id: string | null;
  agent_run_id: string | null;
  agent_execution_id: string | null;
  executor: string | null;
  workflow_id: string | null;
  workflow_run_id: string | null;
  node_run_id: string | null;
  coder_id: string | null;
  team_run_id: string | null;
  team_role: string | null;
  team_task_attempt_id: string | null;
  team_operation_key: string | null;
  prompt_tokens: number | null;
  input_token_semantics: InputTokenSemantics | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  request_body: string | null;
  response_kind: string;
  response_body: string | null;
};

type GatewayRequestLogListRow = Omit<GatewayRequestLogRow, 'request_body' | 'response_body'>;

// The list view never reads the captured bodies: selecting them pulled ~25 MB from
// disk per page. Only the single-log detail query fetches them.
const REQUEST_LOG_LIST_COLUMNS = 'id, occurred_at, provider_name, model, endpoint, status, duration_ms, streaming, surface, conversation_id, agent_run_id, agent_execution_id, executor, workflow_id, workflow_run_id, node_run_id, coder_id, team_run_id, team_role, team_task_attempt_id, team_operation_key, prompt_tokens, input_token_semantics, cache_read_tokens, cache_creation_tokens, completion_tokens, total_tokens, response_kind';

export function recordRequestLog(input: {
  id?: string | null;
  provider: string;
  model: string;
  endpoint: string;
  status: number;
  durationMs: number;
  streaming: boolean;
  attribution?: GatewayAttribution;
  promptTokens?: number | null;
  inputTokenSemantics?: InputTokenSemantics | null;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  request?: unknown;
  response?: GatewayRequestLogResponse;
}): string {
  const occurredAt = Date.now();
  const database = getDatabase();
  const id = input.id?.trim() || `glog_${randomUUID()}`;
  const attribution = input.attribution;
  const enabled = requestBodyCaptureEnabled();
  const maxBytes = requestLogBodyLimit();
  const requestBody = enabled ? safeJsonText(input.request) : null;
  let response = enabled ? input.response : undefined;
  let responseBody = response ? responseBodyText(response) : null;
  if (responseBody !== null && Buffer.byteLength(responseBody) > maxBytes) {
    response = { kind: 'unavailable', reason: 'The response exceeded the Gateway capture size limit.' };
    responseBody = response.reason;
  }
  database.prepare(`INSERT INTO gateway_request_logs (id, occurred_at, provider_name, model, endpoint, status, duration_ms, streaming, surface, conversation_id, executor, workflow_id, workflow_run_id, node_run_id, coder_id, team_run_id, team_role, team_task_attempt_id, team_operation_key, prompt_tokens, input_token_semantics, cache_read_tokens, cache_creation_tokens, completion_tokens, total_tokens, request_body, response_kind, response_body, agent_run_id, agent_execution_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    occurredAt,
    input.provider || 'Unknown',
    input.model || 'Unknown',
    input.endpoint || '/',
    input.status,
    Math.max(0, Math.round(input.durationMs)),
    input.streaming ? 1 : 0,
    attribution?.surface ?? UNATTRIBUTED_SURFACE,
    attribution?.conversationId ?? null,
    attribution?.executor ?? null,
    attribution?.workflowId ?? null,
    attribution?.workflowRunId ?? null,
    attribution?.nodeRunId ?? null,
    attribution?.coderId ?? null,
    attribution?.teamRunId ?? null,
    attribution?.teamRole ?? null,
    attribution?.teamTaskAttemptId ?? null,
    attribution?.teamOperationKey ?? null,
    input.promptTokens ?? null,
    input.inputTokenSemantics ?? null,
    input.cacheReadTokens ?? null,
    input.cacheCreationTokens ?? null,
    input.completionTokens ?? null,
    input.totalTokens ?? null,
    requestBody !== null && Buffer.byteLength(requestBody) <= maxBytes ? packBody(requestBody) : null,
    response?.kind === 'stream' ? 'sse' : response?.kind ?? 'unavailable',
    packBody(responseBody),
    attribution?.agentRunId ?? null,
    attribution?.agentExecutionId ?? null,
  );
  return id;
}

const PACKED_BODY_PREFIX = 'worklite:z1:';
function packBody(value: string | null): string | null {
  if (!value || (value.length < 2048 && !value.startsWith(PACKED_BODY_PREFIX))) return value;
  const packed = PACKED_BODY_PREFIX + deflateSync(value).toString('base64');
  return packed.length < value.length || value.startsWith(PACKED_BODY_PREFIX) ? packed : value;
}
function unpackBody(value: string | null): string | null {
  return value?.startsWith(PACKED_BODY_PREFIX) ? inflateSync(new Uint8Array(Buffer.from(value.slice(PACKED_BODY_PREFIX.length), 'base64'))).toString() : value;
}
function safeJsonText(value: unknown): string | null {
  if (value === undefined) return null;
  try {
    return JSON.stringify(value) ?? null;
  } catch {
    return null;
  }
}

function responseBodyText(response: GatewayRequestLogResponse): string | null {
  if (response.kind === 'text' || response.kind === 'stream') return response.body;
  if (response.kind === 'unavailable') return response.reason;
  return safeJsonText(response.body);
}

function parseStoredJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(unpackBody(value)!);
  } catch {
    return null;
  }
}

function requestLogResponse(row: GatewayRequestLogRow): GatewayRequestLogResponse {
  if (row.response_kind === 'text') return { kind: 'text', body: unpackBody(row.response_body) ?? '' };
  if (row.response_kind === 'unavailable') return { kind: 'unavailable', reason: unpackBody(row.response_body) ?? 'The response was not captured.' };
  if (row.response_kind === 'sse') return { kind: 'stream', body: unpackBody(row.response_body) ?? '' };
  if (row.response_kind === 'json') return { kind: 'json', body: parseStoredJson(row.response_body) };
  return { kind: 'unavailable', reason: 'The full response was not captured.' };
}

function requestLogListItem(row: GatewayRequestLogListRow) {
  return {
    id: row.id,
    occurredAt: new Date(row.occurred_at).toISOString(),
    provider: row.provider_name,
    model: row.model,
    endpoint: row.endpoint,
    status: row.status,
    durationMs: row.duration_ms,
    streaming: row.streaming === 1,
    // Rows captured before surfaces existed carry no surface; they are reported as
    // 'unattributed' rather than guessed from their other identifiers.
    surface: (row.surface ?? UNATTRIBUTED_SURFACE) as GatewaySurface,
    conversationId: row.conversation_id,
    agentRunId: row.agent_run_id,
    agentExecutionId: row.agent_execution_id,
    executor: row.executor,
    workflowId: row.workflow_id,
    workflowRunId: row.workflow_run_id,
    nodeRunId: row.node_run_id,
    coderId: row.coder_id,
    teamRunId: row.team_run_id,
    teamRole: row.team_role,
    teamTaskAttemptId: row.team_task_attempt_id,
    teamOperationKey: row.team_operation_key,
    promptTokens: freshPromptTokens(row.prompt_tokens, row.input_token_semantics, row.cache_read_tokens, row.cache_creation_tokens),
    completionTokens: row.completion_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheCreationTokens: row.cache_creation_tokens,
    totalTokens: row.total_tokens,
  };
}

const REQUEST_LOG_PAGE_LIMIT = 50;

export function requestLogs(query: GatewayTimeRangeQuery & GatewayAttributionQuery & {
  provider?: string;
  model?: string;
  statusClass?: string;
  limit?: number;
  cursor?: string;
}) {
  const database = getDatabase();
  const { fromMs, toMs } = resolveTimeRange(query);
  // Details and statistics use their configured retention windows, so a range that
  // reaches further back is served as its intersection with the retention window.
  // The reader is told what was actually covered instead of being handed a
  // rejection for a range that is valid against the other store.
  const retainedFromMs = requestLogRetainedFrom();
  const servedFromMs = Math.max(fromMs, retainedFromMs);
  const conditions: string[] = ['occurred_at >= ?', 'occurred_at <= ?'];
  const values: Array<string | number> = [servedFromMs, toMs];
  if (query.provider?.trim()) {
    conditions.push('provider_name = ?');
    values.push(query.provider.trim());
  }
  if (query.model?.trim()) {
    // Rows store the provider and the bare model id separately, while the rest of WorkLite
    // names a model by its public <provider>/<model> id. Accept both spellings so a query
    // copied from a Workflow or Coder setting does not silently match nothing.
    const model = query.model.trim();
    const slash = model.indexOf('/');
    conditions.push(slash > 0 ? '((provider_name = ? AND model = ?) OR model = ?)' : 'model = ?');
    values.push(...(slash > 0 ? [model.slice(0, slash), model.slice(slash + 1), model] : [model]));
  }
  const attribution = attributionConditions(query);
  conditions.push(...attribution.conditions);
  values.push(...attribution.values);
  if (query.statusClass === 'success') conditions.push('status >= 200 AND status < 400');
  if (query.statusClass === 'client_error') conditions.push('status >= 400 AND status < 500');
  if (query.statusClass === 'server_error') conditions.push('status >= 500');
  const cursor = Number(query.cursor ?? '');
  if (Number.isSafeInteger(cursor) && cursor > 0) {
    conditions.push('occurred_at < ?');
    values.push(cursor);
  }
  const requested = Number(query.limit ?? REQUEST_LOG_PAGE_LIMIT);
  const limit = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, REQUEST_LOG_PAGE_LIMIT) : REQUEST_LOG_PAGE_LIMIT;
  const where = `WHERE ${conditions.join(' AND ')}`;
  const rows = database.prepare(`SELECT ${REQUEST_LOG_LIST_COLUMNS} FROM gateway_request_logs ${where} ORDER BY occurred_at DESC, id DESC LIMIT ?`).all(...values, limit + 1) as GatewayRequestLogListRow[];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(requestLogListItem),
    nextCursor: rows.length > limit && last ? String(last.occurred_at) : null,
    retentionHours: REQUEST_LOG_RETENTION_HOURS,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    retainedFrom: new Date(retainedFromMs).toISOString(),
  };
}

// Upper bound on rows one timeline read returns; the newest rows win and the reader is told.
const REQUEST_LOG_TIMELINE_LIMIT = 20_000;

/**
 * The compact per-request timeline of selected nodes inside the retention window: when
 * each request started and what it cost, without bodies or provider details. It lets a
 * caller spread a node's tokens over the node's steps by request start time in one read.
 */
export function requestLogTimeline(query: GatewayTimeRangeQuery & Pick<GatewayAttributionQuery, 'teamRunId' | 'nodeRunId'>) {
  const database = getDatabase();
  const { fromMs, toMs } = resolveTimeRange(query);
  const retainedFromMs = requestLogRetainedFrom();
  const servedFromMs = Math.max(fromMs, retainedFromMs);
  const attribution = attributionConditions({ teamRunId: query.teamRunId, nodeRunId: query.nodeRunId });
  // Without an id filter the timeline would be every request in the window.
  if (!attribution.conditions.length) throw new RangeError('A teamRunId or nodeRunId filter is required.');
  const where = ['occurred_at >= ?', 'occurred_at <= ?', ...attribution.conditions].join(' AND ');
  const rows = database.prepare(`SELECT node_run_id, team_run_id, occurred_at, duration_ms, total_tokens FROM gateway_request_logs WHERE ${where} ORDER BY occurred_at DESC LIMIT ?`)
    .all(servedFromMs, toMs, ...attribution.values, REQUEST_LOG_TIMELINE_LIMIT + 1) as Array<{ node_run_id: string | null; team_run_id: string | null; occurred_at: number; duration_ms: number; total_tokens: number | null }>;
  const truncated = rows.length > REQUEST_LOG_TIMELINE_LIMIT;
  return {
    // occurred_at is recorded when the response finished, so the start is derived from it.
    items: rows.slice(0, REQUEST_LOG_TIMELINE_LIMIT).map((row) => ({
      nodeRunId: row.node_run_id,
      teamRunId: row.team_run_id,
      startedAt: new Date(row.occurred_at - row.duration_ms).toISOString(),
      occurredAt: new Date(row.occurred_at).toISOString(),
      totalTokens: row.total_tokens,
    })),
    truncated,
    retentionHours: REQUEST_LOG_RETENTION_HOURS,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    retainedFrom: new Date(retainedFromMs).toISOString(),
  };
}

function requestLogDetail(row: GatewayRequestLogListRow, bodies?: GatewayRequestLogRow) {
  const response: GatewayRequestLogResponse = bodies ? requestLogResponse(bodies) : {
    kind: 'unavailable',
    reason: 'Request and response bodies require authorized Gateway replay access.',
  };
  return { ...requestLogListItem(row), request: bodies ? parseStoredJson(bodies.request_body) : null, response };
}

function requestLogRetainedFrom(): number {
  return REQUEST_LOG_RETENTION_MS ? Date.now() - REQUEST_LOG_RETENTION_MS : 0;
}

export function requestLog(requestLogId: string, includeBodies = false) {
  const database = getDatabase();
  const columns = includeBodies ? '*' : REQUEST_LOG_LIST_COLUMNS;
  const row = database.prepare(`SELECT ${columns} FROM gateway_request_logs WHERE id = ? AND occurred_at >= ?`)
    .get(requestLogId, requestLogRetainedFrom()) as GatewayRequestLogRow | undefined;
  return row ? requestLogDetail(row, includeBodies ? row : undefined) : null;
}

const REPLAY_SCOPE_COLUMNS = {
  conversationId: 'conversation_id',
  agentExecutionId: 'agent_execution_id',
  agentRunId: 'agent_run_id',
  workflowRunId: 'workflow_run_id',
  teamRunId: 'team_run_id',
} as const;

export function requestLogReplay(query: Record<string, string | undefined>) {
  const scopes = Object.entries(REPLAY_SCOPE_COLUMNS)
    .flatMap(([key, column]) => query[key]?.trim() ? [{ key, column, value: query[key].trim() }] : []);
  if (scopes.length !== 1) throw new RangeError('Provide exactly one conversation or execution ID.');
  const [{ key, column, value }] = scopes;
  const retainedFrom = requestLogRetainedFrom();
  const start = '(occurred_at - duration_ms)';
  const values: Array<string | number> = [value, retainedFrom];
  let after = '';
  if (query.cursor !== undefined) {
    const cursor = /^(-?\d+):([\s\S]+)$/.exec(query.cursor);
    const time = Number(cursor?.[1]);
    if (!cursor || !Number.isSafeInteger(time)) throw new RangeError('Invalid Gateway replay cursor.');
    after = `AND (${start}, id) > (?, ?)`;
    values.push(time, cursor[2]);
  }

  // Fetch at most one payload per page, even if both bodies are at the capture limit.
  const database = getDatabase();
  const row = database.prepare(`
    WITH page AS (
      SELECT id, ${start} AS started_at FROM gateway_request_logs
      WHERE ${column} = ? AND occurred_at >= ? ${after}
      ORDER BY started_at, id LIMIT 2
    )
    SELECT logs.*, page.started_at, (SELECT count(*) FROM page) AS page_count
    FROM page JOIN gateway_request_logs AS logs USING (id)
    ORDER BY page.started_at, page.id LIMIT 1
  `).get(...values) as (GatewayRequestLogRow & { started_at: number; page_count: number }) | undefined;
  const detail = row ? requestLogDetail(row, row) : null;
  return {
    scope: { [key]: value },
    retentionHours: REQUEST_LOG_RETENTION_HOURS,
    retainedFrom: new Date(retainedFrom).toISOString(),
    item: row && detail ? {
      ...detail,
      startedAt: new Date(row.started_at).toISOString(),
      requestSectionBytes: requestSectionBytes(detail.request),
    } : null,
    nextCursor: row && row.page_count > 1 ? `${row.started_at}:${row.id}` : null,
  };
}
