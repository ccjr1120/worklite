import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiClient, SessionStore, apiBaseUrl, deploymentPath, executionEvents, sseFrames } from './client.mjs';
import { Conversation, Transcript, isBusy } from './conversation.mjs';
import { parseArgs } from './options.mjs';
import { ChatTerminal, terminalText } from './terminal.mjs';
import { readPrompt, run } from '../worklite-chat.mjs';
import { RELOAD_EXIT_CODE } from './launch.mjs';

const entry = resolve(import.meta.dirname, '../worklite.mjs');
const message = (id, content, role = 'assistant') => ({ id, content, role, createdAt: '2026-01-01T00:00:00Z' });
const view = (status = 'running', messages = [], extra = {}) => ({ id: 'chat-1', status, messages, pendingQuestion: null, toolCalls: [], ...extra });
const event = (sequence, data) => ({ sequence, executionId: 'chat-1', createdAt: '2026-01-01T00:00:00Z', data });
const frame = (event) => `id: ${event.sequence}\r\ndata:${JSON.stringify(event)}\r\n\r\n`;
const json = (response, body, status = 200) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)); };

async function fixture(t, { events, final, initial = view(), dispatchError, disconnect = false, getError, dispatchDelay = 0, cancelExecution, queueMessage, removeQueuedMessage, agent, providers = [], updateAgent, coders = [], transferCoder, answerQuestion, coderDetail, attachmentError, sessionPage } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'worklite-cli-'));
  const calls = [], eventRequests = [], eventStreams = new Set(), replayedEvents = [];
  let dispatched = false, streamed = false;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks), body = bytes.toString('utf8');
    const image = request.headers['content-type']?.startsWith('image/');
    calls.push({ path: request.url, method: request.method, channel: request.headers['x-chat-channel'], contentType: request.headers['content-type'], body: image ? bytes : body ? JSON.parse(body) : null });
    if (request.url.startsWith('/api/chat/attachments?')) return attachmentError
      ? json(response, { message: attachmentError }, 413)
      : json(response, { id: 'att_clipboard', markdown: '![clipboard.png](/api/chat/attachments/att_clipboard)' });
    if (request.url === '/api/chat/coders') return json(response, { items: coders });
    if (request.url.endsWith('/answers') && answerQuestion) return answerQuestion(JSON.parse(body), response);
    if (coderDetail && (request.url.includes('/history/'))) return json(response, coderDetail(request.url));
    if (request.url.match(/^\/api\/chat\/coders\/[^/]+\/transfer$/) && transferCoder) return json(response, transferCoder(JSON.parse(body)));
    if (request.url === '/api/health') return json(response, { status: 'ok' });
    if (request.url === '/api/gateway/providers') return json(response, providers);
    if (request.url === '/api/agents/agt_system_helper_chat' && request.method === 'PATCH' && updateAgent) return updateAgent(JSON.parse(body), response);
    if (request.url === '/api/agents/agt_system_helper_chat' && agent) return json(response, agent);
    if (request.url === '/api/chat/conversations' && request.method === 'POST') return json(response, { id: 'chat-1' });
    if (request.url.startsWith('/api/chat/conversations?') || request.url === '/api/chat/conversations') return json(response, sessionPage ?? { items: [{ id: 'chat-1', executionId: 'chat-1', title: '你好' }], nextCursor: null });
    if (request.url === '/api/chat/dispatch') {
      if (dispatchError) return json(response, { message: dispatchError }, 409);
      dispatched = true;
      if (dispatchDelay) await delay(dispatchDelay);
      return json(response, { reference: { kind: 'conversation', executionId: 'chat-1', afterSequence: 10 } });
    }
    if (request.url === '/api/chat/conversations/chat-1') {
      if (getError) return json(response, { message: 'missing' }, getError);
      return json(response, { conversation: { state: 'active' }, execution: (streamed && final || !dispatched && final?.beforeSend) ? final : initial });
    }
    if (request.method === 'DELETE' && request.url.includes('/queued-messages/')) {
      const id = decodeURIComponent(request.url.split('/').at(-1));
      if (removeQueuedMessage) return removeQueuedMessage(id, response);
      const index = initial.queuedMessages?.findIndex((entry) => entry.id === id) ?? -1;
      if (index === -1) return json(response, { message: 'Already started or removed.' }, 409);
      initial.queuedMessages.splice(index, 1);
      return json(response, initial);
    }
    if (request.url.endsWith('/messages') && queueMessage) return queueMessage(JSON.parse(body), response);
    if (request.url.includes('/events?')) {
      eventRequests.push(request.url);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (disconnect) {
        eventStreams.add(response); response.on('close', () => eventStreams.delete(response)); response.flushHeaders();
        const afterSequence = Number(new URL(request.url, 'http://localhost').searchParams.get('afterSequence'));
        for (const { sequence, data } of replayedEvents) if (sequence > afterSequence) response.write(data);
        return;
      }
      streamed = true;
      for (const value of events || []) response.write(frame(value));
      if (request.url.includes('follow=1') && final && !events?.length) response.write(frame(event(11, { kind: 'snapshot', execution: final })));
      if (request.url.includes('follow=1')) { eventStreams.add(response); response.on('close', () => eventStreams.delete(response)); return; }
      response.end(); return;
    }
    if (request.url.endsWith('/cancel')) { streamed = true; return cancelExecution ? cancelExecution(response) : json(response, view('cancelled')); }
    json(response, { message: 'unexpected route' }, 404);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(directory, { recursive: true, force: true }); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  const execute = (args, { stdin = '', signalAfter, keepInput = false } = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { env: { ...process.env, WORKLITE_API_URL: baseUrl, WORKLITE_CLI_HOME: directory }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; }); child.on('error', reject);
    if (!keepInput) child.stdin.end(stdin);
    const timer = signalAfter && setTimeout(() => child.kill('SIGINT'), signalAfter);
    const watchdog = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI hung: ${stderr}`)); }, 7000);
    child.on('close', (code, signal) => { clearTimeout(timer); clearTimeout(watchdog); resolve({ code, signal, stdout, stderr }); });
  });
  const emit = (value, { replay = false } = {}) => {
    const data = frame(value);
    if (replay) replayedEvents.push({ sequence: value.sequence, data });
    for (const stream of eventStreams) stream.write(data);
  };
  return { baseUrl, directory, execute, calls, eventRequests, emit };
}

test('strict arguments, command-specific help, and mutually exclusive resume modes', () => {
  assert.deepEqual(parseArgs(['chat', '--resume=id', '-p', '--', '-question']).prompt, '-question');
  for (const args of [['chat', '--wat'], ['chat', '--new', '--continue'], ['chat', '--timeout', '-1'], ['chat', '--timeout=0'], ['chat', '--timeout=Infinity'], ['sessions', '--resume=x'], ['start', '--json'], ['start', 'x'], ['chatt']]) assert.throws(() => parseArgs(args));
  assert.equal(parseArgs(['start', '--help']).help, true);
  assert.equal(parseArgs(['-p', 'hello']).prompt, 'hello');
});

test('API config validates protocols, ports, and credentials', () => {
  assert.equal(apiBaseUrl('http://localhost:1234/', {}), 'http://localhost:1234/api');
  assert.equal(apiBaseUrl(undefined, { WORKLITE_API_URL: 'https://example.org/custom/api/' }), 'https://example.org/custom/api');
  for (const url of ['file:///tmp/test', 'http://user:pass@localhost', 'http://localhost/api?secret=x', 'invalid']) assert.throws(() => apiBaseUrl(url, {}));
  assert.throws(() => apiBaseUrl(undefined, {}, '/nonexistent/current.json'), /worklite start/);
  assert.equal(deploymentPath().endsWith('/work-lite/.data/deployment/runtime/current.json'), true);
});

test('session state is isolated by endpoint, atomic and private', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cli-state-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const a = new SessionStore('http://a/api', directory), b = new SessionStore('http://b/api', directory);
  writeFileSync(a.path, '{broken'); assert.equal(a.load(), null);
  a.save('one'); b.save('two'); assert.equal(a.load(), 'one'); assert.equal(b.load(), 'two');
  assert.equal(statSync(a.path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(a.path)).servers, { 'http://a/api': 'one', 'http://b/api': 'two' });
  a.save(null); assert.equal(a.load(), null); assert.equal(b.load(), 'two');
});

test('SSE decodes split UTF-8, CRLF, comments, and multiline data', async () => {
  const bytes = Buffer.from(':heartbeat\r\nevent: ping\r\ndata:{}\r\n\r\ndata: {"text":\r\ndata: "你好"}\r\n\r\n');
  const body = new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); } });
  const frames = []; for await (const item of sseFrames(body)) frames.push(item);
  assert.deepEqual(frames, [{ event: 'ping', data: '{}' }, { event: '', data: '{"text":\n"你好"}' }]);
});

test('stream reconnect advances cursor and ignores duplicated sequences', async () => {
  const cursors = [], got = [];
  let count = 0;
  const client = { async response(path) {
    cursors.push(path);
    if (!count++) return new Response(new ReadableStream({ pull(controller) {
      if (!this.sent) { this.sent = true; controller.enqueue(new TextEncoder().encode(frame(event(11, { kind: 'message_delta', messageId: 'm', delta: 'A' })))); }
      else controller.error(new TypeError('network lost'));
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
    return new Response(frame(event(11, { kind: 'message_delta' })) + frame(event(12, { kind: 'message_delta', messageId: 'm', delta: 'B' })), { headers: { 'Content-Type': 'text/event-stream' } });
  } };
  for await (const item of executionEvents(client, 'chat-1', { afterSequence: 10, retryDelays: [1] })) got.push(item.sequence);
  assert.deepEqual(got, [11, 12]); assert.match(cursors[1], /afterSequence=11$/);
});

test('a stalled stream is aborted and retries are bounded', async () => {
  let attempts = 0;
  const client = { async response(_path, { signal }) {
    attempts++;
    return new Response(new ReadableStream({ start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason)); } }), { headers: { 'Content-Type': 'text/event-stream' } });
  } };
  await assert.rejects(async () => { for await (const item of executionEvents(client, 'chat-1', { idleTimeout: 10, retryDelays: [1] })) { assert.fail(`Unexpected frame: ${item.sequence}`); } }, /connection lost/i);
  assert.equal(attempts, 2);
});

test('an exhausted stream backfills dispatches, questions and attachments until SSE reconnects', async () => {
  const note = { kind: 'agent_message', messageId: 'note', content: 'Started', executionId: 'worker', format: 'note', seq: 1 };
  const result = { ...note, messageId: 'result', content: 'Done [report.md](/api/artifacts/report/content)', format: 'result', seq: 2 };
  const delivered = (data) => ({ ...message(data.messageId, data.content), agentMessage: data });
  const pendingQuestion = { id: 'q', question: 'Continue?', options: ['Yes', 'No'] };
  const call = (status) => ({ id: 'call', status: 'completed', agentInvocation: { agentName: 'Worker', runId: 'run', status } });
  const waiting = view('waiting_for_input', [delivered(note), message('q', pendingQuestion.question)], { pendingQuestion, toolCalls: [call('waiting_for_input')] });
  const completed = view('completed', [...waiting.messages, delivered(result)], { toolCalls: [call('completed')] });
  const states = [], shown = [], cursors = [];
  const response = (body) => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  const unavailable = () => new Response('{}', { status: 503 });
  let requests = 0;
  const client = new ApiClient('http://localhost/api', { fetchImpl: async (url) => {
    if (url.endsWith('/chat/conversations/chat-1')) {
      requests++;
      if (requests === 2) return unavailable();
      return Response.json({ execution: requests === 1 ? view() : requests === 3 ? waiting : completed });
    }
    cursors.push(new URL(url).searchParams.get('afterSequence'));
    if (cursors.length === 1) return response(frame(event(11, note)) + 'data: invalid\n\n');
    if (cursors.length < 4) return unavailable();
    return response(frame(event(14, { kind: 'snapshot', execution: completed }))
      + frame(event(15, result)) + frame(event(16, { ...note, messageId: 'late', content: 'SSE is back', seq: 3 })));
  } });
  const conversation = new Conversation(client, { save() {} });
  conversation.id = 'chat-1';
  const controller = new AbortController();
  const transcript = new Transcript({ onText: (_text, entry) => shown.push(entry) });
  await assert.rejects(conversation.observe(transcript, {
    afterSequence: 10, signal: controller.signal, observeWhileWaiting: true, retryDelays: [1], recoveryDelay: 1,
    onState(state) {
      states.push(state);
      if (state.messages.some((entry) => entry.id === 'late')) controller.abort();
    },
  }), { name: 'AbortError' });
  assert.equal(requests, 4);
  assert.deepEqual(cursors, ['10', '11', '0', '0']);
  assert.ok(states.some((state) => state.pendingQuestion?.id === 'q'));
  assert.ok(states.some((state) => state.toolCalls[0]?.agentInvocation.status === 'waiting_for_input'));
  assert.equal(states.at(-1).toolCalls[0].agentInvocation.status, 'completed');
  assert.deepEqual(shown.map((entry) => entry.id), ['note', 'q', 'result', 'late']);
  assert.equal(shown[2].content, result.content);
  assert.equal(conversation.sequence, 16);
});

test('snapshots, deltas and canonical updates reconcile without duplicate output', () => {
  let output = '';
  const transcript = new Transcript({ onText: (text) => { output += text; } });
  transcript.snapshot(view('running', [message('old', '已有回复')]));
  transcript.apply(event(1, { kind: 'message_delta', messageId: 'old', delta: '已有回复' }));
  transcript.apply(event(2, { kind: 'message_delta', messageId: 'new', delta: '你' }));
  transcript.snapshot(view('running', [message('old', '已有回复'), message('new', '你好')]));
  transcript.apply(event(3, { kind: 'agent_message', messageId: 'new', content: '你好', seq: 1 }));
  transcript.apply(event(4, { kind: 'agent_message', messageId: 'new', content: '你好！', seq: 2 }));
  transcript.apply(event(5, { kind: 'agent_message', messageId: 'new', content: '你好', seq: 1 }));
  assert.equal(output, '已有回复你好！');
});

test('batch mode streams delta-only replies and uses CLI channel and dispatch boundary', async (t) => {
  const f = await fixture(t, { events: [event(11, { kind: 'message_delta', messageId: 'm', delta: '你' }), event(12, { kind: 'message_delta', messageId: 'm', delta: '好' }), event(13, { kind: 'status', status: 'completed' })], final: view('completed', [message('m', '你好')]) });
  const result = await f.execute(['chat', '-p', 'hello']);
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stdout, '你好\n'); assert.equal(result.stderr, '');
  assert.equal(f.calls.every((call) => call.channel === 'cli'), true);
  assert.match(f.eventRequests[0], /afterSequence=10$/);
  assert.equal(f.calls.find((call) => call.path.endsWith('/dispatch')).body.executionId, null);
});

test('snapshot-only responses are visible, and JSON is a single parseable result', async (t) => {
  const f = await fixture(t, { events: [event(11, { kind: 'snapshot', execution: view('completed', [message('m', '完整回复')]) })], final: view('completed', [message('m', '完整回复')]) });
  const result = await f.execute(['chat', '--json', 'hello']);
  assert.equal(result.code, 0, result.stderr);
  const data = JSON.parse(result.stdout); assert.equal(data.text, '完整回复'); assert.equal(data.status, 'completed'); assert.equal(data.conversationId, 'chat-1');
  assert.equal(result.stdout.includes('\x1b'), false);
});

test('piped input and argument prompt are a single submission', async (t) => {
  const f = await fixture(t, { initial: view('completed', [message('m', 'OK')]) });
  const result = await f.execute(['chat', '-p', '提取待办'], { stdin: '第一行\n第二行\n' });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.calls.find((call) => call.body?.message).body.message, '提取待办\n\n第一行\n第二行\n');
});

test('waiting questions return exit 3 and a resumable structured question', async (t) => {
  const q = { id: 'q1', question: '选哪个？', options: ['A', 'B'] };
  const current = view('waiting_for_input', [message('q1', '选哪个？')], { pendingQuestion: q, conversationStatus: 'running' });
  assert.equal(isBusy(current), false);
  const f = await fixture(t, { initial: current });
  const result = await f.execute(['chat', '--json', 'hello']);
  assert.equal(result.code, 3, result.stderr); assert.deepEqual(JSON.parse(result.stdout).pendingQuestion, q); assert.match(result.stderr, /--resume chat-1/);
});

test('answering a resumed question binds its id and maps numbered choices', async (t) => {
  const q = { id: 'q1', question: '选哪个？', options: ['A', 'B'] };
  const f = await fixture(t, { initial: view('waiting_for_input', [message('q1', '选哪个？')], { pendingQuestion: q }) });
  const result = await f.execute(['chat', '--resume', 'chat-1', '--json', '2']);
  assert.equal(result.code, 3, result.stderr);
  const body = f.calls.find((call) => call.path.endsWith('/dispatch')).body;
  assert.equal(body.questionId, 'q1'); assert.equal(body.message, 'B'); assert.equal(body.executionId, 'chat-1');
  assert.equal(JSON.parse(result.stdout).text, ''); // Earlier history is not a new response.
});

test('settlement reconciles REST even with stale running background tool state', async (t) => {
  const f = await fixture(t, { initial: view('running', [], { conversationStatus: 'running', toolCalls: [{ id: 'bg', status: 'running', agentInvocation: { agentId: 'a', agentName: 'A', runId: 'r', task: 't', status: 'running' } }] }),
    events: [event(11, { kind: 'status', status: 'completed' })], final: view('completed', [message('m', 'done')]) });
  const result = await f.execute(['chat', '-p', 'hello']); assert.equal(result.code, 0, result.stderr); assert.equal(result.stdout, 'done\n');
});

test('EOF reconciles final messages instead of reconnecting completed work', async (t) => {
  const f = await fixture(t, { events: [], final: view('completed', [message('m', 'from REST')]) });
  const result = await f.execute(['chat', '-p', 'hello']); assert.equal(result.code, 0, result.stderr); assert.equal(result.stdout, 'from REST\n'); assert.equal(f.eventRequests.length, 1);
});

test('HTTP conflicts are actionable failures and never silently start a different conversation', async (t) => {
  const f = await fixture(t, { dispatchError: 'This conversation belongs to another Chat instance.' });
  const result = await f.execute(['chat', '--resume', 'chat-1', '-p', 'hello']);
  assert.equal(result.code, 1); assert.match(result.stderr, /another channel/); assert.equal(f.calls.filter((call) => call.path.endsWith('/dispatch')).length, 1);
});

test('explicit missing session fails without dispatching', async (t) => {
  const f = await fixture(t, { getError: 404 }); const result = await f.execute(['chat', '--resume', 'chat-1', '-p', 'hello']);
  assert.equal(result.code, 1); assert.equal(f.calls.some((call) => call.path.endsWith('/dispatch')), false);
});

test('batch defaults to fresh conversations; --continue restores only the same endpoint', async (t) => {
  const f = await fixture(t, { initial: view('completed', [message('m', 'OK')]) });
  new SessionStore(f.baseUrl, f.directory).save('chat-1');
  await f.execute(['chat', '-p', 'fresh']); await f.execute(['chat', '--continue', '-p', 'continue']);
  const dispatches = f.calls.filter((call) => call.path.endsWith('/dispatch'));
  assert.equal(dispatches[0].body.executionId, null); assert.equal(dispatches[1].body.executionId, 'chat-1');
});

test('ambiguous dispatch failures retry with the identical submission id', async () => {
  const bodies = []; const client = new ApiClient('http://localhost/api', { fetchImpl: async (_url, init) => {
    bodies.push(init.body); if (bodies.length === 1) throw new TypeError('fetch failed'); return new Response(JSON.stringify({ reference: { kind: 'conversation', executionId: 'chat-1' } }));
  } });
  const conversation = new Conversation(client, { save() {} }); await conversation.send('hello');
  assert.equal(bodies.length, 2); assert.equal(bodies[0], bodies[1]);
});

test('timeouts detach from work, return 124 and emit exactly one JSON error', async (t) => {
  const f = await fixture(t, { disconnect: true }); const result = await f.execute(['chat', '--json', '--timeout=.2', 'hello']);
  assert.equal(result.code, 124, result.stderr); assert.equal(JSON.parse(result.stdout).status, 'error'); assert.match(result.stderr, /chat-1/);
  assert.equal(f.calls.some((call) => call.path.endsWith('/cancel')), false);
});

test('SIGINT cancels server execution, cleans up the stream and returns 130', async (t) => {
  const f = await fixture(t, { disconnect: true }); const result = await f.execute(['chat', '-p', 'hello'], { signalAfter: 300 });
  assert.equal(result.code, 130, result.stderr); assert.equal(f.calls.some((call) => call.path.endsWith('/cancel')), true);
});

test('stdin waits are abortable and oversized input is rejected', async (t) => {
  const f = await fixture(t); const result = await f.execute(['chat', '-p'], { signalAfter: 200, keepInput: true }); assert.equal(result.code, 130, result.stderr);
  await assert.rejects(() => readPrompt({ prompt: '' }, Readable.from(['x'.repeat(1024 * 1024 + 1)])), /1 MiB/);
});

test('empty batch input fails quickly with usage guidance', async (t) => {
  const f = await fixture(t); const result = await f.execute(['chat', '-p']); assert.equal(result.code, 2); assert.match(result.stderr, /Provide a prompt/); assert.equal(f.calls.length, 0);
});

test('help, status and sessions are usable without entering chat', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.execute(['chat', '--help'])).code, 0);
  const status = await f.execute(['status', '--json']);
  assert.deepEqual(JSON.parse(status.stdout), { status: 'ok', apiUrl: f.baseUrl });
  const plainStatus = await f.execute(['status']);
  assert.equal(plainStatus.stdout, `WorkLite available\n${f.baseUrl}\n`);
  const sessions = await f.execute(['sessions', '--json', '--search', '你好']); assert.equal(JSON.parse(sessions.stdout).items[0].id, 'chat-1');
  assert.equal(f.calls.some((call) => call.path.includes('search=%E4%BD%A0%E5%A5%BD')), true);
});

test('terminal output strips escape injection while preserving Unicode and newlines', () => {
  assert.equal(terminalText('\x1b[2J你好\r\n👋\x07'), '你好\n👋');
});

test('piped UTF-8 remains intact across byte boundaries', async () => {
  const bytes = Buffer.from('你好👋');
  assert.equal(await readPrompt({ prompt: '' }, Readable.from([...bytes].map((byte) => Buffer.from([byte])))), '你好👋');
});

async function waitFor(predicate) {
  const until = Date.now() + 2500;
  while (!predicate()) { if (Date.now() > until) throw new Error('Timed out waiting for interactive state'); await delay(5); }
}

async function interactiveFixture(t, f, args = [], setupTerminal = () => {}) {
  const previousTerm = process.env.TERM; process.env.TERM = 'xterm';
  t.after(() => { if (previousTerm === undefined) delete process.env.TERM; else process.env.TERM = previousTerm; });
  const input = new PassThrough(), output = new PassThrough(), errorOutput = new PassThrough();
  input.isTTY = output.isTTY = true; output.columns = 60; input.setRawMode = (value) => { input.isRaw = value; };
  let text = ''; output.on('data', (chunk) => { text += chunk; });
  const key = (text, name = '', extra = {}) => input.emit('keypress', text, { name, sequence: text, ...extra });
  const line = args.includes('--plain') ? (text) => input.write(`${text}\n`) : (text) => { key(text); key('\r', 'return'); };
  let terminal;
  const result = run(parseArgs(args), { input, output, errorOutput, terminalFactory: (settings) => { terminal = new ChatTerminal(settings); setupTerminal(terminal); return terminal; }, env: { TERM: 'xterm', NO_COLOR: '1', WORKLITE_API_URL: f.baseUrl, WORKLITE_CLI_HOME: f.directory } });
  t.after(() => line('/exit'));
  await waitFor(() => input.listenerCount(args.includes('--plain') ? 'data' : 'keypress') > 0);
  return { input, key, line, result, get terminal() { return terminal; }, text: () => text };
}

test('/reload closes the terminal and observer without cancelling the server task', async (t) => {
  for (const args of [['--resume', 'chat-1'], ['--plain', '--resume', 'chat-1']]) {
    const f = await fixture(t, { initial: view('running'), disconnect: true });
    let closed = false;
    const ui = await interactiveFixture(t, f, args, (terminal) => {
      const close = terminal.close.bind(terminal);
      terminal.whenClosed = new Promise((resolve) => {
        terminal.close = () => { close(); setTimeout(() => { closed = true; resolve(); }, 20); };
      });
    });
    await waitFor(() => f.eventRequests.length > 0);
    ui.line('/reload');
    assert.equal(await ui.result, RELOAD_EXIT_CODE); assert.equal(closed, true);
    assert.equal(ui.input.isRaw, args.includes('--plain') ? undefined : false);
    assert.equal(f.calls.some((call) => call.path.endsWith('/cancel')), false);
    assert.equal(new SessionStore(f.baseUrl, f.directory).load(), 'chat-1');
    assert.equal(ui.input.listenerCount('keypress'), 0);
  }
});

test('interactive model information comes from the Chat Agent API without blocking startup', async (t) => {
  const agent = { model: 'configured-model', providerName: 'configured-provider', runtime: { kind: 'native' } };
  const f = await fixture(t, { agent }); let received;
  const ui = await interactiveFixture(t, f, [], (terminal) => { terminal.setModelInfo = (value) => { received = value; }; });
  await waitFor(() => received); assert.deepEqual(received, agent);
  assert.ok(f.calls.some((call) => call.path === '/api/agents/agt_system_helper_chat'));
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('/model lists the current choice and changes the shared Chat configuration without dispatching', async (t) => {
  const agent = { providerId: 'p_old', providerName: 'old', model: 'current', chatConfiguration: { revision: 7 } };
  const providers = [
    { id: 'p_old', name: 'old', status: 'connected', models: ['current'] },
    { id: 'p_new', name: 'new', status: 'connected', models: ['org/next'] },
    { id: 'p_off', name: 'offline', status: 'unconfigured', models: ['hidden'] },
  ];
  const f = await fixture(t, { agent, providers, updateAgent(body, response) {
    Object.assign(agent, { providerId: body.providerId, providerName: 'new', model: body.model, chatConfiguration: { revision: 8 } });
    return json(response, agent);
  } });
  const ui = await interactiveFixture(t, f, ['--plain']);
  await ui.terminal.onLine('/model');
  assert.match(ui.text(), /1\. old\/current \(current\)/);
  assert.match(ui.text(), /2\. new\/org\/next/);
  assert.doesNotMatch(ui.text(), /offline\/hidden/);
  await ui.terminal.onLine('/model offline/hidden');
  assert.match(ui.text(), /Model not found/);
  assert.equal(f.calls.some((call) => call.method === 'PATCH'), false);
  // A refreshed catalog can reorder providers while the numbered list is open.
  providers.reverse();
  await ui.terminal.onLine('/model 2');
  assert.match(ui.text(), /Chat model switched to new\/org\/next/);
  assert.deepEqual(f.calls.filter((call) => call.method === 'PATCH').map((call) => call.body), [
    { providerId: 'p_new', model: 'org/next', modelParameters: {}, expectedConfigurationRevision: 7 },
  ]);
  await ui.terminal.onLine('/model new/org/next');
  assert.match(ui.text(), /Current Chat model: new\/org\/next/);
  assert.equal(f.calls.filter((call) => call.method === 'PATCH').length, 1);
  assert.equal(f.calls.some((call) => call.path.endsWith('/dispatch')), false);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('background task status changes reach the terminal as cards without any new Agent request', async (t) => {
  const current = view('running', [], { phase: 'model', conversationStatus: 'running' });
  const f = await fixture(t, { initial: current, disconnect: true });
  const cards = [];
  const ui = await interactiveFixture(t, f, [], (instance) => {
    instance.setCoders = () => {};
    instance.showBackgroundTask = (task) => cards.push(`${task.name}:${task.status}`);
  });
  ui.line('做任务'); await waitFor(() => f.eventRequests.length > 0);
  const call = (status) => ({ id: 'call', status: 'completed', agentInvocation: { runId: 'run', executionId: 'task-1', agentName: 'Coder A', status, task: '修复输入' } });
  Object.assign(current, { status: 'completed', toolCalls: [call('running')] });
  f.emit(event(12, { kind: 'snapshot', execution: current }));
  await waitFor(() => cards.length === 1);
  f.emit(event(13, { kind: 'snapshot', execution: current }));
  Object.assign(current, { toolCalls: [call('completed')] });
  f.emit(event(14, { kind: 'snapshot', execution: current }));
  await waitFor(() => cards.length === 2);
  assert.deepEqual(cards, ['Coder A:running', 'Coder A:completed']);
  assert.equal(f.calls.filter((entry) => entry.path.endsWith('/dispatch')).length, 1); // Only the user's message.
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('a background question reaches the terminal as one card through the coder list, deduped, with no Agent request', async (t) => {
  const current = view('running', [], { phase: 'model', conversationStatus: 'running' });
  const coders = [{ id: 'task-1', kind: 'execution', name: 'Coder A', conversationId: 'chat-1', conversationTitle: 'T', status: 'running', updatedAt: '2026-11-17T00:00:00Z' }];
  const f = await fixture(t, { initial: current, disconnect: true, coders });
  const cards = [];
  const ui = await interactiveFixture(t, f, [], (instance) => {
    instance.setCoders = () => {};
    instance.showBackgroundTask = (task) => cards.push(`${task.status}:${task.question?.question ?? ''}`);
  });
  ui.line('做任务'); await waitFor(() => f.eventRequests.length > 0);
  const call = (status) => ({ id: 'call', status: 'completed', agentInvocation: { runId: 'run', executionId: 'task-1', agentName: 'Coder A', status, task: '修复输入' } });
  Object.assign(current, { status: 'completed', toolCalls: [call('running')] });
  f.emit(event(12, { kind: 'snapshot', execution: current }));
  await waitFor(() => cards.length === 1);
  Object.assign(coders[0], { status: 'waiting_for_input', pendingQuestion: { question: 'Which branch?', options: ['main'] } });
  Object.assign(current, { toolCalls: [call('waiting_for_input')] });
  f.emit(event(13, { kind: 'snapshot', execution: current }));
  await waitFor(() => cards.length === 2);
  f.emit(event(14, { kind: 'snapshot', execution: current }));
  await delay(2300); // Another coder-list poll sees the same question.
  assert.deepEqual(cards, ['running:', 'waiting_for_input:Which branch?']);
  Object.assign(coders[0], { status: 'running', pendingQuestion: undefined });
  Object.assign(current, { toolCalls: [call('running')] });
  f.emit(event(15, { kind: 'snapshot', execution: current }));
  await waitFor(() => cards.length === 3);
  assert.equal(cards[2], 'running:');
  assert.equal(f.calls.filter((entry) => entry.path.endsWith('/dispatch')).length, 1);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

async function questionFixture(t, questions, answerQuestion) {
  const current = view('running', [], { phase: 'model', conversationStatus: 'running' });
  const coders = questions.map((question, index) => ({ id: `task-${index + 1}`, kind: 'execution', name: `Coder ${index + 1}`, conversationId: 'chat-1', conversationTitle: 'T', status: 'running', updatedAt: '2026-11-17T00:00:00Z', question }));
  const f = await fixture(t, { initial: current, disconnect: true, coders, answerQuestion });
  const ui = await interactiveFixture(t, f, [], (instance) => { instance.setCoders = () => {}; });
  ui.line('做任务'); await waitFor(() => f.eventRequests.length > 0);
  const call = (index, status) => ({ id: `call-${index}`, status: 'completed', agentInvocation: { runId: `run-${index}`, executionId: `task-${index}`, agentName: `Coder ${index}`, status, task: `t${index}` } });
  let sequence = 100;
  const states = (...statuses) => {
    statuses.forEach((status, index) => {
      const coder = coders[index];
      if (status === 'waiting_for_input') Object.assign(coder, { status, pendingQuestion: coder.question }); else Object.assign(coder, { status, pendingQuestion: undefined });
    });
    Object.assign(current, { status: 'completed', toolCalls: statuses.map((status, index) => call(index + 1, status)) });
    f.emit(event(++sequence, { kind: 'snapshot', execution: current }));
  };
  const answers = () => f.calls.filter((entry) => entry.path.endsWith('/answers')).map((entry) => entry.body);
  const dispatches = () => f.calls.filter((entry) => entry.path.endsWith('/dispatch'));
  return { f, ui, states, answers, dispatches, current };
}
const question = (id, text = 'Which branch?', options = ['main', 'dev']) => ({ id, question: text, options });
const accepted = (body, response) => json(response, { id: 'chat-1', status: 'completed', messages: [] });

test('/reply answers the only pending question by option number, then by free text, without touching Chat', async (t) => {
  const q = question('q1');
  const x = await questionFixture(t, [q], accepted);
  x.states('running'); x.states('waiting_for_input');
  await waitFor(() => x.ui.text().includes('/reply #1 <1-2 | text>'));
  x.ui.line('/reply 2');
  await waitFor(() => x.ui.text().includes('Answer submitted to #1 Coder 1.'));
  assert.deepEqual(x.answers(), [{ questionId: 'q1', answer: 'dev' }]);
  assert.ok(x.f.calls.find((entry) => entry.path.endsWith('/answers')).path.startsWith('/api/agents/agt_system_helper_chat/executions/chat-1/'));
  x.ui.line('/reply 1'); await waitFor(() => x.ui.text().includes('No background question is waiting'));
  // A new question with free text and no options.
  x.states('running');
  Object.assign(q, { id: 'q2', question: 'Why?', options: [] }); x.states('waiting_for_input');
  await waitFor(() => x.ui.text().includes('/reply #2 <text>'));
  x.ui.line('/reply because it is safe'); await waitFor(() => x.answers().length === 2);
  assert.deepEqual(x.answers()[1], { questionId: 'q2', answer: 'because it is safe' });
  // Neither answer used the dispatch path, and a normal message afterwards is still an ordinary Chat turn.
  assert.equal(x.dispatches().length, 1);
  x.ui.line('hello'); await waitFor(() => x.dispatches().length === 2);
  assert.equal(x.dispatches()[1].body.questionId, undefined); assert.equal(x.dispatches()[1].body.message, 'hello');
});

test('/reply with several pending questions requires an explicit target', async (t) => {
  const x = await questionFixture(t, [question('qa', 'First?', ['yes', 'no']), question('qb', 'Second?', [])], accepted);
  x.states('running', 'running'); x.states('waiting_for_input', 'waiting_for_input');
  await waitFor(() => x.ui.text().includes('/reply #2 <text>'));
  x.ui.line('/reply yes'); await waitFor(() => x.ui.text().includes('Several background questions are waiting'));
  assert.match(x.ui.text(), /#1 Coder 1: First\?/); assert.match(x.ui.text(), /#2 Coder 2: Second\?/);
  assert.deepEqual(x.answers(), []);
  x.ui.line('/reply #3 yes'); await waitFor(() => x.ui.text().includes('Question #3 is not pending'));
  x.ui.line('/reply #1 7'); await waitFor(() => x.ui.text().includes('Option 7 does not exist'));
  x.ui.line('/reply #2 free answer'); await waitFor(() => x.answers().length === 1);
  assert.deepEqual(x.answers(), [{ questionId: 'qb', answer: 'free answer' }]);
  x.ui.line('/reply #2 again'); await waitFor(() => x.ui.text().includes('Question #2 is not pending'));
  x.ui.line('/reply #1 2'); await waitFor(() => x.answers().length === 2);
  assert.deepEqual(x.answers()[1], { questionId: 'qa', answer: 'no' });
});

test('/reply reports stale, in-flight and network failures and never double-submits', async (t) => {
  let mode = 'stale', release;
  const x = await questionFixture(t, [question('q1')], async (body, response) => {
    if (mode === 'stale') return json(response, { message: 'This question is no longer pending for this conversation.' }, 409);
    if (mode === 'network') return json(response, { message: 'boom' }, 500);
    await new Promise((resolve) => { release = resolve; });
    return json(response, { id: 'chat-1' });
  });
  x.states('running'); x.states('waiting_for_input');
  await waitFor(() => x.ui.text().includes('/reply #1'));
  x.ui.line('/reply 1'); await waitFor(() => x.ui.text().includes('Question #1 was not answered: This question is no longer pending'));
  mode = 'network'; x.ui.line('/reply 1');
  await waitFor(() => /Answer for #1 was not confirmed: boom/.test(x.ui.text()));
  // A failed attempt does not consume the question: it can be retried.
  mode = 'slow'; x.ui.line('/reply 1'); await waitFor(() => release);
  x.ui.line('/reply 2'); await waitFor(() => x.ui.text().includes('already being submitted'));
  assert.equal(x.answers().length, 3);
  release(); await waitFor(() => x.ui.text().includes('Answer submitted to #1'));
  assert.equal(x.answers().length, 3);
  assert.equal(x.dispatches().length, 1);
});

test('after an answer the task card follows the normal status rules', async (t) => {
  const x = await questionFixture(t, [question('q1')], accepted);
  x.states('running'); x.states('waiting_for_input');
  await waitFor(() => x.ui.text().includes('/reply #1'));
  x.ui.line('/reply 1'); await waitFor(() => x.ui.text().includes('Answer submitted'));
  x.states('running');
  await waitFor(() => /Background task · Coder 1\n│ Task {5}t1\n│ Status {3}Running/.test(x.ui.text().slice(x.ui.text().indexOf('Answer submitted'))));
});

test('background dispatch leaves the turn idle without body progress and delivers later SSE results', async (t) => {
  const current = view('running', [], { phase: 'model', conversationStatus: 'running' });
  const f = await fixture(t, { initial: current, disconnect: true });
  const busy = [], notices = [], replies = [], executions = []; let terminal;
  const ui = await interactiveFixture(t, f, [], (instance) => {
    terminal = instance; instance.setBusy = (value) => busy.push(value);
    instance.print = (text) => notices.push(text); instance.updateMessage = (message) => replies.push(message);
    instance.setCoders = () => {};
    instance.setExecution = (view) => executions.push(view);
  });
  ui.line('做任务'); await waitFor(() => f.eventRequests.length > 0);
  assert.match(f.eventRequests[0], /follow=1/);
  f.emit(event(11, { kind: 'native_activity', phase: 'model_end' }));
  await waitFor(() => busy.at(-1) === false);
  const call = { id: 'call', status: 'completed', agentInvocation: { runId: 'run', agentName: 'Coder A', status: 'running', task: '修复输入' } };
  Object.assign(current, { status: 'completed', phase: 'model', toolCalls: [call] });
  f.emit(event(12, { kind: 'snapshot', execution: current }));
  await waitFor(() => executions.some((view) => view?.toolCalls?.some((call) => call.agentInvocation?.agentName === 'Coder A')));
  assert.equal(busy.at(-1), false); assert.deepEqual(notices.filter((text) => text.includes('已经在执行')), []);
  f.emit(event(13, { kind: 'snapshot', execution: current }));
  current.conversationStatus = 'completed';
  f.emit(event(14, { kind: 'status', status: 'completed', phase: 'model', conversationStatus: 'completed' }));
  await delay(20); // The completion notification may arrive after aggregate state settles.
  f.emit(event(15, { kind: 'agent_message', messageId: 'result', content: '任务完成', format: 'result', seq: 1, executionId: 'background' }));
  await waitFor(() => replies.some((message) => message.content === '任务完成'));
  assert.equal(notices.filter((text) => text.includes('已经在执行')).length, 0);
  assert.equal(busy.at(-1), false);
  await terminal.onLine('继续'); await waitFor(() => f.calls.filter((call) => call.path.endsWith('/dispatch')).length === 2);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('interactive launches start empty each time despite a saved session', async (t) => {
  for (const args of [[], ['chat'], ['chat', '--plain'], ['chat', '--new']]) await t.test(args.join(' ') || 'worklite', async (t) => {
    const f = await fixture(t, { initial: view('completed', [message('old', 'previous conversation')]) });
    const store = new SessionStore(f.baseUrl, f.directory); store.save('chat-1');
    for (let launch = 0; launch < 2; launch++) {
      const callOffset = f.calls.length;
      const ui = await interactiveFixture(t, f, args);
      await waitFor(() => f.calls.slice(callOffset).some((call) => call.path === '/api/chat/coders'));
      assert.deepEqual(f.calls.slice(callOffset).map((call) => call.path), ['/api/health', '/api/chat/coders']);
      assert.doesNotMatch(ui.text(), /previous conversation|Resumed/);
      ui.line('/history'); await waitFor(() => ui.text().includes('Current session is new.'));
      ui.line('fresh message'); await waitFor(() => ui.text().includes('previous conversation'));
      assert.equal(f.calls.slice(callOffset).find((call) => call.path.endsWith('/dispatch')).body.executionId, null);
      assert.equal(store.load(), 'chat-1');
      ui.line('/exit'); assert.equal(await ui.result, 0);
    }
  });
});

test('interactive explicit continue and resume still restore history and send to the selected session', async (t) => {
  for (const args of [['--continue'], ['-c'], ['--resume', 'chat-1'], ['-r', 'chat-1']]) await t.test(args.join(' '), async (t) => {
    const f = await fixture(t, { initial: view('completed', [message('old', 'restored history')]) });
    new SessionStore(f.baseUrl, f.directory).save(args.includes('--continue') || args.includes('-c') ? 'chat-1' : 'another-session');
    const ui = await interactiveFixture(t, f, args);
    assert.match(ui.text(), /restored history/);
    await waitFor(() => ui.text().includes('restored history') && f.calls.filter((call) => call.path.endsWith('/chat-1')).length >= 2);
    ui.line('follow up'); await waitFor(() => f.calls.some((call) => call.path.endsWith('/dispatch')));
    assert.equal(f.calls.find((call) => call.path.endsWith('/dispatch')).body.executionId, 'chat-1');
    ui.line('/exit'); assert.equal(await ui.result, 0);
  });
});

test('opening and leaving a blank conversation preserves the explicit continue record even if it is stale', async (t) => {
  const f = await fixture(t, { getError: 404 });
  const store = new SessionStore(f.baseUrl, f.directory); store.save('chat-1');
  const ui = await interactiveFixture(t, f);
  ui.line('/history'); await waitFor(() => ui.text().includes('Current session is new.'));
  ui.line('/exit'); assert.equal(await ui.result, 0);
  assert.equal(store.load(), 'chat-1');
  const result = await f.execute(['chat', '--continue', '-p', 'continue']);
  assert.equal(result.code, 1); assert.equal(f.calls.some((call) => call.path.endsWith('/dispatch')), false);
});

test('plain exit and quit behave the same as their slash commands', async (t) => {
  for (const word of ['exit', 'quit']) await t.test(word, async (t) => {
    const f = await fixture(t);
    const ui = await interactiveFixture(t, f);
    ui.line(word); assert.equal(await ui.result, 0);
  });
});

test('an interactive startup prompt creates a fresh conversation instead of joining saved running work', async (t) => {
  const f = await fixture(t, { final: view('completed', [message('new', 'fresh reply')]) });
  new SessionStore(f.baseUrl, f.directory).save('chat-1');
  const ui = await interactiveFixture(t, f, ['chat', 'first prompt']);
  await waitFor(() => ui.text().includes('fresh reply'));
  assert.equal(f.calls.find((call) => call.path.endsWith('/dispatch')).body.executionId, null);
  assert.equal(f.calls.filter((call) => call.path !== '/api/chat/coders').findIndex((call) => call.path.endsWith('/dispatch')), 1);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('interactive Ctrl+C during dispatch stops the accepted execution after its id arrives', async (t) => {
  const f = await fixture(t, { dispatchDelay: 100, disconnect: true });
  const ui = await interactiveFixture(t, f); ui.line('hello');
  await waitFor(() => f.calls.some((call) => call.path.endsWith('/dispatch')));
  ui.key('\x03', 'c', { ctrl: true });
  await waitFor(() => f.calls.some((call) => call.path.endsWith('/cancel')));
  await waitFor(() => ui.text().includes('Stopped.'));
  ui.line('/exit'); assert.equal(await ui.result, 0); assert.equal(ui.input.isRaw, false);
});

test('interactive questions accept numbered choices; unknown commands never dispatch', async (t) => {
  const q = { id: 'q1', question: '选哪个？', options: ['A', 'B'] };
  const f = await fixture(t, { initial: view('waiting_for_input', [message('q1', '选哪个？')], { pendingQuestion: q }) });
  const ui = await interactiveFixture(t, f);
  ui.line('/missing'); await waitFor(() => ui.text().includes('Unknown command'));
  assert.equal(f.calls.some((call) => call.path.endsWith('/dispatch')), false);
  ui.line('hello'); await waitFor(() => ui.text().includes('Enter an option number or type a reply.'));
  ui.line('2'); await waitFor(() => f.calls.filter((call) => call.path.endsWith('/dispatch')).length === 2);
  assert.equal(f.calls.filter((call) => call.path.endsWith('/dispatch'))[1].body.message, 'B');
  assert.equal(f.calls.filter((call) => call.path.endsWith('/dispatch'))[1].body.questionId, 'q1');
  await waitFor(() => ui.text().split('Enter an option number or type a reply.').length === 3);
  ui.line('/cancel'); await waitFor(() => f.calls.some((call) => call.path.endsWith('/cancel')));
  ui.line('/exit'); assert.equal(await ui.result, 0);
});


test('/history replays each role through the same renderer as resumed and live messages', async (t) => {
  const f = await fixture(t, { initial: view('waiting_for_input', [message('user', '历史输入\n第二行', 'user'), message('reply', '历史回复')], { pendingQuestion: { id: 'question', question: '继续？', options: ['继续'] } }) });
  const input = new PassThrough(), output = new PassThrough(); input.isTTY = output.isTTY = true;
  const notices = [], replies = [], questions = [];
  let terminal, resets = 0;
  const result = run(parseArgs(['--resume', 'chat-1']), { input, output, env: { WORKLITE_API_URL: f.baseUrl, WORKLITE_CLI_HOME: f.directory }, terminalFactory: () => {
    terminal = { start() {}, close() {}, finish() {}, setBusy() {}, print: (text) => notices.push(text), updateMessage: (message) => replies.push(message), showQuestion: (question) => questions.push(question), resetConversation: () => { resets++; } };
    return terminal;
  } });
  t.after(() => terminal?.onLine('/exit'));
  await waitFor(() => replies.length === 1 && questions.length === 1);
  await terminal.onLine('/history');
  await waitFor(() => questions.length === 2);
  assert.equal(resets, 1);
  assert.equal(notices.filter((text) => text === '> 历史输入\n第二行').length, 2);
  assert.equal(replies.length, 2); assert.equal(replies.at(-1).content, '历史回复');
  assert.equal(notices.some((text) => text.includes('历史回复')), false);
  await terminal.onLine('/exit'); assert.equal(await result, 0);
});

test('plain pending questions without a saved assistant message use the reply marker', async (t) => {
  const f = await fixture(t, { initial: view('waiting_for_input', [], { pendingQuestion: { id: 'q', question: '继续执行？', options: [] } }) });
  const ui = await interactiveFixture(t, f, ['chat', '--plain']);
  ui.line('开始'); await waitFor(() => ui.text().includes('• 继续执行？'));
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

for (const source of ['status', 'snapshot', 'REST']) {
  test(`interactive Chat shows a failure from ${source} once while continuing to follow background results`, async (t) => {
    const user = message('user', 'Hello', 'user');
    const partial = message('partial', 'Partial reply');
    const error = 'The model stream ended early';
    const running = view('running', [user]);
    const failed = view('failed', [user, partial], { error, errorCode: 'provider_request' });
    const failure = { kind: 'status', status: 'failed', phase: 'model', error, errorCode: 'provider_request' };
    const snapshot = { kind: 'snapshot', execution: failed };
    const f = await fixture(t, { initial: source === 'REST' ? failed : running, final: failed, events: [
      event(11, { kind: 'message_delta', messageId: partial.id, delta: partial.content }),
      event(12, source === 'snapshot' ? snapshot : failure),
      event(13, snapshot),
    ] });
    const ui = await interactiveFixture(t, f, ['chat', '--plain']);
    ui.line('Hello');
    await waitFor(() => f.eventRequests.some((url) => url.includes('follow=1')) && ui.text().includes(`Failed: ${error}`));
    f.emit(event(14, failure));
    f.emit(event(15, snapshot));
    f.emit(event(16, { kind: 'agent_message', messageId: 'background', content: 'Background result', executionId: 'agent', format: 'result', seq: 1 }));
    await waitFor(() => ui.text().includes('Background result'));
    assert.equal(ui.text().match(/Failed: The model stream ended early/g)?.length, 1);
    assert.equal(ui.text().match(/Partial reply/g)?.length, 1);
    ui.line('/exit');
    assert.equal(await ui.result, 0);
  });
}

test('plain interactive Chat prints a tool group, final reply duration, and compact cumulative usage', async (t) => {
  const call = { id: 'lookup', mcpToolName: 'lookup', status: 'running' };
  const done = { ...call, status: 'completed' };
  const second = { id: 'read', mcpToolName: 'read', status: 'completed' };
  const reply = { ...message('reply', 'Found it.'), replyDurationMs: 1250 };
  const final = view('completed', [reply], { toolCalls: [done, second], usage: { requests: 2, inputTokens: 1_230, outputTokens: 4 } });
  const f = await fixture(t, { final, events: [
    event(11, { kind: 'tool_call', call }),
    event(12, { kind: 'tool_call', call: done }),
    event(13, { kind: 'tool_call', call: second }),
    event(14, { kind: 'message_delta', messageId: 'reply', delta: reply.content, finalText: reply.content, replyDurationMs: reply.replyDurationMs }),
    event(15, { kind: 'snapshot', execution: final }),
  ] });
  const ui = await interactiveFixture(t, f, ['chat', '--plain']);
  ui.line('Find it');
  await waitFor(() => ui.text().includes('Chat tokens 1.2k (in 1.2k · out 4)'));
  assert.match(ui.text(), /● read · Completed · 2 tools\n[\s\S]*Found it\.\nTook 1\.3 s/);
  assert.doesNotMatch(ui.text(), /● lookup/);
  assert.equal(ui.text().match(/Took /g).length, 1);
  ui.line('/new');
  await waitFor(() => ui.text().match(/Chat tokens 0/g)?.length === 2);
  ui.line('/exit');
  assert.equal(await ui.result, 0);
});

test('observation forwards incremental calls and delivered progress, retaining snapshot invocation metadata', async (t) => {
  const call = { id: 'agent-call', status: 'completed', agentInvocation: { runId: 'run-1', agentName: 'Coder', status: 'running' } };
  const progress = { kind: 'agent_message', messageId: 'progress', content: '正在验证', format: 'progress', seq: 1,
    payload: { items: [{ id: 'item', runId: 'run-1', progress: '正在验证' }] } };
  const f = await fixture(t, { initial: view('completed', [], { conversationStatus: 'running', toolCalls: [call] }), final: view('completed'), events: [
    event(11, { kind: 'tool_call', call: { id: 'agent-call', status: 'completed', output: '已派发' } }),
    event(12, progress), event(13, { kind: 'snapshot', execution: view('completed') }),
  ] });
  const conversation = new Conversation(new ApiClient(f.baseUrl), { save() {} }); conversation.id = 'chat-1';
  const states = [], controller = new AbortController();
  await assert.rejects(conversation.observe(new Transcript(), { observeWhileWaiting: true, signal: controller.signal, onState: (state) => { states.push(state); if (states.length === 4) controller.abort(); } }));
  assert.equal(states[1].toolCalls.length, 1); assert.deepEqual(states[1].toolCalls[0].agentInvocation, call.agentInvocation);
  assert.equal(states[1].toolCalls[0].output, '已派发');
  assert.equal(states[2].messages[0].agentMessage.payload.items[0].progress, '正在验证');
  assert.deepEqual(states.at(-1).toolCalls, []);
});

test('interactive observation continues background updates while a question awaits an answer', async (t) => {
  const pending = view('waiting_for_input', [], { pendingQuestion: { id: 'q', question: '继续？' }, conversationStatus: 'running' });
  const final = { ...pending, conversationStatus: 'waiting_for_input' };
  const f = await fixture(t, { initial: pending, final, events: [event(11, { kind: 'snapshot', execution: final })] });
  const conversation = new Conversation(new ApiClient(f.baseUrl), { save() {} }); conversation.id = 'chat-1';
  await conversation.observe(new Transcript()); assert.equal(f.eventRequests.length, 0); // Batch returns the question.
  const states = [], controller = new AbortController();
  await assert.rejects(conversation.observe(new Transcript(), { observeWhileWaiting: true, signal: controller.signal, onState: (state) => { states.push(state); if (states.length === 2) controller.abort(); } }));
  assert.equal(f.eventRequests.length, 1); assert.equal(states.at(-1).conversationStatus, 'waiting_for_input');
  assert.equal(isBusy(states[0]), false); // Input stays available during the observation.
});

test('interactive sidebar resets on clear, restores on resume, and clears on cancel and new', async (t) => {
  const initial = view('completed', [], { conversationStatus: 'running', toolCalls: [{ id: 'call', agentInvocation: { runId: 'run', status: 'running' } }] });
  const f = await fixture(t, { initial, disconnect: true });
  const input = new PassThrough(), output = new PassThrough(); input.isTTY = output.isTTY = true;
  let terminal; const states = [];
  const result = run(parseArgs(['--resume', 'chat-1']), { input, output, env: { WORKLITE_API_URL: f.baseUrl, WORKLITE_CLI_HOME: f.directory }, terminalFactory: () => {
    terminal = { start() {}, close() {}, finish() {}, setBusy() {}, print() {}, resetConversation() {}, setExecution: (view) => states.push(view) };
    return terminal;
  } });
  t.after(() => terminal?.onLine('/exit'));
  await waitFor(() => states.length > 0);
  assert.equal(states.at(-1).toolCalls[0].agentInvocation.runId, 'run');
  await terminal.onLine('/clear'); assert.equal(states.at(-1), null);
  assert.equal(new SessionStore(f.baseUrl, f.directory).load(), null);
  assert.equal(f.calls.some((call) => call.method === 'POST'), false);
  await terminal.onLine('/resume chat-1');
  await waitFor(() => states.at(-1)?.toolCalls[0]?.agentInvocation?.runId === 'run');
  await terminal.onLine('/cancel'); await waitFor(() => states.at(-1)?.status === 'cancelled'); assert.deepEqual(states.at(-1).toolCalls, []);
  await terminal.onLine('/new'); assert.equal(states.at(-1), null);
  await terminal.onLine('/exit'); assert.equal(await result, 0);
});


test('interactive transport buffers during the first dispatch and queue delivery, preserving FIFO through consumption', async (t) => {
  const initial = view('running', [], { queuedMessages: [] });
  let release;
  const f = await fixture(t, { initial, disconnect: true, dispatchDelay: 80, queueMessage: async (body, response) => {
    if (!release) await new Promise((resolve) => { release = resolve; });
    initial.queuedMessages.push({ id: `queued_${body.messageId}`, message: body.message, mode: body.mode });
    json(response, initial);
  } });
  const ui = await interactiveFixture(t, f);
  ui.line('first'); ui.line('second'); ui.line('third');
  await waitFor(() => typeof release === 'function');
  ui.line('fourth'); release();
  await waitFor(() => f.calls.filter((call) => call.path.endsWith('/messages')).length === 3);
  await waitFor(() => ui.text().includes('[Delivered] fourth'));
  const queued = f.calls.filter((call) => call.path.endsWith('/messages'));
  assert.deepEqual(queued.map((call) => call.body.message), ['second', 'third', 'fourth']);
  assert.ok(queued.every((call) => call.body.mode === 'follow_up' && call.channel === 'cli'));
  assert.equal(new Set(queued.map((call) => call.body.messageId)).size, 3);
  assert.equal(f.calls.filter((call) => call.path.endsWith('/dispatch')).length, 1);
  // Reconnect can race the snapshot, and only the event stream advances the cursor.
  const [consumed, ...queuedMessages] = initial.queuedMessages;
  const messages = [...initial.messages, message(consumed.id, consumed.message, 'user')];
  f.emit(event(11, { kind: 'snapshot', execution: { ...initial, queuedMessages, messages } }), { replay: true });
  await waitFor(() => !ui.terminal.queueRows.has(consumed.id));
  Object.assign(initial, { queuedMessages, messages });
  assert.ok([...ui.terminal.queueRows.values()].some((row) => row.includes('[Delivered] third')));
  assert.doesNotMatch(ui.text(), /Consumed/);
  ui.line('fifth'); await waitFor(() => f.eventRequests.some((path) => path.includes('afterSequence=11')));
  assert.doesNotMatch(ui.text(), /Previous command is still running|Replying/);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('plain Chat displays a queued user turn after the previous tool in live output and history', async (t) => {
  const first = { ...message('first', 'Optimize ESC', 'user'), createdAt: '2026-11-25T09:54:35.200Z' };
  const call = { id: 'call', mcpToolName: 'run_agent', status: 'completed', createdAt: '2026-11-25T09:54:35.000Z', finishedAt: '2026-11-25T09:54:35.600Z' };
  const initial = view('running', [first], { queuedMessages: [] });
  const f = await fixture(t, { initial, disconnect: true, queueMessage(body, response) {
    initial.queuedMessages.push({ id: `queued_${body.messageId}`, message: body.message, mode: body.mode });
    return json(response, initial);
  } });
  const ui = await interactiveFixture(t, f, ['--plain', '--resume', 'chat-1']);
  await waitFor(() => f.eventRequests.length > 0);
  ui.line('Ask about tokens');
  await waitFor(() => f.eventRequests.length >= 2);
  assert.equal(ui.text().includes('> Ask about tokens\n'), false);

  initial.toolCalls.push(call);
  f.emit(event(11, { kind: 'snapshot', execution: initial }));
  await waitFor(() => ui.terminal.pendingTools.has(call.id));
  assert.equal(ui.text().includes('> Ask about tokens\n'), false);
  const beforeReplay = ui.text().length;
  const eventRequestCount = f.eventRequests.length;
  ui.line('/history');
  await waitFor(() => f.eventRequests.length > eventRequestCount);
  const replayStart = ui.text().indexOf('> Optimize ESC', beforeReplay);
  assert.ok(replayStart >= beforeReplay);
  assert.equal(ui.text().slice(replayStart).includes('> Ask about tokens\n'), false);

  const queued = initial.queuedMessages.shift();
  initial.messages.push({ ...message(queued.id, queued.message, 'user'), createdAt: '2026-11-25T09:54:35.700Z' });
  f.emit(event(12, { kind: 'snapshot', execution: initial }));
  await waitFor(() => ui.text().includes('> Ask about tokens\n'));
  const assertOrder = (text) => {
    assert.deepEqual(text.match(/> Optimize ESC|● run_agent|> Ask about tokens/g), ['> Optimize ESC', '● run_agent', '> Ask about tokens']);
  };
  assertOrder(ui.text().slice(replayStart));

  const offset = ui.text().length;
  ui.line('/history');
  await waitFor(() => ui.text().slice(offset).includes('> Ask about tokens\n'));
  assertOrder(ui.text().slice(offset));
  ui.line('/exit');
  assert.equal(await ui.result, 0);
});

test('Escape withdraws the newest delivered message and preserves the existing draft', async (t) => {
  const first = { id: 'queued_first', message: '第一条' };
  const second = { id: 'queued_second', message: '第二条\n继续' };
  const initial = view('running', [], { phase: 'model', queuedMessages: [first, second] });
  const f = await fixture(t, { initial, disconnect: true });
  const ui = await interactiveFixture(t, f, ['--resume', 'chat-1']);
  const escape = () => ui.key('\x1b', 'escape');
  await waitFor(() => f.eventRequests.length > 0);
  ui.key('草稿');
  escape();
  await waitFor(() => ui.terminal.rl.line === '草稿\n第二条\n继续');
  assert.deepEqual(initial.queuedMessages, [first]);
  assert.equal(ui.terminal.queueRows.has(second.id), false);
  // An older snapshot must not make the withdrawn message available again.
  f.emit(event(11, { kind: 'snapshot', execution: { ...initial, queuedMessages: [first, second] } }));
  escape();
  await waitFor(() => ui.terminal.rl.line === '草稿\n第二条\n继续\n第一条');
  assert.equal(ui.terminal.queueRows.size, 0);
  escape(); // A nonempty draft still protects the active execution when the queue is empty.
  assert.deepEqual(f.calls.filter((call) => call.method === 'DELETE').map((call) => call.path.split('/').at(-1)), [second.id, first.id]);
  assert.equal(f.calls.some((call) => /\/(cancel|dispatch|messages)$/.test(call.path)), false);
  ui.terminal.clearDraft();
  escape();
  await waitFor(() => ui.text().includes('Stopped.'));
  assert.equal(f.calls.filter((call) => call.path.endsWith('/cancel')).length, 1);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('new CLI input joins the queue when a completed turn still has an accepted follow-up', async (t) => {
  const initial = view('completed', [], { queuedMessages: [{ id: 'queued_next', message: 'already waiting', mode: 'follow_up' }] });
  const f = await fixture(t, { initial, disconnect: true, queueMessage(body, response) {
    initial.queuedMessages.push({ id: `queued_${body.messageId}`, message: body.message, mode: body.mode });
    return json(response, initial);
  } });
  const ui = await interactiveFixture(t, f, ['--resume', 'chat-1']);
  await waitFor(() => f.eventRequests.length > 0);
  ui.line('wait behind that');
  await waitFor(() => initial.queuedMessages.length === 2);
  assert.deepEqual(initial.queuedMessages.map(({ message, mode }) => [message, mode]), [
    ['already waiting', 'follow_up'], ['wait behind that', 'follow_up'],
  ]);
  assert.equal(f.calls.some(({ path }) => path.endsWith('/dispatch')), false);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('Escape restores a message buffered during the first dispatch without sending it', async (t) => {
  const f = await fixture(t, { dispatchDelay: 80, disconnect: true });
  const ui = await interactiveFixture(t, f);
  ui.line('first'); ui.line('buffered');
  ui.key('\x1b', 'escape');
  assert.equal(ui.terminal.rl.line, 'buffered');
  await waitFor(() => f.eventRequests.length > 0);
  assert.equal(f.calls.some((call) => /\/(cancel|messages)$/.test(call.path) || call.method === 'DELETE'), false);
  ui.terminal.clearDraft();
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('a message entered after Escape waits for cancellation and starts a new turn', async (t) => {
  let release;
  const f = await fixture(t, {
    initial: view('running', [], { phase: 'model' }), disconnect: true,
    cancelExecution: (response) => { release = () => json(response, view('cancelled')); },
  });
  const ui = await interactiveFixture(t, f, ['--resume', 'chat-1']);
  await waitFor(() => f.eventRequests.length > 0);
  ui.key('\x1b', 'escape');
  await waitFor(() => typeof release === 'function');
  try {
    ui.line('New request');
    assert.equal(f.calls.some((call) => /\/(dispatch|messages)$/.test(call.path)), false);
  } finally { release(); }
  await waitFor(() => f.calls.some((call) => call.path.endsWith('/dispatch')));
  assert.equal(f.calls.some((call) => call.path.endsWith('/messages')), false);
  assert.equal(f.calls.find((call) => call.path.endsWith('/dispatch')).body.message, 'New request');
  assert.match(ui.text(), /Stopped\./);
  ui.line('/exit');
  assert.equal(await ui.result, 0);
});

test('Escape waits for an in-flight queue POST before withdrawing the same ID', async (t) => {
  const initial = view('running', [], { queuedMessages: [] });
  let release;
  const f = await fixture(t, { initial, disconnect: true, queueMessage: async (body, response) => {
    await new Promise((resolve) => { release = resolve; });
    initial.queuedMessages.push({ id: `queued_${body.messageId}`, message: body.message });
    json(response, initial);
  } });
  const ui = await interactiveFixture(t, f, ['--resume', 'chat-1']);
  ui.line('in flight');
  await waitFor(() => typeof release === 'function');
  ui.key('\x1b', 'escape'); ui.key('\x1b', 'escape');
  assert.equal(ui.terminal.rl.line, '');
  assert.equal(f.calls.some((call) => call.method === 'DELETE'), false);
  release();
  await waitFor(() => ui.terminal.rl.line === 'in flight');
  assert.deepEqual(initial.queuedMessages, []);
  assert.equal(f.calls.filter((call) => call.method === 'DELETE').length, 1);
  assert.equal(f.calls.some((call) => call.path.endsWith('/cancel')), false);
  ui.terminal.clearDraft();
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('Escape does not restore or cancel when a queued message starts before DELETE', async (t) => {
  const entry = { id: 'queued_started', message: 'claimed at a model boundary' };
  const initial = view('running', [], { queuedMessages: [entry] });
  const f = await fixture(t, { initial, disconnect: true, removeQueuedMessage: (id, response) => {
    assert.equal(id, entry.id);
    initial.queuedMessages = [];
    initial.messages.push(message(entry.id, entry.message, 'user'));
    json(response, { message: 'Already started or removed.' }, 409);
  } });
  const ui = await interactiveFixture(t, f, ['--resume', 'chat-1']);
  ui.key('\x1b', 'escape');
  await waitFor(() => ui.text().includes('This queued message has already started.'));
  assert.equal(ui.terminal.queueRows.size, 0);
  assert.equal(ui.terminal.rl.line, '');
  assert.equal(f.calls.some((call) => call.path.endsWith('/cancel')), false);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('Escape retains a receipt when an unconfirmed POST might still reach the server', async (t) => {
  const initial = view('running', [], { queuedMessages: [] });
  const f = await fixture(t, { initial, disconnect: true, queueMessage: (_body, response) => response.destroy() });
  const ui = await interactiveFixture(t, f, ['--resume', 'chat-1']);
  ui.line('delivery unknown');
  await waitFor(() => ui.text().includes('(/retry)'));
  ui.key('\x1b', 'escape');
  await waitFor(() => ui.text().includes('Queue delivery is unconfirmed.'));
  assert.equal(ui.terminal.rl.line, '');
  assert.equal(ui.terminal.queueRows.size, 1);
  assert.equal(f.calls.some((call) => call.path.endsWith('/cancel')), false);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('failed queue transport holds later inputs and /retry reuses the same message id', async (t) => {
  const initial = view('running', [], { queuedMessages: [] });
  let fail = true;
  const f = await fixture(t, { initial, disconnect: true, queueMessage: (body, response) => {
    if (fail) return json(response, { message: 'temporary failure' }, 503);
    initial.queuedMessages.push({ id: `queued_${body.messageId}`, message: body.message }); json(response, initial);
  } });
  const ui = await interactiveFixture(t, f, ['--resume', 'chat-1']);
  ui.line('one'); await waitFor(() => ui.text().includes('temporary failure'));
  ui.line('two'); await delay(25);
  assert.equal(f.calls.filter((call) => call.path.endsWith('/messages')).length, 1);
  fail = false; ui.line('/retry');
  await waitFor(() => ui.text().includes('[Delivered] two'));
  const requests = f.calls.filter((call) => call.path.endsWith('/messages'));
  assert.deepEqual(requests.map((call) => call.body.message), ['one', 'one', 'two']);
  assert.equal(requests[0].body.messageId, requests[1].body.messageId);
  assert.equal(f.calls.some((call) => call.path.endsWith('/dispatch')), false);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('an ambiguous queue response reconciles accepted state before allowing another delivery', async (t) => {
  const initial = view('running', [], { queuedMessages: [] });
  const f = await fixture(t, { initial, disconnect: true, queueMessage: (body, response) => {
    initial.messages.push(message(`queued_${body.messageId}`, body.message, 'user'));
    response.destroy();
  } });
  const ui = await interactiveFixture(t, f, ['--resume', 'chat-1']);
  ui.line('accepted despite disconnect');
  await waitFor(() => f.calls.filter((call) => call.path === '/api/chat/conversations/chat-1').length >= 2 && ui.terminal.queueRows?.size === 0);
  assert.doesNotMatch(ui.text(), /Consumed/);
  ui.line('/retry'); await delay(25);
  assert.equal(f.calls.filter((call) => call.path.endsWith('/messages')).length, 1);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('pending questions hold queued transport and a numbered answer still binds the question id', async (t) => {
  const q = { id: 'q-queue', question: '选择？', options: ['A', 'B'] };
  const initial = view('waiting_for_input', [], { pendingQuestion: q, queuedMessages: [] });
  const f = await fixture(t, { initial, dispatchDelay: 60 });
  const ui = await interactiveFixture(t, f);
  ui.line('first'); ui.line('queued before question');
  await waitFor(() => ui.text().includes('Enter an option number or type a reply.'));
  assert.equal(f.calls.some((call) => call.path.endsWith('/messages')), false);
  ui.line('/clear'); ui.line('/new');
  await waitFor(() => ui.text().match(/Undelivered messages remain in queue/g)?.length === 2);
  ui.line('2'); await waitFor(() => f.calls.filter((call) => call.path.endsWith('/dispatch')).length === 2);
  const answer = f.calls.filter((call) => call.path.endsWith('/dispatch'))[1].body;
  assert.equal(answer.questionId, q.id); assert.equal(answer.message, 'B');
  ui.line('/exit'); assert.equal(await ui.result, 0);
});


test('cancelling during queue delivery stops unsent entries instead of dispatching another turn', async (t) => {
  const initial = view('running', [], { queuedMessages: [] });
  let release;
  const f = await fixture(t, { initial, disconnect: true, queueMessage: async (body, response) => {
    await new Promise((resolve) => { release = resolve; });
    json(response, { message: 'turn cancelled' }, 409);
  } });
  const ui = await interactiveFixture(t, f, ['--resume', 'chat-1']);
  ui.line('one'); await waitFor(() => typeof release === 'function'); ui.line('two');
  ui.line('/cancel'); await waitFor(() => ui.text().includes('Stopped.'));
  release(); await delay(25);
  assert.equal(f.calls.filter((call) => call.path.endsWith('/messages')).length, 1);
  assert.equal(f.calls.some((call) => call.path.endsWith('/dispatch')), false);
  assert.match(ui.text(), /\[Cancelled\] two/);
  ui.line('/new'); await waitFor(() => ui.text().includes('Started a new session.'));
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('completed-turn queue hides consumption even when the server consumed before returning HTTP', async (t) => {
  const initial = view('completed', [], { queuedMessages: [] });
  const f = await fixture(t, { initial, dispatchDelay: 40, queueMessage: (body, response) => {
    initial.messages.push(message(`queued_${body.messageId}`, body.message, 'user'));
    json(response, initial);
  } });
  const ui = await interactiveFixture(t, f);
  ui.line('first'); ui.line('fast follow up');
  await waitFor(() => f.calls.some((call) => call.path.endsWith('/messages')) && ui.terminal.queueRows?.size === 0);
  assert.doesNotMatch(ui.text(), /Consumed/);
  assert.equal(f.calls.filter((call) => call.path.endsWith('/messages')).length, 1);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});


test('global sidebar and transfer work across /new and /resume with stable numbered coder selection', async (t) => {
  const coders = [{ id: 'coder-1', kind: 'execution', name: 'Coder', conversationId: 'chat-1', conversationTitle: 'Source', status: 'running', updatedAt: '2026-11-17T00:00:00Z' }];
  const f = await fixture(t, { initial: view('completed'), disconnect: true, coders, transferCoder: (body) => {
    assert.deepEqual(body, { kind: 'execution', conversationId: 'chat-2', expectedConversationId: 'chat-1' });
    coders[0] = { ...coders[0], conversationId: 'chat-2', conversationTitle: 'Target' };
    return { id: 'coder-1', conversationId: 'chat-2' };
  } });
  const input = new PassThrough(), output = new PassThrough(); input.isTTY = output.isTTY = true;
  let terminal; const updates = [], printed = [];
  const result = run(parseArgs(['--resume', 'chat-1']), { input, output, env: { WORKLITE_API_URL: f.baseUrl, WORKLITE_CLI_HOME: f.directory }, terminalFactory: () => {
    terminal = { start() {}, close() {}, finish() {}, setBusy() {}, print: (text) => printed.push(text), resetConversation() {}, setCoders: (items) => updates.push(items) };
    return terminal;
  } });
  t.after(() => terminal?.onLine('/exit'));
  await waitFor(() => updates.length > 0);
  await terminal.onLine('/coders'); assert.match(printed.at(-1), /1\. coder-1/);
  await terminal.onLine('/new'); assert.equal(updates.at(-1)[0].conversationId, 'chat-1');
  await terminal.onLine('/resume chat-1');
  await terminal.onLine('/transfer 1 chat-2');
  assert.equal(updates.at(-1)[0].conversationId, 'chat-2');
  assert.ok(printed.some((text) => text.includes('Transferred coder-1 → chat-2')));
  await terminal.onLine('/exit'); assert.equal(await result, 0);
});


test('/resume lists only resumable conversations and uses the displayed index', async (t) => {
  const f = await fixture(t, { initial: view('completed'), disconnect: true, sessionPage: {
    items: [
      { id: 'ended', executionId: 'ended', state: 'terminated', title: 'Ended session' },
      { id: 'closing', executionId: 'closing', state: 'terminating', title: 'Closing session' },
      { id: 'task', executionId: null, title: 'Standalone task' },
      { id: 'chat-1', executionId: 'chat-1', title: 'Legacy active session' },
    ],
    nextCursor: null,
  } });
  const ui = await interactiveFixture(t, f, ['--plain']);
  ui.line('/resume');
  await waitFor(() => ui.text().includes('Use /resume'));
  assert.ok(ui.text().includes('1. chat-1  Legacy active session'));
  assert.doesNotMatch(ui.text(), /Ended session|Closing session|Standalone task/);
  ui.line('/resume 1');
  await waitFor(() => ui.text().includes('Session resumed.'));
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('failed /resume keeps the live conversation subscribed', async (t) => {
  const f = await fixture(t, { initial: view('running'), disconnect: true });
  const ui = await interactiveFixture(t, f, ['--plain', '--resume', 'chat-1']);
  await waitFor(() => f.eventRequests.length === 1);
  ui.line('/resume missing-session');
  await waitFor(() => ui.text().includes('Error: unexpected route'));
  ui.line('/status');
  await waitFor(() => ui.text().includes('Replying · chat-1'));
  f.emit(event(1, { kind: 'agent_message', messageId: 'result', content: 'live result after failed switch', executionId: 'coder', format: 'result', seq: 1 }));
  await waitFor(() => ui.text().includes('live result after failed switch'));
  assert.equal(f.eventRequests.length, 1);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('/retry after switching conversations does not submit the previous conversation’s message', async (t) => {
  const f = await fixture(t, { initial: view('completed'), disconnect: true, dispatchError: 'submission failed' });
  const ui = await interactiveFixture(t, f, ['--plain']);
  ui.line('pending message in new session');
  await waitFor(() => ui.text().includes('Error: submission failed'));
  ui.line('/resume chat-1');
  await waitFor(() => ui.text().includes('Session resumed.'));
  await waitFor(() => f.eventRequests.length === 1);
  ui.line('/retry');
  await waitFor(() => f.eventRequests.length === 2 || f.calls.filter(({ path }) => path.endsWith('/dispatch')).length > 1);
  assert.equal(f.calls.filter(({ path }) => path.endsWith('/dispatch')).length, 1);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('transfer here creates an empty CLI conversation before adopting a running coder', async (t) => {
  const f = await fixture(t, { initial: view('completed'), disconnect: true,
    coders: [{ id: 'coder-1', kind: 'execution', name: 'Coder', conversationId: 'other', status: 'running', updatedAt: '2026-11-17' }],
    transferCoder: (body) => { assert.deepEqual(body, { kind: 'execution', conversationId: 'chat-1', expectedConversationId: 'other' }); return { conversationId: 'chat-1' }; },
  });
  const ui = await interactiveFixture(t, f);
  ui.line('/coders'); await waitFor(() => ui.text().includes('1. coder-1'));
  ui.line('/transfer 1 here'); await waitFor(() => ui.text().includes('Transferred coder-1'));
  assert.ok(f.calls.some((call) => call.path === '/api/chat/conversations' && call.method === 'POST' && call.channel === 'cli'));
  assert.equal(f.calls.some((call) => call.path.endsWith('/dispatch')), false);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});

test('blank interactive Chat loads selected coder transcripts independently of conversation changes', async (t) => {
  const coders = [{ id: 'coder-1', kind: 'execution', agentId: 'developer', name: 'Coder', status: 'running' },
    { id: 'coder-2', kind: 'execution', agentId: 'reviewer', name: 'Reviewer', status: 'running' }];
  const f = await fixture(t, { coders, coderDetail: (path) => path.includes('/developer/')
    ? { run: { activities: [{ id: 'tool', kind: 'tool', toolName: 'Bash', status: 'completed', output: '通过' }] } }
    : { run: { activities: [{ id: 'r', kind: 'reasoning', text: '检查项目' }] } } });
  const input = new PassThrough(), output = new PassThrough(); input.isTTY = output.isTTY = true;
  const details = []; let terminal;
  const result = run(parseArgs([]), { input, output, env: { WORKLITE_API_URL: f.baseUrl, WORKLITE_CLI_HOME: f.directory }, terminalFactory: () => {
    terminal = { start() {}, close() {}, finish() {}, setBusy() {}, print() {}, resetConversation() {},
      setCoders(items) { this.onAgentSelect(items[0]); }, setCoderDetail: (...args) => details.push(args) };
    return terminal;
  } });
  t.after(() => terminal?.onLine('/exit'));
  await waitFor(() => details.length === 1);
  assert.equal(details[0][0], 'coder-1'); assert.equal(details[0][1].run.activities[0].output, '通过');
  await terminal.onLine('/new'); terminal.onAgentSelect(coders[1]);
  await waitFor(() => details.length === 2);
  assert.equal(details[1][0], 'coder-2');
  assert.ok(f.calls.some((call) => call.path === '/api/agents/reviewer/history/coder-2'));
  assert.equal(f.calls.some((call) => call.path.endsWith('/dispatch')), false);
  await terminal.onLine('/exit'); assert.equal(await result, 0);
});


test('progress stays as evidence across SSE and history while results, questions and exception notes remain visible', () => {
  const shown = [];
  const transcript = new Transcript({ onText: (_text, message) => shown.push(message.id) });
  const progressReport = { items: [{ id: 'run', runId: 'run', stage: '验证', progress: '正在测试' }] };
  transcript.apply(event(1, { kind: 'message_delta', messageId: 'reported', delta: '旧进度', progressReport }));
  transcript.apply(event(2, { kind: 'message_delta', messageId: 'reported', delta: '继续' }));
  const progress = { ...message('progress', '正在测试'), agentMessage: { format: 'progress', executionId: 'coder', payload: progressReport } };
  transcript.snapshot(view('completed', [progress, { ...message('reported', '旧进度继续'), progressReport },
    { ...message('exception', '必要异常'), agentMessage: { format: 'note', executionId: 'coder' } },
    { ...message('question', '需要用户决定'), agentMessage: { format: 'question', executionId: 'coder' } },
    { ...message('result', '交付结果'), agentMessage: { format: 'result', executionId: 'coder' } },
  ]));
  assert.deepEqual(shown, ['exception', 'question', 'result']);
  assert.deepEqual(transcript.messages.get('progress').agentMessage.payload, progressReport);
  assert.deepEqual(transcript.assistantMessages().map((message) => message.id), ['exception', 'question', 'result']);
});


test('interactive image upload sends raw bytes with CLI identity and image-only messages carry the returned attachment', async (t) => {
  for (const restored of [false, true]) {
    const f = await fixture(t, { initial: view('completed'), final: view('completed') });
    const ui = await interactiveFixture(t, f, restored ? ['--resume', 'chat-1'] : []);
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC7sAAAAASUVORK5CYII=', 'base64');
    const fileName = restored ? '截图 01.png' : undefined;
    const attachment = await ui.terminal.onPasteImage({ bytes, mimeType: 'image/png', fileName });
    const upload = f.calls.find((call) => call.path.startsWith('/api/chat/attachments?'));
    assert.deepEqual(upload.body, bytes); assert.equal(upload.contentType, 'image/png'); assert.equal(upload.channel, 'cli');
    const params = new URL(upload.path, f.baseUrl).searchParams;
    if (fileName) assert.equal(params.get('fileName'), fileName);
    else assert.match(params.get('fileName'), /^clipboard-\d+\.png$/);
    assert.equal(params.get('conversationId'), restored ? 'chat-1' : null);
    ui.line(attachment.markdown);
    await waitFor(() => f.calls.some((call) => call.path === '/api/chat/dispatch'));
    const dispatch = f.calls.find((call) => call.path === '/api/chat/dispatch');
    assert.equal(dispatch.body.message, attachment.markdown);
    assert.equal(dispatch.body.executionId, restored ? 'chat-1' : null);
    ui.line('/exit'); assert.equal(await ui.result, 0);
  }
});

test('image upload errors propagate without dispatching a message', async (t) => {
  const f = await fixture(t, { attachmentError: '图片不能超过 10 MB。' });
  const ui = await interactiveFixture(t, f);
  await assert.rejects(ui.terminal.onPasteImage({ bytes: Buffer.from([1, 2]), mimeType: 'image/png' }), /图片不能超过 10 MB/);
  assert.equal(f.calls.some((call) => call.path === '/api/chat/dispatch'), false);
  ui.line('/exit'); assert.equal(await ui.result, 0);
});
