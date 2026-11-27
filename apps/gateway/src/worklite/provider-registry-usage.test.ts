import { vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  prepareGatewayDatabase,
  recordRequestLog,
  recordRequestStat,
  requestLogs,
  requestLog,
  requestStats,
} from './provider-registry';

const originalDatabasePath = process.env.WORKLITE_GATEWAY_DB_PATH;
const testDirectory = mkdtempSync(join(tmpdir(), 'worklite-usage-registry-'));
const testDatabasePath = join(testDirectory, 'gateway.db');

describe('gateway usage storage', () => {
  beforeAll(() => {
    process.env.WORKLITE_GATEWAY_DB_PATH = testDatabasePath;
    prepareGatewayDatabase();
  });

  afterEach(() => vi.unstubAllEnvs());

  afterAll(() => {
    if (originalDatabasePath === undefined)
      delete process.env.WORKLITE_GATEWAY_DB_PATH;
    else process.env.WORKLITE_GATEWAY_DB_PATH = originalDatabasePath;
    rmSync(testDirectory, { recursive: true, force: true });
  });

  it('returns normalized token values for statistics and request details', () => {
    const from = new Date(Date.now() - 60_000).toISOString();
    const to = new Date(Date.now() + 60_000).toISOString();
    recordRequestStat({
      provider: 'openai',
      model: 'test-model',
      endpoint: '/v1/chat/completions',
      status: 200,
      durationMs: 12,
      promptTokens: 100,
      inputTokenSemantics: 'total',
      cacheReadTokens: 70,
      cacheCreationTokens: 0,
      completionTokens: 5,
      totalTokens: 105,
    });
    recordRequestLog({
      id: 'glog_usage_test',
      provider: 'openai',
      model: 'test-model',
      endpoint: '/v1/chat/completions',
      status: 200,
      durationMs: 12,
      streaming: false,
      promptTokens: 100,
      inputTokenSemantics: 'total',
      cacheReadTokens: 70,
      cacheCreationTokens: 0,
      completionTokens: 5,
      totalTokens: 105,
      request: { model: 'test-model' },
      response: { kind: 'json', body: { usage: { prompt_tokens: 100 } } },
    });

    const stats = requestStats({ from, to });
    expect(stats.summary).toEqual(
      expect.objectContaining({
        promptTokens: 30,
        completionTokens: 5,
        cacheReadTokens: 70,
        cacheCreationTokens: 0,
        totalTokens: 105,
        usageRequests: 1,
      })
    );

    const logs = requestLogs({ from, to });
    expect(logs.items[0]).toEqual(
      expect.objectContaining({
        id: 'glog_usage_test',
        promptTokens: 30,
        completionTokens: 5,
        cacheReadTokens: 70,
        cacheCreationTokens: 0,
        totalTokens: 105,
      })
    );

    // WorkLite names models as <provider>/<model>; the stored row keeps them apart.
    expect(requestLogs({ from, to, model: 'openai/test-model' }).items.map((item) => item.id)).toEqual(['glog_usage_test']);
    expect(requestLogs({ from, to, model: 'test-model' }).items.map((item) => item.id)).toEqual(['glog_usage_test']);
    expect(requestLogs({ from, to, model: 'other/test-model' }).items).toEqual([]);
  });
  it('compresses full bodies losslessly and leaves expiry writes to maintenance', () => {
    vi.stubEnv('GATEWAY_REQUEST_LOG_CAPTURE_BODIES', 'true');
    const request = { messages: [{ role: 'user', content: '长上下文 '.repeat(10000) }] };
    const response = { kind: 'text' as const, body: '完整响应 '.repeat(10000) };
    recordRequestLog({ id: 'glog_packed', provider: 'packed', model: 'test', endpoint: '/responses', status: 200, durationMs: 1, streaming: false, request, response });
    expect(requestLog('glog_packed', true)).toEqual(expect.objectContaining({ request, response }));
    const db = new BetterSqlite3(testDatabasePath);
    try {
      const stored = db.prepare('SELECT request_body, response_body FROM gateway_request_logs WHERE id=?').get('glog_packed') as { request_body: string; response_body: string };
      expect(stored.request_body.length).toBeLessThan(JSON.stringify(request).length / 10);
      expect(stored.response_body.length).toBeLessThan(response.body.length / 10);
      db.prepare('UPDATE gateway_request_logs SET occurred_at=? WHERE id=?').run(Date.now()-13*3600000, 'glog_packed');
      expect(requestLog('glog_packed')).toBeNull();
      expect(requestLogs({ from: new Date(Date.now()-24*3600000).toISOString(), to: new Date().toISOString() }).items.some((item) => item.id === 'glog_packed')).toBe(false);
      expect(db.prepare('SELECT id FROM gateway_request_logs WHERE id=?').get('glog_packed')).toEqual({ id: 'glog_packed' });
    } finally { db.close(); }
  });

});
