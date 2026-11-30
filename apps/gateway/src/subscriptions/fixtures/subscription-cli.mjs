#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';

const provider = basename(process.argv[1]);
const args = process.argv.slice(2);
const isolatedCodex = args.includes('cli_auth_credentials_store="file"');
const isolatedAgy = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === '1';
const deviceCodeDisabled = join(process.env.HOME, 'device-code-disabled');
const lines = createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const reply = (id, result = {}) => send({ id, result });
const notice = (method, params) => send({ method, params });
let dynamicTools = [];
let injectedOutput;
let mcpServer;
const pendingPermissions = new Map();

if (provider === 'agy' && args.includes('--version')) {
  console.log('1.5.18');
  process.exit(0);
}

if (provider === 'agy' && args.includes('--login')) {
  if (!isolatedAgy) process.exit(9);
  console.log('https://accounts.google.com/o/oauth2/auth?fixture=1');
  const [code] = await new Promise((resolve) => lines.once('line', (value) => resolve([value])));
  if (code !== 'terminal-fixture-code') process.exit(8);
  const profile = join(process.env.GEMINI_HOME, 'antigravity-acp');
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'agy@example.invalid', token: { issued: true } }));
  process.exit(0);
}

function codexFinish(text) {
  notice('item/agentMessage/delta', { threadId: 'thread', delta: text });
  notice('thread/tokenUsage/updated', { threadId: 'thread', tokenUsage: { last: { inputTokens: 4, outputTokens: 2, cachedInputTokens: 1 } } });
  notice('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } });
}

function agyPermission(id, sessionId, toolCall) {
  return new Promise((resolve) => {
    pendingPermissions.set(id, resolve);
    send({ id, method: 'session/request_permission', params: {
      sessionId,
      toolCall,
      options: [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'reject' }],
    } });
  });
}

lines.on('line', async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === 'caller-tool') {
    codexFinish(result.contentItems[0].text);
    return;
  }
  const resolvePermission = pendingPermissions.get(id);
  if (resolvePermission) {
    pendingPermissions.delete(id);
    resolvePermission(result?.outcome?.optionId);
    return;
  }
  if (id === undefined) return;

  switch (method) {
    case 'initialize': reply(id, { protocolVersion: 1 }); break;
    case 'account/login/start': {
      if (!isolatedCodex || params.type !== 'chatgptDeviceCode') process.exit(10);
      const error = 'Enable device code sign-in for Codex, Excel, PowerPoint, and Word in ChatGPT Security Settings, then run "codex login --device-auth" again.';
      const blocked = existsSync(deviceCodeDisabled) ? readFileSync(deviceCodeDisabled, 'utf8') : undefined;
      if (blocked === 'request') {
        send({ id, error: { code: -32000, message: error } });
        break;
      }
      const device = { type: 'chatgptDeviceCode', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'DEVICE-TEST' };
      if (blocked === 'notification') {
        reply(id, device);
        notice('account/login/completed', { success: false, error });
        break;
      }
      const auth = { email: 'codex@example.invalid', tokens: { account_id: 'mock-workspace' } };
      writeFileSync(join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify(auth));
      reply(id, device);
      notice('account/login/completed', { success: true });
      break;
    }
    case 'account/read': {
      const file = join(process.env.CODEX_HOME, 'auth.json');
      const auth = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
      reply(id, {
        account: auth?.email ? { type: 'chatgpt', email: auth.email } : null,
        workspaceRouting: auth?.tokens ? { chatgptAccountId: auth.tokens.account_id } : null,
      });
      break;
    }
    case 'config/read': reply(id, { config: { mcp_servers: { personal: { enabled: true } } } }); break;
    case 'account/rateLimits/read': reply(id, { rateLimits: { primary: { usedPercent: 14, windowDurationMins: 300 } } }); break;
    case 'model/list': reply(id, { data: [{ model: 'gpt-fixture', hidden: false }] }); break;
    case 'thread/start':
      if (!params.ephemeral || params.environments.length || params.approvalPolicy !== 'never' || !args.includes('shell_tool') ||
        params.dynamicTools.some(({ type }) => type !== 'function')) process.exit(7);
      if (!isolatedCodex && (params.config?.mcp_servers?.personal?.enabled !== false ||
        ['hooks', 'plugins', 'browser_use'].some((feature) => !args.includes(feature)))) process.exit(11);
      dynamicTools = params.dynamicTools;
      reply(id, { thread: { id: 'thread' } });
      break;
    case 'thread/inject_items':
      if (params.items.some(({ type, content }) => type === 'message' && !Array.isArray(content))) process.exit(4);
      injectedOutput = params.items.findLast(({ type }) => type === 'function_call_output')?.output;
      reply(id);
      break;
    case 'turn/start': {
      reply(id, { turn: { id: 'turn', status: 'inProgress' } });
      const auth = JSON.parse(readFileSync(join(process.env.CODEX_HOME, 'auth.json'), 'utf8'));
      if (auth.fixtureQuota) {
        notice('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'failed', error: { message: 'usage limit reached' } } });
      } else if (dynamicTools.length) {
        send({ id: 'caller-tool', method: 'item/tool/call', params: {
          threadId: 'thread', tool: dynamicTools[0].name, arguments: { value: injectedOutput ?? 'fixture' },
        } });
      } else {
        codexFinish('Codex response');
      }
      break;
    }
    case 'session/new': {
      if (!args.includes('--sandbox') || !args.includes('--include-default-customizations=false')) process.exit(6);
      const auth = isolatedAgy
        ? join(process.env.GEMINI_HOME, 'antigravity-acp', 'antigravity-oauth-token')
        : join(process.env.HOME, 'agy-keyring');
      if (!existsSync(auth)) {
        send({ id, error: { code: -32000, message: 'Authentication required' } });
        break;
      }
      mcpServer = params.mcpServers[0];
      reply(id, { sessionId: 'agy-session', configOptions: [{ id: 'model', currentValue: 'gemini-fixture', options: [{ value: 'gemini-fixture' }] }] });
      break;
    }
    case 'session/prompt': {
      let text = 'Antigravity response';
      if (mcpServer) {
        if (!args.includes('--process-per-session')) process.exit(5);
        const echo = { name: 'mcp_worklite_echo', kind: 'other', title: 'Run mcp_worklite_echo' };
        const [registered, unregistered, wrongSession, wrongKind] = await Promise.all([
          agyPermission('registered-tool', 'agy-session', echo),
          agyPermission('unregistered-tool', 'agy-session', { ...echo, name: 'mcp_worklite_unknown', title: 'worklite/echo' }),
          agyPermission('different-session', 'different-session', echo),
          agyPermission('unexpected-kind', 'agy-session', { ...echo, kind: 'execute' }),
        ]);
        if (registered !== 'allow' || unregistered !== 'reject' || wrongSession !== 'reject' || wrongKind !== 'reject') process.exit(12);
        const fetchResult = await fetch(mcpServer.url, { method: 'POST', headers: {
          accept: 'application/json, text/event-stream', 'content-type': 'application/json',
          ...Object.fromEntries(mcpServer.headers.map(({ name, value }) => [name, value])),
        }, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'echo', arguments: { value: 'fixture' } } }) });
        const resultBody = await fetchResult.json();
        text = resultBody.result?.content?.[0]?.text ?? 'MCP fixture failed';
      }
      notice('session/update', { sessionId: 'agy-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
      reply(id, { stopReason: 'end_turn' });
      break;
    }
    default: reply(id);
  }
});
