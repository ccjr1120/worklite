import { addAbortSignal } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionStore, conversationEvents, conversationPath, readableError } from './cli/client.mjs';
import { InputHistory } from './cli/input-history.mjs';
import { connectClient } from './cli/remote-session.mjs';
import { ChatTerminal, COMMANDS, terminalText } from './cli/terminal.mjs';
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
    case 'note':
    case 'question': return payload.text;
    case 'result': return [`${payload.title} · ${payload.status}`, payload.text, fileLinks(baseUrl, message, payload.attachments)].filter(Boolean).join('\n\n');
    case 'artifact': return [payload.description, fileLinks(baseUrl, message, [payload.path])].filter(Boolean).join('\n\n');
    default: return '';
  }
}

const progressText = (item) => [item.title, item.status, item.progress?.trim().split('\n')[0]].filter(Boolean).join(' · ');
const isActive = (status) => status === 'pending' || status === 'running';

async function openConversation(client, store, signal) {
  const conversation = await post(client, '/conversations', { channel: 'cli' }, signal);
  store.save(conversation.id);
  return conversation;
}

async function batch(client, store, detail, prompt, { options, output, signal }) {
  if (!prompt.trim()) throw new CliError('A prompt is required in single-run mode.', 2);
  const id = detail?.conversation.id ?? (await openConversation(client, store, signal)).id;
  const after = detail?.messages.at(-1)?.sequence ?? 0;
  const [questionId] = detail?.openQuestions ?? [];
  await post(client, `${conversationPath(id)}/${questionId ? 'answers' : 'messages'}`,
    questionId ? { questionId, text: prompt } : { text: prompt }, signal);

  let busy = !questionId;
  const tasks = new Set();
  if (questionId) {
    const question = detail.messages.find((message) => message.kind === 'question' && message.payload.questionId === questionId);
    if (question?.payload.taskId) tasks.add(question.payload.taskId);
  }
  const messages = [];
  // The initial busy and question frames arrive after replay, even if the turn already finished.
  for await (const event of conversationEvents(client, id, { after, signal })) {
    if (event.type === 'message') {
      const message = event.message;
      if (message.kind === 'input') continue;
      messages.push(message);
      if (message.kind === 'progress') {
        for (const item of message.payload.items) if (isActive(item.status)) tasks.add(item.id);
      }
      if (message.kind === 'result') tasks.delete(message.payload.taskId);
      if (message.kind === 'question') break;
    }
    if (event.type === 'busy') busy = event.busy;
    if (event.type === 'questions' && event.openQuestions.length) break;
    if ((event.type === 'busy' || event.type === 'questions' || event.type === 'message') && !busy && tasks.size === 0 &&
        (messages.length || event.type === 'questions')) break;
  }

  const waiting = messages.some((message) => message.kind === 'question');
  if (options.json) output.write(JSON.stringify({ conversationId: id, messages }) + '\n');
  else for (const message of messages) {
    if (message.kind === 'progress') continue;
    const text = messageText(client.baseUrl, message);
    if (text) output.write(terminalText(text) + '\n');
    if (message.kind === 'question') for (const option of message.payload.options ?? []) output.write(terminalText(`- ${option}`) + '\n');
  }
  if (waiting) return 3;
  return messages.some((message) => message.kind === 'result' && message.payload.status !== 'completed') ? 1 : 0;
}

async function pollBackgroundTasks(client, terminal, signal) {
  while (!signal.aborted) {
    const message = await client.request('/message-channels/messages/bg-tasks', { signal, timeout: 5000 }).catch(() => null);
    if (signal.aborted) break;
    terminal.setBackgroundTasks(message?.type === 'bg-task-list' ? message.payload : null);
    await delay(2000, undefined, { signal }).catch(() => {});
  }
}

async function interactive(client, store, history, detail, prompt, { input, output, options, signal, terminalFactory }) {
  const terminal = await terminalFactory({ input, output, noColor: options.noColor, inputHistory: history.load() });
  const taskList = terminal.setBackgroundTasks ? new AbortController() : null;
  let id;
  let watch;
  let exitCode = 0;
  let busy = false;
  let writing = false;
  let delta = '';
  let openQuestions = [];
  const questions = new Map();

  function showQuestion() {
    terminal.setQuestion(questions.get(openQuestions[0]));
  }

  function add(message) {
    if (message.kind === 'note') {
      delta = '';
      terminal.setDelta('');
    }
    if (message.kind === 'progress') {
      for (const item of message.payload.items) terminal.progress(item.id, progressText(item));
    } else if (message.kind === 'result') {
      terminal.progress(message.payload.taskId, '');
      terminal.message(messageText(client.baseUrl, message));
    } else {
      if (message.kind === 'question') questions.set(message.payload.questionId, message.payload);
      terminal.message(messageText(client.baseUrl, message), message.kind);
    }
  }

  function attach(snapshot, conversation = snapshot?.conversation) {
    watch?.abort();
    watch = new AbortController();
    const streamSignal = AbortSignal.any([signal, watch.signal]);
    const conversationId = conversation?.id;
    id = conversationId;
    questions.clear();
    openQuestions = snapshot?.openQuestions ?? [];
    busy = snapshot?.conversation.busy ?? false;
    delta = '';
    terminal.reset();
    terminal.setBusy(busy);
    for (const message of snapshot?.messages ?? []) add(message);
    showQuestion();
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
          delta = '';
          terminal.setDelta('');
        };
        for await (const event of conversationEvents(client, conversationId, { after, signal: streamSignal, onRetry })) {
          if (streamSignal.aborted) break;
          switch (event.type) {
            case 'message': add(event.message); break;
            case 'delta': delta += event.text; terminal.setDelta(delta); break;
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
            case 'questions': openQuestions = event.openQuestions; showQuestion(); break;
          }
        }
      } catch (error) {
        if (!streamSignal.aborted) terminal.print(`Error: ${readableError(error).message}. Use /resume ${conversationId} to reconnect.`);
      }
    })();
  }

  async function cancel(taskId) {
    if (!id) return;
    const path = taskId ? `tasks/${encodeURIComponent(taskId)}/cancel` : 'cancel';
    await post(client, `${conversationPath(id)}/${path}`, undefined, signal);
  }

  terminal.onLine = async (line) => {
    const text = line.trim();
    if (!text) return;
    const [command, arg] = text.split(/\s+/, 2);
    if (command === '/exit') return terminal.close();
    if (command === '/reload') { exitCode = RELOAD_EXIT_CODE; return terminal.close(); }
    if (writing) return terminal.print('A request is already being sent.');
    writing = true;
    try {
      if (command === '/help') terminal.print(Object.entries(COMMANDS).map(([key, value]) => `${key.padEnd(16)} ${value}`).join('\n'));
      else if (command === '/new') { store.save(null); attach(undefined); }
      else if (command === '/sessions') terminal.print(formatSessions(await listSessions(client, { signal })));
      else if (command === '/resume') {
        if (!arg) throw new CliError('Usage: /resume ID', 2);
        const next = await loadConversation(client, arg, signal);
        store.save(arg);
        attach(next);
      } else if (command === '/cancel') await cancel(arg);
      else {
        const questionId = openQuestions[0];
        if (busy && !questionId) {
          terminal.restoreDraft?.(line);
          return terminal.print('Wait for the reply or use /cancel.');
        }
        if (!id) attach(undefined, await openConversation(client, store, signal));
        const option = /^\d+$/.test(text) ? questions.get(questionId)?.options?.[Number(text) - 1] : undefined;
        const endpoint = questionId ? 'answers' : 'messages';
        await post(client, `${conversationPath(id)}/${endpoint}`, questionId ? { questionId, text: option ?? line } : { text: line }, signal);
        history.record(line);
      }
    } catch (error) {
      if (!signal.aborted) terminal.print(`Error: ${readableError(error).message}`);
    } finally {
      writing = false;
    }
  };
  terminal.onInterrupt = () => {
    if (!busy) terminal.close();
    else void cancel().catch((error) => terminal.print(`Error: ${readableError(error).message}`));
  };
  const close = () => terminal.close();
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    terminal.start();
    if (taskList) void pollBackgroundTasks(client, terminal, AbortSignal.any([signal, taskList.signal]));
    attach(detail);
    if (prompt) await terminal.onLine(prompt);
    await terminal.whenClosed;
    signal.throwIfAborted();
    return exitCode;
  } finally {
    taskList?.abort();
    watch?.abort();
    signal.removeEventListener('abort', close);
    terminal.close();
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
