import { addAbortSignal } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionStore, conversationEvents, conversationPath, readableError } from './cli/client.mjs';
import { InputHistory } from './cli/input-history.mjs';
import { connectClient } from './cli/remote-session.mjs';
import { ChatTerminal, terminalText } from './cli/terminal.mjs';
import { RELOAD_EXIT_CODE } from './cli/launch.mjs';
import { CliError } from './cli/options.mjs';

export async function readPrompt(options, input, signal) {
  if (options.prompt) return options.prompt;
  if (input.isTTY) return '';
  let text = '';
  for await (const chunk of addAbortSignal(signal, input)) text += chunk;
  return text.trimEnd();
}

export async function listSessions(client, { search, signal } = {}) {
  const items = await client.request('/conversations?channel=cli', { signal });
  const term = search?.toLowerCase();
  return { items: term ? items.filter((item) => `${item.title} ${item.id}`.toLowerCase().includes(term)) : items };
}

export function formatSessions({ items }) {
  return items.length ? items.map((item) => terminalText(`${item.id}  ${item.title || 'New conversation'}`)).join('\n') : 'No CLI conversations.';
}

export function formatModels({ current, available }) {
  if (!available.length) return 'No models available. Connect a model provider first.';
  const active = current[0];
  const lines = available.map((id) => `${id === active ? '*' : ' '} ${terminalText(id)}`);
  const note = active ? `Current: ${terminalText(active)}` : 'No model configured.';
  return `${lines.join('\n')}\n${note}\nSwitch with /model <provider>/<model> (global, next turn).`;
}

function post(client, path, body, signal) {
  return client.request(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body), signal });
}

async function loadConversation(client, id, signal) {
  const detail = await client.request(conversationPath(id), { signal });
  if (detail.conversation.channel !== 'cli') throw new CliError('Select a CLI conversation.');
  return detail;
}

function fileLinks(baseUrl, message, paths) {
  return paths.map((path, index) => {
    const url = `${baseUrl}${conversationPath(message.conversationId)}/messages/${encodeURIComponent(message.id)}/files/${index}`;
    const name = String(path).split('/').pop().replace(/[[\]\r\n]/g, ' ');
    return `[${name}](${url})`;
  }).join('\n');
}

function messageText(baseUrl, message) {
  const payload = message.payload;
  switch (message.kind) {
    case 'input': return `> ${payload.text}`;
    case 'note': return payload.text;
    case 'result': return [`${payload.title} · ${payload.status}`, payload.text, fileLinks(baseUrl, message, payload.attachments)].filter(Boolean).join('\n\n');
    case 'artifact': return [payload.description, fileLinks(baseUrl, message, [payload.path])].filter(Boolean).join('\n\n');
    default: return '';
  }
}

/**
 * Channel-specific card renderers keyed by message kind. A kind without a renderer, or a terminal
 * that cannot draw cards, falls back to the plain text of messageText.
 */
const cardRenderers = {
  result: (baseUrl, message) => ({
    title: [payloadAgent(message.payload), message.payload.title].filter(Boolean).join(' · '),
    body: [`${message.payload.status}`, message.payload.text, fileLinks(baseUrl, message, message.payload.attachments)].filter(Boolean).join('\n\n'),
  }),
};
const payloadAgent = (payload) => payload.agent;

export function messageCard(baseUrl, message) {
  return cardRenderers[message.kind]?.(baseUrl, message);
}

async function openConversation(client, store, signal) {
  const conversation = await post(client, '/conversations', { channel: 'cli' }, signal);
  store.save(conversation.id);
  return conversation;
}

async function batch(client, store, detail, prompt, { options, output, signal }) {
  if (!prompt.trim()) throw new CliError('A prompt is required in single-run mode.', 2);
  const id = detail?.conversation.id ?? (await openConversation(client, store, signal)).id;
  const after = detail?.messages.at(-1)?.sequence ?? 0;
  await post(client, `${conversationPath(id)}/messages`, { text: prompt }, signal);

  const messages = [];
  for await (const event of conversationEvents(client, id, { after, signal })) {
    if (event.type === 'busy' && !event.busy) break;
    if (event.type === 'message' && (event.message.kind === 'note' || event.message.kind === 'artifact')) {
      messages.push(event.message);
    }
  }

  if (options.json) output.write(JSON.stringify({ conversationId: id, messages }) + '\n');
  else for (const message of messages) {
    const text = messageText(client.baseUrl, message);
    if (text) output.write(terminalText(text) + '\n');
  }
  return 0;
}

async function pollBackgroundTasks(client, terminal, signal) {
  while (!signal.aborted) {
    const message = await client.request('/message-channels/messages/bg-tasks', { signal, timeout: 5000 }).catch(() => null);
    if (signal.aborted) break;
    terminal.setBackgroundTasks(message?.type === 'bg-task-list' ? message.payload : null);
    const taskId = terminal.selectedTaskId;
    if (taskId) {
      const detail = await client.request(`/message-channels/messages/bg-tasks/${encodeURIComponent(taskId)}`, { signal, timeout: 5000 }).catch(() => null);
      if (!signal.aborted && detail?.type === 'bg-task-detail' && detail.payload.id === taskId) {
        terminal.setBackgroundTaskDetail(detail.payload);
      }
    }
    await delay(2000, undefined, { signal }).catch(() => {});
  }
}

async function interactive(client, store, history, detail, prompt, { input, output, options, signal, terminalFactory }) {
  const root = await terminalFactory({ input, output, noColor: options.noColor, inputHistory: history.load() });
  const taskList = root.setBackgroundTasks ? new AbortController() : null;
  let exitCode = 0;
  let exiting = false;
  let stopLower;

  function startPane(terminal, store, detail) {
    let watch;
    let id;
    let busy = false;
    let requests = Promise.resolve();
    let interrupting = false;
    let delta = '';
    let queuedMessages = [];

    function setQueue(entries) {
      queuedMessages = entries;
      terminal.setQueue(entries);
    }

    function add(message) {
      if (message.kind === 'note') {
        delta = '';
        terminal.setDelta('');
      }
      const card = terminal.card && messageCard(client.baseUrl, message);
      if (message.kind === 'tool') terminal.tool(message.payload);
      else if (card) terminal.card(card);
      else terminal.message(messageText(client.baseUrl, message), message.kind, message.payload.replyDurationMs);
    }

    function attach(snapshot, conversation = snapshot?.conversation) {
      watch?.abort();
      watch = new AbortController();
      const streamSignal = AbortSignal.any([signal, watch.signal]);
      const conversationId = conversation?.id;
      id = conversationId;
      busy = snapshot?.conversation.busy ?? false;
      delta = '';
      terminal.reset();
      terminal.setBusy(busy);
      setQueue(snapshot ? snapshot.queuedMessages : []);
      for (const message of snapshot?.messages ?? []) add(message);
      if (!busy) terminal.setBusy(false);
      if (!id) return;
      const after = snapshot?.messages.at(-1)?.sequence ?? 0;
      let usageRequest;
      let reconnecting = false;
      function refreshUsage() {
        if (!terminal.setChatUsage) return;
        usageRequest?.abort();
        usageRequest = new AbortController();
        const usageSignal = AbortSignal.any([streamSignal, usageRequest.signal]);
        void client.request(`/message-channels/messages/chat-usage/${encodeURIComponent(conversationId)}`, { signal: usageSignal }).then((message) => {
          if (!usageSignal.aborted && message?.type === 'chat-usage') terminal.setChatUsage(message.payload);
        }).catch(() => { /* Usage is supplementary to the conversation stream. */ });
      }
      refreshUsage();
      void (async () => {
        try {
          const onRetry = () => {
            reconnecting = true;
            terminal.clearTool?.();
            delta = '';
            terminal.setDelta('');
          };
          for await (const event of conversationEvents(client, conversationId, { after, signal: streamSignal, onRetry })) {
            if (streamSignal.aborted) break;
            switch (event.type) {
              case 'message': add(event.message); break;
              case 'delta': delta += event.text; terminal.setDelta(delta); break;
              case 'queue': setQueue(event.queuedMessages); break;
              case 'tool':
                delta = '';
                terminal.setDelta('');
                terminal.tool({ ...event.call, status: 'running' });
                break;
              case 'busy': {
                const refresh = !event.busy && (busy || reconnecting);
                busy = event.busy;
                reconnecting = false;
                delta = '';
                terminal.setDelta('');
                terminal.setBusy(busy);
                if (refresh) refreshUsage();
                break;
              }
            }
          }
        } catch (error) {
          if (!streamSignal.aborted) terminal.print(`Error: ${readableError(error).message}. Use /resume ${conversationId} to reconnect.`);
        }
      })();
    }

    function schedule(action) {
      requests = requests.then(async () => {
        if (!signal.aborted) await action();
      }).catch((error) => {
        if (!signal.aborted) terminal.print(`Error: ${readableError(error).message}`);
      });
      return requests;
    }

    async function submit(line) {
      if (!id) attach(undefined, await openConversation(client, store, signal));
      await post(client, `${conversationPath(id)}/messages`, { text: line }, signal);
    }

    async function cancel() {
      if (id) await post(client, `${conversationPath(id)}/cancel`, { clearQueue: true }, signal);
    }

    terminal.onLine = (line) => {
      const text = line.trim();
      if (!text || exiting) return;
      const [, command, arg = ''] = /^(\/\S+)(?:\s+([\s\S]*))?$/.exec(text) ?? [];
      if (!command && text === 'exit' || command === '/exit' || command === '/reload') {
        exiting = true;
        if (command === '/reload') exitCode = RELOAD_EXIT_CODE;
        return schedule(() => root.close());
      }
      if (!command) history.record(line);
      return schedule(async () => {
        switch (command) {
          case '/new':
          case '/clear': store.save(null); attach(undefined); break;
          case '/resume': {
            if (!arg) throw new CliError('Usage: /resume ID', 2);
            const next = await loadConversation(client, arg, signal);
            store.save(arg);
            attach(next);
            break;
          }
          case '/model': {
            const id = arg.trim();
            if (!id) {
              terminal.print(formatModels(await client.request('/chat-model', { signal })));
              break;
            }
            if (!/^[^\s/]+\/\S+$/.test(id)) throw new CliError('Usage: /model [<provider>/<model>]', 2);
            await client.request('/chat-model', { method: 'PUT', body: JSON.stringify({ model: id }), signal });
            terminal.print(`Switched Chat model to ${terminalText(id)} (global). Takes effect next turn.`);
            break;
          }
          case '/split': {
            if (!root.split) throw new CliError('Split is not available in plain mode.');
            const hadLower = Boolean(root.lowerPane);
            const lower = root.split();
            if (!hadLower) stopLower = startPane(lower, { save() {} }, undefined);
            break;
          }
          case '/unsplit':
            root.unsplit?.();
            stopLower?.();
            stopLower = undefined;
            break;
          case undefined: await submit(line); break;
          default: throw new CliError(`Unknown command ${command}. Run /help for commands.`);
        }
      });
    };
    terminal.onEscape = (hasDraft) => {
      if (hasDraft || exiting || interrupting) return;
      interrupting = true;
      const target = id;
      const queuedMessageId = queuedMessages.at(-1)?.id;
      return schedule(async () => {
        if (!id || (target && target !== id)) return;
        const { withdrawn } = await post(client, `${conversationPath(id)}/interrupt`, { queuedMessageId }, signal);
        if (withdrawn) terminal.restoreDraft(withdrawn.text);
      }).finally(() => { interrupting = false; });
    };
    terminal.onInterrupt = () => {
      if (exiting) return;
      return schedule(() => busy || queuedMessages.length ? cancel() : root.close());
    };
    attach(detail);
    return () => watch?.abort();
  }

  const close = () => root.close();
  signal.addEventListener('abort', close, { once: true });
  let stopPrimary;
  try {
    signal.throwIfAborted();
    root.start();
    if (taskList) void pollBackgroundTasks(client, root, AbortSignal.any([signal, taskList.signal]));
    stopPrimary = startPane(root, store, detail);
    if (prompt) await root.onLine(prompt);
    await root.whenClosed;
    signal.throwIfAborted();
    return exitCode;
  } finally {
    taskList?.abort();
    stopPrimary?.();
    stopLower?.();
    signal.removeEventListener('abort', close);
    root.close();
  }
}

export async function run(options = {}, {
  input = process.stdin, output = process.stdout, env = process.env,
  terminalFactory = (settings) => new ChatTerminal(settings),
} = {}) {
  const controller = new AbortController();
  const interrupt = () => controller.abort(new CliError('Interrupted.', 130));
  process.once('SIGINT', interrupt);
  try {
    const batchMode = options.print || options.json || options.noInput || !input.isTTY;
    const timeout = batchMode ? AbortSignal.timeout((options.timeout ?? 300) * 1000) : undefined;
    const signal = timeout ? AbortSignal.any([timeout, controller.signal]) : controller.signal;
    const client = connectClient({ apiUrl: options.apiUrl, env });
    if (client.token && !batchMode) await client.request('/health', { signal });
    const store = new SessionStore(client.baseUrl, env.WORKLITE_CLI_HOME);
    const history = new InputHistory(client.baseUrl, env.WORKLITE_CLI_HOME);
    const id = options.resume ?? (options.continue ? store.load() : null);
    const detail = id ? await loadConversation(client, id, signal) : undefined;
    if (id) store.save(id);
    const prompt = await readPrompt(options, input, signal);
    return batchMode ? await batch(client, store, detail, prompt, { options, output, signal })
      : await interactive(client, store, history, detail, prompt, { input, output, options, signal, terminalFactory });
  } finally {
    process.off('SIGINT', interrupt);
  }
}
