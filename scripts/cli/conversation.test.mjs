import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { run } from '../worklite-chat.mjs';

test('single-run JSON follows a background task across a stream reconnect', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-cli-'));
  const conversationId = 'conv_test';
  const progress = { id: 'msg_one', conversationId, sequence: 1, kind: 'progress',
    payload: { items: [{ id: 'task', title: 'Read file', status: 'running' }] } };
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
      send({ type: 'message', message: progress });
      if (after === '1') {
        send({ type: 'message', message: result });
        send({ type: 'busy', busy: false });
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
  assert.deepEqual(JSON.parse(text), { conversationId, messages: [progress, result] });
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
      return response.end(JSON.stringify({ conversation: { id, channel: 'cli', busy: false, createdAt }, messages: [], openQuestions: [] }));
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
    start() {}, reset() {}, setBusy() {}, setDelta() {}, setQuestion() {},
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
    start() {}, reset() {}, setBusy() {}, setDelta() {}, setQuestion() {},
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
