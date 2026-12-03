// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { platformSkillPackageFiles } from './client';

const files = new Map(platformSkillPackageFiles().map((file) => [file.path, file.content]));
const tools = JSON.parse(files.get('scripts/tools.json')!);
const libUrl = `data:text/javascript;base64,${Buffer.from(files.get('scripts/lib.mjs')!).toString('base64')}`;

function run(name: string, input: unknown, body: unknown = {}) {
  const source = files.get(`scripts/${name.replaceAll('_', '-')}.mjs`)!
    .replace("#!/usr/bin/env node\n", "")
    .replace("'./lib.mjs'", JSON.stringify(libUrl));
  const script = `process.argv = [process.execPath, "query.mjs", ${JSON.stringify(JSON.stringify(input))}];
globalThis.fetch = async (url, init) => {
    console.error(JSON.stringify({ url: String(url), method: init?.method, redirect: init?.redirect }));
    return new Response(${JSON.stringify(JSON.stringify(body))}, { status: 200 });
  };\n${source}`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(input)], {
    env: { ...process.env, WORKLITE_API_URL: 'http://unused.invalid/api' }, encoding: 'utf8',
  });
}

describe('split platform read Skills', () => {
  it('publishes the bounded Agent read contract', () => {
    expect(tools['scripts/query-agents.mjs']).toMatchObject({ name: 'query_agents', inputSchema: {
      required: ['path'], additionalProperties: false, properties: { method: { enum: ['GET'] } },
    } });
    expect(tools['scripts/query-platform.mjs'].description).not.toContain('GET: /agents');
  });

  it.each(['/agents', '/agents/owner', '/agents/owner/sub-agents/child', '/agent-actions/action'])('reads %s with redaction and pagination', (path) => {
    const result = run('query_agents', { path, fields: ['name', 'apiKey', 'nested'], query: { limit: 3 }, cursor: 'next page' }, { name: 'Agent', apiKey: 'private', nested: { access_token: 'secret', tokenCount: 42 } });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const output = JSON.parse(result.stdout).data;
    expect(output).toMatchObject({ path, query: { limit: 3, cursor: 'next page' }, truncated: false, body: { name: 'Agent', apiKey: '[redacted]', nested: { access_token: '[redacted]', tokenCount: 42 } } });
    expect(JSON.parse(result.stderr)).toMatchObject({ url: `http://unused.invalid/api${path}?limit=3&cursor=next+page`, redirect: 'error' });
    expect(result.stdout).not.toContain('private');
  });

  it.each([
    ['query_platform', { path: '/agents' }],
    ['query_platform', { path: '/agents/owner/history/run' }],
    ['query_platform', { path: '/agent-actions/action' }],
    ['query_agents', { path: '/settings' }],
    ['query_agents', { path: '/agents-other' }],
    ['query_agents', { path: '/agents/owner', method: 'POST' }],
    ['query_agents', { path: '/agents/owner/executions/id/events' }],
    ['query_agents', { path: '/agents/owner/executions/execution' }],
    ['query_agents', { path: '/agents/owner/history' }],
    ['query_agents', { path: '/agents/owner/history/run' }],
    ['query_agents', { path: '/agents/owner/sub-agents/child/history' }],
    ['query_agents', { path: '/agents/owner/sub-agents/child/sub-agents/grandchild/executions/execution' }],
    ['query_agents', { path: '/agents/owner/%65xecutions/execution' }],
    ['query_platform', { path: '/gateway/request-logs' }],
    ['query_platform', { path: '/gateway/request-logs/log' }],
    ['query_platform', { path: '/gateway/stats' }],
    ['query_platform', { path: '/gateway/local-claude-proxy' }],
    ['query_platform', { path: '/chat/conversations/aex_chat/records/entries' }],
    ['query_platform', { path: '/chat/background-tasks/progress' }],
    ['query_platform', { path: '/audit-logs' }],
    ['query_platform', { path: '/api-request-logs' }],
    ['query_agents', { path: '/agents/%2e%2e/settings' }],
    ['query_agents', { path: '/agents/a%2fb' }],
    ['query_agents', { path: '//agents' }],
    ['query_agents', { path: '/agents?limit=1' }],
    ['query_agents', { path: '/agents', query: { nested: {} } }],
  ])('rejects %s %j before any API request', (name, input) => {
    const result = run(name as string, input);
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain('http://unused.invalid');
    expect(result.stderr).not.toMatch(/SyntaxError|ReferenceError/);
    expect(JSON.parse(result.stdout)).toMatchObject({ workliteFailure: { code: 'PLATFORM_SCRIPT_ERROR', requests: [] } });
  });

  it('returns a short update receipt and reads heavy fields only on demand', () => {
    const agent = { id: 'a', name: 'Coder', model: 'model', providerId: 'p', systemPrompt: 'full prompt', subAgents: [{ id: 'child' }] };
    const receipt = run('update_agent', { agentId: 'a', parentAgentId: 'owner', systemPrompt: 'updated' }, agent);
    expect(JSON.parse(receipt.stdout).data).toEqual({ agentId: 'a', saved: true, savedFields: ['systemPrompt'] });
    expect(JSON.parse(receipt.stderr)).toMatchObject({ method: 'PATCH', url: 'http://unused.invalid/api/agents/owner/sub-agents/a' });
    expect(JSON.parse(run('query_agents', { path: '/agents' }, [agent]).stdout).data.body).toEqual([{ id: 'a', name: 'Coder', model: 'model', providerId: 'p' }]);
    expect(JSON.parse(run('query_agents', { path: '/agents/owner/sub-agents/a', fields: ['systemPrompt'] }, agent).stdout).data.body).toEqual({ systemPrompt: 'full prompt' });
  });

  it.each([{ model: 'requested' }, { providerId: null }])('returns persisted model settings with the PATCH receipt', (patch) => {
    const agent = { id: 'a', model: 'saved-model', providerId: null, systemPrompt: 'private' };
    const receipt = run('update_agent', { agentId: 'a', ...patch }, agent);
    expect(receipt.status, receipt.stderr).toBe(0);
    expect(JSON.parse(receipt.stderr)).toMatchObject({ method: 'PATCH', url: 'http://unused.invalid/api/agents/a' });
    expect(JSON.parse(receipt.stdout).data).toEqual({ agentId: 'a', saved: true, savedFields: Object.keys(patch), model: 'saved-model', providerId: null });
  });

  it('resolves a public model to the exact pair accepted by the Agent update API', () => {
    const catalog = [{ id: 'p', name: 'pp-sub-cc', models: ['deepseek-v4.1-flash', 'vendor/model'], maskedApiKey: 'omit-me' }];
    for (const model of catalog[0]!.models) {
      const result = run('get_agent_model', { publicModel: 'pp-sub-cc/' + model }, catalog);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stderr).url).toBe('http://unused.invalid/api/gateway/providers');
      expect(JSON.parse(result.stdout).data).toEqual({ found: true, providerId: 'p', model });
    }
    for (const publicModel of ['missing/vendor/model', 'pp-sub-cc/missing']) {
      expect(JSON.parse(run('get_agent_model', { publicModel }, catalog).stdout).data).toEqual({ found: false, publicModel });
    }
  });

  it('retains other platform reads', () => {
    const result = run('query_platform', { path: '/artifacts', query: { limit: 2 } }, [{ id: 'artifact' }]);
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout).data.body).toEqual([{ id: 'artifact' }]);
  });

  it.each(['/gateway/providers', '/chat/conversations/aex_chat', '/platform/snapshot', '/skills', '/mcp-servers'])('keeps configuration read %s', (path) => {
    const result = run('query_platform', { path }, { id: 'value' });
    expect(result.status, result.stderr || result.stdout).toBe(0);
  });

  it('bounds large Agent responses with an explicit truncation marker', () => {
    const result = run('query_agents', { path: '/agents', fields: ['output'] }, { output: 'x'.repeat(60000) });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout.length).toBeLessThan(50000);
    expect(JSON.parse(result.stdout).data).toMatchObject({ truncated: true, bodyCharacters: 60013, maxCharacters: 50000 });
  });
});
