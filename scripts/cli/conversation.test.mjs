import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { run } from '../worklite-chat.mjs';

test('single-run JSON stops at the turn boundary across a stream reconnect', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-cli-'));
  const conversationId = 'conv_test';
  const note = { id: 'msg_one', conversationId, sequence: 1, kind: 'note', payload: { text: 'Background task accepted.' } };
  const result = { id: 'msg_two', conversationId, sequence: 2, kind: 'result',
    payload: { taskId: 'task', status: 'completed', title: 'Read file', text: 'Found it.', attachments: [] } };
  const cursors = [];
  let submitted;
  const server = createServer(async (request, response) => {
    if (request.url === '/api/conversations') {
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify({ id: conversationId, channel: 'cli' }));
    }
    if (request.url === `/api/conversations/${conversationId}/messages`) {
      let body = '';
      for await (const data of request) body += data;
      submitted = JSON.parse(body);
      return response.writeHead(202).end();
    }
    if (request.url.startsWith(`/api/conversations/${conversationId}/events?`)) {
      const after = new URL(request.url, 'http://127.0.0.1').searchParams.get('after');
      cursors.push(after);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (event) => response.write(`data: ${JSON.stringify(event)}\n\n`);
      send({ type: 'message', message: note });
      if (after === '1') {
        send({ type: 'message', message: result });
        send({ type: 'busy', busy: false });
        return;
      }
      return response.end();
    }
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await once(server, 'listening');
  let text = '';
  const code = await run({
    json: true, apiUrl: `http://127.0.0.1:${server.address().port}/api`, timeout: 5, prompt: 'Read file',
  }, {
    input: Readable.from([]), output: { write: (chunk) => { text += chunk; } },
    env: { WORKLITE_CLI_HOME: directory },
  });

  assert.equal(code, 0);
  assert.deepEqual(submitted, { text: 'Read file' });
  assert.deepEqual(cursors, ['0', '1']);
  assert.deepEqual(JSON.parse(text), { conversationId, messages: [note] });
});

test('the interactive footer loads only the open conversation and refreshes after a reply', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-cli-usage-'));
  const id = 'conv_usage';
  const createdAt = '2026-11-01T12:00:00.000Z';
  const events = new EventEmitter();
  const queries = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === `/api/conversations/${id}`) {
      return response.end(JSON.stringify({ conversation: { id, channel: 'cli', busy: false, createdAt }, messages: [], queuedMessages: [] }));
    }
    if (url.pathname === `/api/message-channels/messages/chat-usage/${id}`) {
      queries.push(url.pathname);
      return response.end(JSON.stringify({ type: 'chat-usage', payload: { summary: { totalTokens: queries.length === 1 ? 200 : 500 }, breakdown: [] } }));
    }
    if (url.pathname === `/api/conversations/${id}/events`) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"type":"busy","busy":false}\n\n');
      return events.emit('stream', response);
    }
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await once(server, 'listening');
  let close;
  const terminal = {
    start() {}, reset() {}, setBusy() {}, setDelta() {}, setQueue() {},
    setChatUsage(stats) { events.emit('usage', stats.summary.totalTokens); },
    close() { close(); },
    whenClosed: new Promise((resolve) => { close = resolve; }),
  };
  t.after(() => terminal.close());
  const stream = once(events, 'stream');
  const before = once(events, 'usage');
  const chat = run({ resume: id, apiUrl: `http://127.0.0.1:${server.address().port}/api` }, {
    input: { isTTY: true }, env: { WORKLITE_CLI_HOME: directory }, terminalFactory: () => terminal,
  });
  const [send] = await stream;
  assert.deepEqual(await before, [200]);
  const after = once(events, 'usage');
  send.write('data: {"type":"busy","busy":true}\n\ndata: {"type":"busy","busy":false}\n\n');
  assert.deepEqual(await after, [500]);
  const path = `/api/message-channels/messages/chat-usage/${id}`;
  assert.deepEqual(queries, [path, path]);
  terminal.close();
  assert.equal(await chat, 0);
});

test('the task panel reads channel messages before Chat creates a conversation', { timeout: 6000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-cli-task-list-'));
  const requests = [];
  const job = { id: 'remote-web-job', title: 'Review report', status: 'running', progress: 'Checking figures' };
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url !== '/api/message-channels/messages/bg-tasks') return response.writeHead(404).end();
    const list = requests.length === 1
      ? { running: [job], completed: [] }
      : { running: [], completed: [{ id: job.id, title: job.title, status: 'completed' }] };
    response.end(JSON.stringify({ type: 'bg-task-list', payload: list }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const views = [];
  let close;
  const terminal = {
    start() {}, reset() {}, setBusy() {}, setDelta() {}, setQueue() {},
    close() { close(); },
    whenClosed: new Promise((resolve) => { close = resolve; }),
    setBackgroundTasks(view) {
      views.push(view);
      if (views.length === 2) this.close();
    },
  };
  assert.equal(await run({ apiUrl: `http://127.0.0.1:${server.address().port}/api` }, {
    input: { isTTY: true }, env: { WORKLITE_CLI_HOME: directory }, terminalFactory: () => terminal,
  }), 0);
  assert.deepEqual(requests, ['/api/message-channels/messages/bg-tasks', '/api/message-channels/messages/bg-tasks']);
  assert.deepEqual(views, [
    { running: [job], completed: [] },
    { running: [], completed: [{ id: job.id, title: job.title, status: 'completed' }] },
  ]);
});

test('interactive input is submitted in order and Escape recalls the latest queued draft', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-cli-queue-'));
  const id = 'conv_queue';
  const events = new EventEmitter();
  const requests = [];
  const toolView = [];
  const printed = [];
  const drafts = [];
  const queued = { id: 'queued', text: 'second\nline' };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = `/api/conversations/${id}`;
    if (url.pathname === path) {
      return response.end(JSON.stringify({ conversation: { id, channel: 'cli', busy: true }, messages: [], queuedMessages: [] }));
    }
    if (url.pathname === `${path}/events`) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"type":"busy","busy":true}\n\n');
      return events.emit('stream', (event) => response.write(`data: ${JSON.stringify(event)}\n\n`));
    }
    let body = '';
    for await (const data of request) body += data;
    requests.push([url.pathname.slice(path.length), JSON.parse(body)]);
    if (url.pathname === `${path}/interrupt`) return response.end(JSON.stringify({ withdrawn: queued }));
    if (url.pathname === `${path}/messages` || url.pathname === `${path}/cancel`) return response.writeHead(202).end();
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  let close;
  const terminal = {
    start() {}, reset() {}, setBusy() {}, setDelta() {},
    setQueue(entries) { events.emit('queue', entries); },
    tool(call) { toolView.push(call); events.emit('tool', call); },
    print(text) { printed.push(text); },
    restoreDraft(text) { drafts.push(text); },
    close() { close(); },
    whenClosed: new Promise((resolve) => { close = resolve; }),
  };
  t.after(() => terminal.close());
  const stream = once(events, 'stream');
  const chat = run({ resume: id, apiUrl: `http://127.0.0.1:${server.address().port}/api` }, {
    input: { isTTY: true }, env: { WORKLITE_CLI_HOME: directory }, terminalFactory: () => terminal,
  });
  const [send] = await stream;
  await Promise.all([terminal.onLine('first'), terminal.onLine(queued.text)]);
  const queue = once(events, 'queue');
  send({ type: 'queue', queuedMessages: [queued] });
  assert.deepEqual(await queue, [[queued]]);
  await terminal.onEscape(true);
  await terminal.onEscape(false);
  assert.deepEqual(drafts, [queued.text]);
  await terminal.onLine('/bad-command');
  assert.match(printed.at(-1), /Unknown command/);
  assert.deepEqual(requests, [
    ['/messages', { text: 'first' }],
    ['/messages', { text: queued.text }],
    ['/interrupt', { queuedMessageId: queued.id }],
  ]);

  const start = once(events, 'tool');
  const call = { id: 'call', name: 'read' };
  send({ type: 'tool', call });
  await start;
  const finish = once(events, 'tool');
  send({ type: 'message', message: { id: 'tool-result', conversationId: id, sequence: 1, kind: 'tool', payload: { ...call, status: 'completed' } } });
  await finish;
  assert.deepEqual(toolView, [{ ...call, status: 'running' }, { ...call, status: 'completed' }]);
  await terminal.onLine('exit');
  assert.equal(await chat, 0);
});

test('renders a result as a titled card, and unknown kinds fall back to plain text', async () => {
  const { messageCard } = await import('../worklite-chat.mjs');
  const base = { id: 'm', conversationId: 'c', sequence: 1 };
  const card = messageCard('http://x', { ...base, kind: 'result',
    payload: { taskId: 't', agent: '代码助手', title: '修复登录', status: 'completed', text: '好了', attachments: [] } });
  assert.deepEqual(card, { title: '代码助手 · 修复登录', body: 'completed\n\n好了' });
  assert.equal(messageCard('http://x', { ...base, kind: 'future-kind', payload: {} }), undefined);
});

test('formats the /model list with the current model marked and explains empty states', async () => {
  const { formatModels } = await import('../worklite-chat.mjs');
  const text = formatModels({ current: ['a/x'], available: ['a/x', 'b/y'] });
  assert.match(text, /^\* a\/x\n {2}b\/y\nCurrent: a\/x\n/);
  assert.match(text, /next turn/);
  assert.match(formatModels({ current: [], available: ['a/x'] }), /No model configured/);
  assert.match(formatModels({ current: ['a/x'], available: [] }), /No models available/);
});

test('/model lists via GET, switches via PUT, and rejects malformed ids with Usage', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-cli-model-'));
  const id = 'conv_model';
  const requests = [];
  const printed = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = `/api/conversations/${id}`;
    if (url.pathname === path) {
      return response.end(JSON.stringify({ conversation: { id, channel: 'cli', busy: false }, messages: [], queuedMessages: [] }));
    }
    if (url.pathname === `${path}/events`) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return response.write('data: {"type":"busy","busy":false}\n\n');
    }
    let body = '';
    for await (const data of request) body += data;
    requests.push([request.method, url.pathname, body ? JSON.parse(body) : undefined]);
    if (url.pathname === '/api/chat-model') {
      return response.end(JSON.stringify({ current: ['a/x'], available: ['a/x', 'b/y'] }));
    }
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  let close;
  const terminal = {
    start() {}, reset() {}, setBusy() {}, setDelta() {}, setQueue() {}, tool() {},
    print(text) { printed.push(text); },
    restoreDraft() {},
    close() { close(); },
    whenClosed: new Promise((resolve) => { close = resolve; }),
  };
  t.after(() => terminal.close());
  const chat = run({ resume: id, apiUrl: `http://127.0.0.1:${server.address().port}/api` }, {
    input: { isTTY: true }, env: { WORKLITE_CLI_HOME: directory }, terminalFactory: () => terminal,
  });
  while (!terminal.onLine) await new Promise((resolve) => setTimeout(resolve, 5));

  await terminal.onLine('/model');
  assert.match(printed.at(-1), /^\* a\/x\n {2}b\/y\nCurrent: a\/x/);
  await terminal.onLine('/model b/y');
  assert.match(printed.at(-1), /Switched Chat model to b\/y/);
  const before = requests.length;
  for (const bad of ['/model nope', '/model a/', '/model /y', '/model a b/c']) {
    await terminal.onLine(bad);
    assert.match(printed.at(-1), /Usage: \/model/);
  }
  assert.equal(requests.length, before, 'invalid ids must not call the API');
  assert.deepEqual(requests.filter(([, path]) => path === '/api/chat-model'), [
    ['GET', '/api/chat-model', undefined],
    ['PUT', '/api/chat-model', { model: 'b/y' }],
  ]);
  await terminal.onLine('exit');
  assert.equal(await chat, 0);
});
