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

const originalDatabasePath = process.env.WORKLITE_GATEWAY_DB_PATH;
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
    process.env.WORKLITE_GATEWAY_DB_PATH = testDatabasePath;
    prepareGatewayDatabase();
    stat({}, 12);

    stat({ 'x-worklite-surface': 'chat', 'x-worklite-conversation-id': 'aex_one' }, 100);
    stat({ 'x-worklite-surface': 'chat', 'x-worklite-conversation-id': 'aex_two' }, 200);
    stat({ 'x-worklite-surface': 'coder', 'x-worklite-conversation-id': 'aex_one', 'x-worklite-executor': 'claude' }, 400);
    stat({ 'x-worklite-surface': 'coder' }, 800);
  });

  afterAll(() => {
    if (originalDatabasePath === undefined) delete process.env.WORKLITE_GATEWAY_DB_PATH;
    else process.env.WORKLITE_GATEWAY_DB_PATH = originalDatabasePath;
    rmSync(testDirectory, { recursive: true, force: true });
  });

  it('reads the declared surface and falls back to unattributed', () => {
    expect(attribution({ 'x-worklite-surface': 'coder' }).surface).toBe('coder');
    expect(attribution({ 'x-worklite-surface': 'unknown' }).surface).toBe('unattributed');
    expect(attribution({}).surface).toBe('unattributed');
  });

  it('groups every request by surface, including unattributed requests', () => {
    const stats = requestStats({ from, to, groupBy: 'surface' });
    expect(stats.attribution.groupBy).toBe('surface');
    const bySurface = new Map(stats.attribution.groups.map((group) => [group.surface, group]));
    expect(bySurface.get('chat')).toEqual(expect.objectContaining({ requests: 2, totalTokens: 300 }));
    expect(bySurface.get('coder')).toEqual(expect.objectContaining({ requests: 2, totalTokens: 1200 }));
    expect(bySurface.get('unattributed')).toEqual(expect.objectContaining({ requests: 1, totalTokens: 12 }));
    // Surface grouping is total, so its requests add up to the unfiltered summary.
    expect(stats.attribution.groups.reduce((sum, group) => sum + group.requests, 0)).toBe(stats.summary.requests);
  });

  it('keeps a conversation Chat loop and its coder task in separate groups', () => {
    const stats = requestStats({ from, to, groupBy: 'conversation' });
    const tokensBySurface = new Map(stats.attribution.groups
      .filter((group) => group.conversationId === 'aex_one')
      .map((group) => [group.surface, group.totalTokens]));
    expect(tokensBySurface.get('chat')).toBe(100);
    expect(tokensBySurface.get('coder')).toBe(400);
    expect(tokensBySurface.size).toBe(2);
    // Traffic without a conversation is absent rather than collected into a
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

  it('groups executor usage only where an executor is present', () => {
    const byExecutor = requestStats({ from, to, groupBy: 'executor' });
    expect(byExecutor.attribution.groups).toEqual([
      expect.objectContaining({ surface: 'coder', executor: 'claude', requests: 1, totalTokens: 400 }),
    ]);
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
  });

  it('records the conversation on request details and filters them by it', () => {
    const coder = attribution({ 'x-worklite-surface': 'coder', 'x-worklite-conversation-id': 'aex_details' });
    recordRequestLog({ id: 'glog_coder_usage', provider: 'test', model: 'coder', endpoint: '/v1/messages', status: 200, durationMs: 5, streaming: false,
      promptTokens: 10, inputTokenSemantics: 'fresh', cacheReadTokens: 20, cacheCreationTokens: 30, completionTokens: 4, totalTokens: 64, attribution: coder,
      request: {}, response: { kind: 'json', body: {} } });
    expect(requestLogs({ from, to, surface: 'coder', conversationId: 'aex_details' }).items).toEqual([
      expect.objectContaining({ id: 'glog_coder_usage', surface: 'coder', conversationId: 'aex_details', cacheReadTokens: 20, cacheCreationTokens: 30 }),
    ]);
  });
});
