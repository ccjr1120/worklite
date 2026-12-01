import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { vi } from 'vitest';
import app from '../index';
import { readAttribution } from './attribution';
import { createProvider, recordRequestLog, stopGatewayDatabaseMaintenance } from './provider-registry';


const databasePath = vi.hoisted(() => {
  const path = `${process.cwd()}/.tmp-replay-${process.pid}-${Date.now()}/gateway.db`;
  process.env.WORKLITE_GATEWAY_DB_PATH = path;
  process.env.WORKLITE_PREFLIGHT = '1';
  process.env.GATEWAY_REQUEST_LOG_RETENTION_HOURS = '12';
  return path;
});

const token = 'operator-replay-test-secret';
const authorized = { headers: { Authorization: `Bearer ${token}` } };
const replay = '/worklite/request-logs/replay';
const conversationId = 'aex_replay_test';
const body = {
  model: 'replay-test/model',
  stream: true,
  messages: [
    { role: 'system', content: '系统提示' },
    { role: 'user', content: '用户提示' },
  ],
  tools: [{ type: 'function', function: { name: 'test_tool', parameters: { type: 'object' } } }],
};


async function streamRequest(id: string, scope = conversationId): Promise<string> {
  const events = [
    { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta: { content: '输出' }, finish_reason: null }] },
    { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } },
  ].map(event => `data: ${JSON.stringify(event)}\r\n\r\n`);
  const upstream = new Response(events.join('') + 'data: [DONE]\r\n\r\n', { headers: { 'content-type': 'text/event-stream' } });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(upstream);
  try {
    const response = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-worklite-log-id': id,
        'x-worklite-surface': 'chat',
        'x-worklite-conversation-id': scope,
      },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    const [url, sent] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(sent?.body).toBe(JSON.stringify({ ...body, model: 'model' }));
    const forwarded = new Headers(sent?.headers);
    expect(forwarded.get('authorization')).toBe('Bearer upstream-secret');
    expect(forwarded.has('x-worklite-conversation-id')).toBe(false);
    const output = await response.text();
    expect(output).toContain('输出');
    expect(output).toContain('"model":"model"');
    expect(output).toContain('data: [DONE]');
    await vi.waitFor(async () => {
      const detail = await app.request(`/worklite/request-logs/${id}`);
      expect(await detail.json()).toMatchObject({ id, totalTokens: 9, request: null, response: { kind: 'unavailable' } });
    });
    return output;
  } finally {
    fetchMock.mockRestore();
  }
}

function seed(id: string, scope: string, durationMs = 10, request: unknown = { instructions: '调试' }) {
  const attribution = readAttribution(name => name === 'x-worklite-agent-execution-id' ? scope : null);
  recordRequestLog({
    id, durationMs, attribution, provider: 'test', model: 'model', endpoint: '/v1/responses',
    status: 200, streaming: false, request, response: { kind: 'json', body: { output: '结果' } },
  });
}

describe('Gateway session replay', () => {
  beforeAll(async () => {
    await createProvider({ name: 'replay-test', protocol: 'openai/chat', baseURL: 'https://api.openai.com/v1', apiKey: 'upstream-secret', models: ['model'] });
  });

  afterEach(() => vi.unstubAllEnvs());

  afterAll(() => {
    stopGatewayDatabaseMaintenance();
    rmSync(dirname(databasePath), { recursive: true, force: true });
  });

  it('writes only metadata while capture is disabled and retains streaming usage', async () => {
    vi.stubEnv('GATEWAY_REQUEST_LOG_CAPTURE_BODIES', undefined);
    vi.stubEnv('GATEWAY_REQUEST_LOG_REPLAY_TOKEN', token);
    await streamRequest('glog_replay_disabled', 'aex_capture_disabled');

    const db = new BetterSqlite3(databasePath, { readonly: true });
    try {
      expect(db.prepare('SELECT request_body, response_body FROM gateway_request_logs WHERE id = ?').get('glog_replay_disabled'))
        .toEqual({ request_body: null, response_body: null });
    } finally { db.close(); }
    expect((await app.request(`${replay}?conversationId=aex_capture_disabled`, authorized)).status).toBe(403);
    vi.stubEnv('GATEWAY_REQUEST_LOG_CAPTURE_BODIES', 'true');
    const response = await app.request(`${replay}?conversationId=aex_capture_disabled`, authorized);
    expect(await response.json()).toMatchObject({
      item: { request: null, response: { kind: 'unavailable' } },
    });
  });

  it('replays only authorized, attributed payloads and preserves the stream sent to the client', async () => {
    vi.stubEnv('GATEWAY_REQUEST_LOG_CAPTURE_BODIES', 'true');
    vi.stubEnv('GATEWAY_REQUEST_LOG_REPLAY_TOKEN', token);
    const output = await streamRequest('glog_replay_enabled');
    const url = `${replay}?conversationId=${conversationId}`;
    expect((await app.request(url)).status).toBe(403);
    expect((await app.request(url, { headers: { Authorization: 'Bearer wrong-token' } })).status).toBe(403);
    expect((await app.request(replay, authorized)).status).toBe(400);
    expect((await app.request(`${url}&teamRunId=another-run`, authorized)).status).toBe(400);

    const firstResponse = await app.request(url, authorized);
    expect(firstResponse.headers.get('cache-control')).toBe('no-store');
    const page = await firstResponse.json();
    expect(page).toMatchObject({
      scope: { conversationId },
      item: {
        id: 'glog_replay_enabled',
        request: { ...body, model: 'model' },
        response: { kind: 'stream', body: output },
        requestSectionBytes: {
          system: Buffer.byteLength(JSON.stringify(body.messages[0])),
          tools: Buffer.byteLength(JSON.stringify(body.tools)),
          messages: Buffer.byteLength(JSON.stringify(body.messages[1])),
        },
      },
    });
    expect(JSON.stringify(page)).not.toContain('upstream-secret');
  });

  it('pages by request start and id, including ties, while excluding expired and other runs', async () => {
    vi.stubEnv('GATEWAY_REQUEST_LOG_CAPTURE_BODIES', 'true');
    vi.stubEnv('GATEWAY_REQUEST_LOG_REPLAY_TOKEN', token);
    const scope = 'aex_replay_order';
    seed('glog_replay_a', scope, 20);
    seed('glog_replay_b', scope, 20);
    seed('glog_replay_z', scope, 40);
    seed('glog_replay_other', 'aex_other');
    seed('glog_replay_expired', scope);
    const db = new BetterSqlite3(databasePath);
    try {
      const now = Date.now();
      db.prepare('UPDATE gateway_request_logs SET occurred_at = ? WHERE agent_execution_id = ?').run(now, scope);
      db.prepare('UPDATE gateway_request_logs SET occurred_at = ? WHERE id = ?').run(now - 13 * 3_600_000, 'glog_replay_expired');
    } finally { db.close(); }

    const url = `${replay}?agentExecutionId=${scope}`;
    expect((await app.request(`${url}&cursor=invalid`, authorized)).status).toBe(400);
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 3; i++) {
      const page = await (await app.request(cursor ? `${url}&cursor=${encodeURIComponent(cursor)}` : url, authorized)).json();
      expect(page.item).toMatchObject({
        request: { instructions: '调试' },
        response: { kind: 'json', body: { output: '结果' } },
        requestSectionBytes: { system: Buffer.byteLength(JSON.stringify('调试')), tools: 0, messages: 0 },
      });
      ids.push(page.item.id);
      cursor = page.nextCursor;
    }
    expect(ids).toEqual(['glog_replay_z', 'glog_replay_a', 'glog_replay_b']);
    expect(cursor).toBeNull();
  });

  it('keeps a metadata row for oversized payloads', async () => {
    vi.stubEnv('GATEWAY_REQUEST_LOG_CAPTURE_BODIES', 'true');
    vi.stubEnv('GATEWAY_REQUEST_LOG_REPLAY_TOKEN', token);
    vi.stubEnv('GATEWAY_REQUEST_LOG_MAX_BODY_MIB', '1');
    const big = 'x'.repeat(1024 * 1024 + 1);
    recordRequestLog({
      id: 'glog_oversized', durationMs: 1, provider: 'test', model: 'model', endpoint: '/v1/responses',
      status: 200, streaming: false, request: { input: big }, response: { kind: 'text', body: big },
    });
    const result = await app.request('/worklite/request-logs/glog_oversized', authorized);
    expect(await result.json()).toMatchObject({
      id: 'glog_oversized',
      request: null,
      response: { kind: 'unavailable', reason: expect.stringContaining('size limit') },
    });
  });
});
