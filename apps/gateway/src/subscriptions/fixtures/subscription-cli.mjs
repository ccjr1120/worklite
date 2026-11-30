#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';

const provider = basename(process.argv[1]);
const args = process.argv.slice(2);
const lines = createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const reply = (id, result = {}) => send({ id, result });
const notice = (method, params) => send({ method, params });
let dynamicTools = [];
let injectedOutput;
let mcpServer;

if (provider === 'agy' && args.includes('--version')) {
  console.log('1.5.18');
  process.exit(0);
}

if (provider === 'agy' && process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== '1') process.exit(9);
if (provider === 'agy' && args.includes('--login')) {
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

lines.on('line', async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === 'caller-tool') {
    codexFinish(result.contentItems[0].text);
    return;
  }
  if (id === undefined) return;

  switch (method) {
    case 'initialize': reply(id, { protocolVersion: 1 }); break;
    case 'account/login/start': {
      const auth = { tokens: { account_id: 'mock-workspace' } };
      writeFileSync(join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify(auth));
      reply(id, { type: 'chatgptDeviceCode', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'DEVICE-TEST' });
      notice('account/login/completed', { success: true });
      break;
    }
    case 'account/read': reply(id, { account: { type: 'chatgpt', email: 'codex@example.invalid' } }); break;
    case 'account/rateLimits/read': reply(id, { rateLimits: { primary: { usedPercent: 14, windowDurationMins: 300 } } }); break;
    case 'model/list': reply(id, { data: [{ model: 'gpt-fixture', hidden: false }] }); break;
    case 'thread/start':
      if (!params.ephemeral || params.environments.length || params.approvalPolicy !== 'never' || !args.includes('shell_tool') ||
        params.dynamicTools.some(({ type }) => type !== 'function')) process.exit(7);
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
    case 'session/new':
      if (!args.includes('--sandbox')) process.exit(6);
      mcpServer = params.mcpServers[0];
      reply(id, { sessionId: 'agy-session', configOptions: [{ id: 'model', currentValue: 'gemini-fixture', options: [{ value: 'gemini-fixture' }] }] });
      break;
    case 'session/prompt': {
      let text = 'Antigravity response';
      if (mcpServer) {
        if (!args.includes('--process-per-session')) process.exit(5);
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
