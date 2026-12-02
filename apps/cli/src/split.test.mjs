import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestRenderer } from '@opentui/core/testing';
import { CHAT_AGENT_ID, SessionStore, executionPath } from '../../../scripts/cli/client.mjs';
import { run } from '../../../scripts/worklite-chat.mjs';
import { OpenTuiTerminal } from './terminal.mjs';

test('stacked chats keep separate scroll positions, drafts, menus and input focus across resize', async () => {
  const { renderer, resize, flush, mockInput, mockMouse, captureCharFrame } = await createTestRenderer({ width: 160, height: 24, exitOnCtrlC: false });
  const upper = new OpenTuiTerminal(renderer);
  upper.start();
  try {
    upper.selectTaskTab('agents');
    upper.setCoders([{ id: 'coder', kind: 'execution', name: 'Workspace Coder', status: 'running' }]);
    upper.setSession('chat-top');
    const lower = upper.split();
    lower.setSession('chat-bottom');
    for (const [pane, label] of [[upper, 'Top'], [lower, 'Bottom']]) {
      for (let i = 0; i < 18; i++) pane.updateMessage({ id: `msg-${i}`, content: `${label} reply ${i}` });
      pane.finish();
    }
    upper.setChatUsage({ inputTokens: 1600, outputTokens: 400 });
    lower.setChatUsage({ inputTokens: 5200, outputTokens: 300 });
    await flush();
    let frame = captureCharFrame();
    expect(frame).toContain('Upper · chat-top');
    expect(frame).toContain('› Lower · chat-bottom');
    expect(frame).toContain('Top reply 17');
    expect(frame).toContain('Bottom reply 17');
    expect(frame).toContain('Chat tokens 2k');
    expect(frame).toContain('Chat tokens 5.5k');
    expect(frame).toContain('Workspace Coder');
    expect(upper.chat.x).toBe(lower.chat.x);
    expect(upper.chat.height).toBe(12);
    expect(lower.chat.y).toBe(12);
    expect(upper.sidebar.height).toBe(24);
    const topScroll = upper.scroll.scrollTop;
    const bottomScroll = lower.scroll.scrollTop;
    mockInput.pressKey('\x1b[5~');
    await flush();
    expect(lower.scroll.scrollTop).toBeLessThan(bottomScroll);
    expect(upper.scroll.scrollTop).toBe(topScroll);
    const scrolledBottom = lower.scroll.scrollTop;
    await mockMouse.scroll(upper.scroll.x + 3, upper.scroll.y + 1, 'up');
    await flush();
    expect(upper.scroll.scrollTop).toBeLessThan(topScroll);
    expect(lower.scroll.scrollTop).toBe(scrolledBottom);
    expect(lower.editor.focused).toBe(true);
    lower.scroll.scrollTo(4);

    await mockInput.typeText('lower draft');
    mockInput.pressArrow('left');
    const lowerCursor = lower.editor.cursorOffset;
    mockInput.pressKey('F6');
    expect(upper.editor.focused).toBe(true);
    await mockInput.pasteBracketedText('upper draft');
    expect(upper.editor.plainText).toBe('upper draft');
    await mockMouse.click(lower.heading.x + 1, lower.heading.y);
    expect(lower.editor.focused).toBe(true);
    expect(lower.editor.cursorOffset).toBe(lowerCursor);
    expect(lower.editor.plainText).toBe('lower draft');

    upper.showQuestion({ question: 'Choose a response', options: ['Upper choice'] });
    resize(160, 16);
    await flush();
    expect(upper.scroll.height).toBeGreaterThan(0);
    expect(lower.scroll.height).toBeGreaterThan(0);
    expect(captureCharFrame()).toContain('Upper choice');

    resize(80, 12);
    await flush();
    frame = captureCharFrame();
    expect(frame).toContain('› Lower · chat-bottom');
    expect(frame).not.toContain('Upper · chat-top');
    mockInput.pressKey('F6');
    await flush();
    expect(upper.editor.focused).toBe(true);
    expect(captureCharFrame()).toContain('› Upper · chat-top');
    upper.unsplit();
    await flush();
    expect(upper.chat.height).toBe(12);
    expect(captureCharFrame()).not.toContain('Upper · chat-top');

    expect(upper.split()).toBe(lower);
    resize(160, 25);
    await flush();
    expect(upper.chat.height + lower.chat.height).toBe(25);
    expect(Math.abs(upper.chat.height - lower.chat.height)).toBeLessThanOrEqual(1);
    expect(lower.editor.focused).toBe(true);
    expect(upper.editor.plainText).toBe('upper draft');
    expect(lower.editor.plainText).toBe('lower draft');
    expect(lower.scroll.scrollTop).toBe(4);
  } finally {
    upper.close();
    await upper.whenClosed;
  }
});

test('simultaneous live sessions route sends, replies, cancellation and queues to their own panes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklite-split-'));
  const { renderer, flush, mockInput, captureCharFrame } = await createTestRenderer({ width: 140, height: 30, exitOnCtrlC: false });
  const date = '2026-11-26T01:45:00.000Z';
  const sessions = new Map(['chat-top', 'chat-bottom'].map((id, i) => [id, {
    id, status: 'completed', messages: [{ id: 'history', role: 'assistant', content: `History for ${id}`, createdAt: date }],
    pendingQuestion: null, toolCalls: [], usage: { requests: 1, inputTokens: i ? 2600 : 1000, outputTokens: 200 },
  }]));
  const streams = new Map(), dispatches = [], stops = [], queues = [];
  let sequence = 0, coderPolls = 0, panelPolls = 0;
  const publish = (id, data) => {
    streams.get(id)?.enqueue(`data: ${JSON.stringify({ sequence: ++sequence, executionId: id, createdAt: date, data })}\n\n`);
  };
  const server = globalThis.Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/api/health') return Response.json({ status: 'ok' });
      if (pathname === '/api/status-panels') {
        panelPolls++;
        return Response.json({ panels: [{ id: 'release', title: 'Release monitor', columns: [], items: [], state: 'pending' }] });
      }
      if (pathname === '/api/chat/coders') { coderPolls++; return Response.json({ items: [] }); }
      if (pathname === `/api/agents/${CHAT_AGENT_ID}`) return Response.json({ model: 'shared-model' });
      if (pathname === '/api/chat/dispatch') {
        const { executionId, message } = await request.json();
        dispatches.push([executionId, message]);
        const id = executionId ?? 'chat-fresh';
        if (!executionId) sessions.set(id, { id, messages: [], pendingQuestion: null, toolCalls: [] });
        const session = sessions.get(id);
        session.status = 'running'; session.phase = 'model';
        session.messages.push({ id: `user-${id}`, role: 'user', content: message, createdAt: date });
        return Response.json({ reference: { kind: 'conversation', executionId: id, afterSequence: sequence } });
      }
      for (const [id, session] of sessions) {
        if (pathname === `/api/chat/conversations/${id}`) return Response.json({ conversation: { state: 'active' }, execution: session });
        const execution = `/api${executionPath(id)}`;
        if (pathname === `${execution}/events`) {
          let stream;
          return new Response(new ReadableStream({
            start(controller) { stream = controller; streams.set(id, controller); controller.enqueue(': connected\n\n'); },
            cancel() { if (streams.get(id) === stream) streams.delete(id); },
          }), { headers: { 'Content-Type': 'text/event-stream' } });
        }
        if (pathname === `${execution}/messages`) {
          const body = await request.json();
          queues.push([id, body.message]);
          session.queuedMessages = [{ id: `queued_${body.messageId}`, role: 'user', content: body.message }];
          return Response.json(session);
        }
        if (pathname === `${execution}/cancel`) {
          stops.push(id);
          session.status = 'cancelled';
          session.queuedMessages = [];
          return Response.json(session);
        }
      }
      return Response.json({ message: 'Unknown endpoint' }, { status: 404 });
    },
  });
  const input = new PassThrough(), output = new PassThrough(), errorOutput = new PassThrough();
  input.isTTY = true; output.isTTY = true;
  let upper;
  const baseUrl = new URL('/api', server.url).href;
  const running = run({ resume: 'chat-top', apiUrl: baseUrl }, {
    input, output, errorOutput, env: { TERM: 'xterm', WORKLITE_CLI_HOME: directory },
    terminalFactory(settings) { return upper = new OpenTuiTerminal(renderer, settings); },
  });
  const waitFor = async (condition) => {
    for (let i = 0; i < 120 && !condition(); i++) await delay(10);
    expect(Boolean(condition())).toBe(true);
  };
  const enter = async (text) => { await mockInput.typeText(text); mockInput.pressEnter(); };
  try {
    await waitFor(() => streams.has('chat-top') && upper.started);
    await enter('/split');
    const lower = upper.lowerPane;
    expect(lower.editor.focused).toBe(true);
    await enter('/resume chat-bottom');
    await waitFor(() => streams.has('chat-bottom'));
    await enter('/resume chat-top');
    await waitFor(() => lower.messageList.getChildren().some((node) => node.plainText?.includes('already open in the other chat pane')));
    expect(lower.sessionId).toBe('chat-bottom');

    const oldTopStream = streams.get('chat-top'), oldBottomStream = streams.get('chat-bottom');
    await enter('message for bottom');
    mockInput.pressKey('F6');
    await enter('message for top');
    await waitFor(() => streams.has('chat-top') && streams.get('chat-top') !== oldTopStream
      && streams.has('chat-bottom') && streams.get('chat-bottom') !== oldBottomStream);
    expect(dispatches).toHaveLength(2);
    expect(dispatches).toContainEqual(['chat-top', 'message for top']);
    expect(dispatches).toContainEqual(['chat-bottom', 'message for bottom']);
    publish('chat-top', { kind: 'message_delta', messageId: 'answer', delta: 'Top live reply' });
    publish('chat-bottom', { kind: 'message_delta', messageId: 'answer', delta: 'Bottom live reply' });
    await waitFor(() => upper.messageById.has('answer') && lower.messageById.has('answer'));
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain('Top live reply');
    expect(frame).toContain('Bottom live reply');
    expect(frame).toContain('Chat tokens 1.2k');
    expect(frame).toContain('Chat tokens 2.8k');
    expect(upper.messageById.get('answer').body.content).toBe('Top live reply');
    expect(lower.messageById.get('answer').body.content).toBe('Bottom live reply');
    for (const [id, agentName] of [['chat-top', 'Top Coder'], ['chat-bottom', 'Bottom Coder']]) {
      publish(id, { kind: 'tool_call', call: { id: 'shared-call', status: 'running', mcpToolName: 'run_bg_task', agentInvocation: { agentName, status: 'running' } } });
    }
    await waitFor(() => upper.dispatchRows.has('shared-call') && lower.dispatchRows.has('shared-call'));
    expect(upper.dispatchRows.get('shared-call').plainText).toContain('Top Coder');
    expect(lower.dispatchRows.get('shared-call').plainText).toContain('Bottom Coder');

    await enter('/unsplit');
    expect(lower.chat.visible).toBe(false);
    publish('chat-bottom', { kind: 'message_delta', messageId: 'answer', delta: ' while hidden' });
    await waitFor(() => lower.messageById.get('answer').body.content.endsWith('while hidden'));
    await enter('/split');
    expect(lower.chat.visible).toBe(true);
    await enter('queued for bottom');
    await waitFor(() => queues.length === 1 && lower.queueRows.size === 1);
    expect(queues).toEqual([['chat-bottom', 'queued for bottom']]);
    expect(upper.queueRows.size).toBe(0);
    await waitFor(() => [...lower.queueRows.values()][0].plainText.startsWith('>'));
    await enter('/cancel');
    await waitFor(() => stops.length === 1 && !lower.busy);
    expect(stops).toEqual(['chat-bottom']);
    expect(upper.busy).toBe(true);
    await enter('/clear');
    expect(lower.sessionId).toBeNull();
    await enter('first message for new lower session');
    await waitFor(() => streams.has('chat-fresh'));
    expect(dispatches.at(-1)).toEqual([null, 'first message for new lower session']);
    expect(upper.sessionId).toBe('chat-top');
    expect(lower.sessionId).toBe('chat-fresh');
    expect(new SessionStore(baseUrl, directory).load()).toBe('chat-top');
    expect(coderPolls).toBe(1); expect(panelPolls).toBe(1);
    upper.selectTaskTab('status'); await flush();
    expect(captureCharFrame()).toContain('Release monitor');
    await enter('/exit');
    expect(await running).toBe(0);
  } finally {
    if (upper?.started) upper.onClose();
    else renderer.destroy();
    await server.stop(true);
    await running;
    await rm(directory, { recursive: true, force: true });
  }
}, 10000);
