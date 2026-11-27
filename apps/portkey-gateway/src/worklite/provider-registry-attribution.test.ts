import BetterSqlite3 from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAttribution, type GatewayAttribution } from './attribution';
import {
  prepareGatewayDatabase,
  recordRequestStat,
  recordRequestLog,
  requestLogs,
  requestStats,
} from './provider-registry';

const originalDatabasePath = process.env.PORTKEY_GATEWAY_DB_PATH;
const testDirectory = mkdtempSync(join(tmpdir(), 'worklite-attribution-registry-'));
const testDatabasePath = join(testDirectory, 'gateway.db');

function attribution(headers: Record<string, string>): GatewayAttribution {
  return readAttribution((name) => headers[name] ?? null);
}

function stat(headers: Record<string, string>, tokens: number): void {
  recordRequestStat({
    provider: 'openai',
    model: 'test-model',
    endpoint: '/v1/messages',
    status: 200,
    durationMs: 10,
    promptTokens: tokens,
    inputTokenSemantics: 'fresh',
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    completionTokens: 0,
    totalTokens: tokens,
    attribution: attribution(headers),
  });
}

describe('gateway usage attribution', () => {
  const from = new Date(Date.now() - 60_000).toISOString();
  const to = new Date(Date.now() + 60_000).toISOString();

  beforeAll(() => {
    // A pre-attribution statistics table, so the migration path and the handling of
    // rows that were recorded before surfaces existed are both exercised.
    const legacyDatabase = new BetterSqlite3(testDatabasePath);
    legacyDatabase.exec(`
      CREATE TABLE gateway_request_stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        occurred_at INTEGER NOT NULL,
        provider_name TEXT NOT NULL,
        model TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        status INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER
      );
    `);
    legacyDatabase
      .prepare('INSERT INTO gateway_request_stats (occurred_at, provider_name, model, endpoint, status, duration_ms, prompt_tokens, completion_tokens, total_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(Date.now(), 'legacy-provider', 'legacy-model', '/v1/messages', 200, 3, 10, 2, 12);
    legacyDatabase.close();

    process.env.PORTKEY_GATEWAY_DB_PATH = testDatabasePath;
    prepareGatewayDatabase();

    stat({ 'x-worklite-surface': 'chat', 'x-worklite-conversation-id': 'aex_one' }, 100);
    stat({ 'x-worklite-surface': 'chat', 'x-worklite-conversation-id': 'aex_two' }, 200);
    stat({
      'x-worklite-surface': 'chat_investigation',
      'x-worklite-conversation-id': 'aex_one',
      'x-worklite-executor': 'claude',
    }, 400);
    stat({
      'x-worklite-surface': 'coder',
      'x-worklite-team-id': 'team_one',
      'x-worklite-team-run-id': 'atrun_one',
      'x-worklite-team-role': 'developer',
    }, 800);
  });

  afterAll(() => {
    if (originalDatabasePath === undefined) delete process.env.PORTKEY_GATEWAY_DB_PATH;
    else process.env.PORTKEY_GATEWAY_DB_PATH = originalDatabasePath;
    rmSync(testDirectory, { recursive: true, force: true });
  });

  it('reads the declared surface and falls back to unattributed', () => {
    expect(attribution({ 'x-worklite-surface': 'chat_investigation' }).surface).toBe('chat_investigation');
    expect(attribution({ 'x-worklite-surface': 'unknown' }).surface).toBe('unattributed');
    expect(attribution({}).surface).toBe('unattributed');
  });

  it('groups every request by surface and reports pre-attribution rows as unattributed', () => {
    const stats = requestStats({ from, to, groupBy: 'surface' });
    expect(stats.attribution.groupBy).toBe('surface');
    const bySurface = new Map(stats.attribution.groups.map((group) => [group.surface, group]));
    expect(bySurface.get('chat')).toEqual(expect.objectContaining({ requests: 2, totalTokens: 300 }));
    expect(bySurface.get('chat_investigation')).toEqual(expect.objectContaining({ requests: 1, totalTokens: 400 }));
    expect(bySurface.get('coder')).toEqual(expect.objectContaining({ requests: 1, totalTokens: 800 }));
    expect(bySurface.get('unattributed')).toEqual(expect.objectContaining({ requests: 1, totalTokens: 12 }));
    // Surface grouping is total, so its requests add up to the unfiltered summary.
    expect(stats.attribution.groups.reduce((sum, group) => sum + group.requests, 0)).toBe(stats.summary.requests);
  });

  it('keeps a conversation model loop and its investigator in separate groups', () => {
    const stats = requestStats({ from, to, groupBy: 'conversation' });
    const tokensBySurface = new Map(stats.attribution.groups
      .filter((group) => group.conversationId === 'aex_one')
      .map((group) => [group.surface, group.totalTokens]));
    expect(tokensBySurface.get('chat')).toBe(100);
    expect(tokensBySurface.get('chat_investigation')).toBe(400);
    expect(tokensBySurface.size).toBe(2);
    // Team traffic has no conversation, so it is absent rather than collected into a
    // null-keyed row that reads like a real conversation.
    expect(stats.attribution.groups.every((group) => group.conversationId !== null)).toBe(true);
  });

  it('narrows statistics to one surface and one conversation', () => {
    const scoped = requestStats({ from, to, groupBy: 'conversation', conversationId: 'aex_one' });
    expect(scoped.summary.requests).toBe(2);
    expect(scoped.summary.totalTokens).toBe(500);

    const chatOnly = requestStats({ from, to, surface: 'chat' });
    expect(chatOnly.summary.requests).toBe(2);
    expect(chatOnly.summary.totalTokens).toBe(300);
  });

  it('groups Team and executor usage only where that identifier is present', () => {
    const byTeam = requestStats({ from, to, groupBy: 'coder' });
    expect(byTeam.attribution.groups).toEqual([
      expect.objectContaining({ coderId: 'team_one', teamRunId: 'atrun_one', requests: 1, totalTokens: 800 }),
    ]);

    const byExecutor = requestStats({ from, to, groupBy: 'executor' });
    expect(byExecutor.attribution.groups).toEqual([
      expect.objectContaining({ surface: 'chat_investigation', executor: 'claude', requests: 1, totalTokens: 400 }),
    ]);
  });

  // Runs here are recorded after the earlier tests so their expectations are unaffected.
  it('groups by Run and by node, keeps pre-node traffic visible, and filters by id lists', () => {
    const node = (run: string, nodeRunId: string | null, tokens: number) => stat({
      'x-worklite-surface': 'coder',
      'x-worklite-team-id': 'team_two',
      'x-worklite-team-run-id': run,
      ...(nodeRunId ? { 'x-worklite-node-run-id': nodeRunId } : {}),
    }, tokens);
    node('atrun_two', 'atatt_a', 10);
    node('atrun_two', 'atatt_a', 5);
    node('atrun_two', 'atatt_b', 20);
    node('atrun_two', null, 7);
    node('atrun_three', 'atatt_c', 30);

    const byRun = requestStats({ from, to, groupBy: 'team_run', teamRunId: 'atrun_two,atrun_three' });
    const runTokens = new Map(byRun.attribution.groups.map((group) => [group.teamRunId, group.totalTokens]));
    expect(runTokens).toEqual(new Map([['atrun_two', 42], ['atrun_three', 30]]));

    const byNode = requestStats({ from, to, groupBy: 'node_run', teamRunId: 'atrun_two' });
    const nodeTokens = new Map(byNode.attribution.groups.map((group) => [group.nodeRunId, group.totalTokens]));
    expect(nodeTokens).toEqual(new Map([['atatt_a', 15], ['atatt_b', 20], [null, 7]]));
    expect(byNode.attribution.groups.every((group) => group.teamRunId === 'atrun_two')).toBe(true);

    const oneNode = requestStats({ from, to, nodeRunId: 'atatt_b,atatt_c' });
    expect(oneNode.summary.totalTokens).toBe(50);
  });

  it('reports the newest request timestamp and the full Chat conversation ID', () => {
    const conversationId = 'aex_62fe8a2e-f4a8-455f-83e7-b872efa17944';
    const headers = { 'x-worklite-surface': 'chat', 'x-worklite-conversation-id': conversationId };
    stat(headers, 5);
    stat(headers, 10);
    const latest = Date.now() - 1000;
    const database = new BetterSqlite3(testDatabasePath);
    try {
      database.prepare('UPDATE gateway_request_stats SET occurred_at = ? - (total_tokens = 5) * 1000 WHERE conversation_id = ?').run(latest, conversationId);
    } finally {
      database.close();
    }

    const query = { from: new Date(latest - 1000).toISOString(), to: new Date(latest).toISOString(), conversationId };
    expect(requestStats({ ...query, groupBy: 'conversation' }).attribution.groups).toEqual([
      expect.objectContaining({ conversationId, lastRequestAt: new Date(latest).toISOString(), requests: 2, totalTokens: 15 }),
    ]);
    const byAgent = requestStats({ ...query, groupBy: 'agent_run' });
    expect(byAgent.attribution.groups).toEqual([]);
    expect(byAgent.summary).toMatchObject({ requests: 2, totalTokens: 15 });
  });

  it('retains Agent invocation and execution attribution across statistics and request details', () => {
    const base = { 'x-worklite-surface': 'agent', 'x-worklite-agent-execution-id': 'aex_agent_usage' };
    stat({ ...base, 'x-worklite-agent-run-id': 'air_lead' }, 12);
    const executor = attribution({ ...base, 'x-worklite-agent-run-id': 'air_child', 'x-worklite-executor': 'claude' });
    recordRequestStat({ provider: 'test', model: 'executor', endpoint: '/v1/messages', status: 200, durationMs: 5,
      promptTokens: 10, inputTokenSemantics: 'fresh', cacheReadTokens: 20, cacheCreationTokens: 30, completionTokens: 4, totalTokens: 64, attribution: executor });
    recordRequestLog({ id: 'glog_agent_usage', provider: 'test', model: 'executor', endpoint: '/v1/messages', status: 200, durationMs: 5, streaming: false,
      promptTokens: 10, inputTokenSemantics: 'fresh', cacheReadTokens: 20, cacheCreationTokens: 30, completionTokens: 4, totalTokens: 64, attribution: executor,
      request: {}, response: { kind: 'json', body: {} } });
    const result = requestStats({ from, to, agentExecutionId: 'aex_agent_usage', groupBy: 'agent_run' });
    expect(result.summary.totalTokens).toBe(76);
    expect(result.attribution.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ agentRunId: 'air_lead', agentExecutionId: 'aex_agent_usage', executor: null, totalTokens: 12 }),
      expect.objectContaining({ agentRunId: 'air_child', executor: 'claude', promptTokens: 10, cacheReadTokens: 20, cacheCreationTokens: 30, totalTokens: 64 }),
    ]));
    expect(requestStats({ from, to, agentRunId: 'air_child' }).summary.totalTokens).toBe(64);
    expect(requestStats({ from, to, agentRunId: 'air_lead,air_child' }).summary.totalTokens).toBe(76);
    expect(requestStats({ from, to, agentRunId: 'historical_untagged' }).summary.totalTokens).toBeNull();
    expect(requestLogs({ from, to, agentRunId: 'air_child', agentExecutionId: 'aex_agent_usage' }).items).toEqual([
      expect.objectContaining({ id: 'glog_agent_usage', agentRunId: 'air_child', agentExecutionId: 'aex_agent_usage', executor: 'claude', cacheReadTokens: 20, cacheCreationTokens: 30 }),
    ]);
  });
});
