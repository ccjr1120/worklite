#!/usr/bin/env node
import { formatCoders, pollCoderDetail, pollCoders } from './cli/coders.mjs';
import { pathToFileURL } from 'node:url';
import { addAbortSignal } from 'node:stream';
import { ApiClient, CHAT_AGENT_ID, SessionStore, apiBaseUrl, readableError } from './cli/client.mjs';
import { BackgroundTaskWatcher, resolveBackgroundReply } from './cli/background-task-card.mjs';
import { MessageQueue } from './cli/message-queue.mjs';
import { Conversation, Transcript, isBusy } from './cli/conversation.mjs';
import { ChatTerminal, COMMANDS, SPLIT_COMMANDS, terminalText } from './cli/terminal.mjs';
import { launchChat, RELOAD_EXIT_CODE } from './cli/launch.mjs';
import { CliError, HELP, parseArgs } from './cli/options.mjs';

const stateLabel = (view) => ({ running: 'Replying', waiting_for_input: 'Waiting for input', completed: 'Completed', failed: 'Failed', cancelled: 'Stopped' })[view?.pendingQuestion ? 'waiting_for_input' : view?.status] || 'New session';
const chatAgentPath = `/agents/${CHAT_AGENT_ID}`;

export async function readPrompt(options, input = process.stdin, signal) {
  let piped = '';
  const chunks = [];
  if (!input.isTTY) {
    if (signal) addAbortSignal(signal, input);
    let bytes = 0;
    for await (const chunk of input) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) throw new CliError('stdin exceeds 1 MiB. Reduce input size.', 2);
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
  }
  piped = Buffer.concat(chunks).toString('utf8');
  return [options.prompt, piped].filter((value) => value?.trim()).join('\n\n');
}

async function restore(conversation, options, signal) {
  if (options.new) { conversation.fresh(); return; }
  const id = options.resume || (options.continue && conversation.store.load());
  if (!id) {
    if (options.continue) throw new CliError('No saved CLI session. Start one with --new.');
    return;
  }
  await conversation.load(id, signal);
}

export async function listSessions(client, { search, cursor, signal } = {}) {
  const query = new URLSearchParams();
  if (search) query.set('search', search);
  if (cursor) query.set('cursor', cursor);
  return client.request(`/chat/conversations${query.size ? `?${query}` : ''}`, { signal });
}

export function formatSessions(page) {
  const items = page.items.filter((item) => item.executionId);
  return items.length ? items.map((item, index) => `${index + 1}. ${item.id}  ${terminalText(item.title).replace(/\s+/g, ' ').slice(0, 100)}`).join('\n') : 'No sessions.';
}

async function batch(conversation, options, prompt, { output, errorOutput, signal }) {
  const transcript = new Transcript(options.json ? {} : { onText: (text) => output.write(terminalText(text)), onBoundary: () => output.write('\n') });
  if (conversation.view) transcript.snapshot(conversation.view, { silent: true });
  const previousIds = new Set(transcript.messages.keys());
  const reference = await conversation.send(prompt, signal);
  const view = await conversation.observe(transcript, { signal, afterSequence: reference.afterSequence || 0 });
  const messages = transcript.assistantMessages().filter((message) => !previousIds.has(message.id));
  const pendingQuestion = view.pendingQuestion || null;
  const result = { conversationId: conversation.id, status: view.status, text: messages.map((message) => message.content).join('\n\n'),
    messages: messages.map(({ id, content }) => ({ id, content })), pendingQuestion, error: view.error || null };
  if (options.json) output.write(`${JSON.stringify(result)}\n`);
  if (view.status === 'failed') { if (!options.json) errorOutput.write(`Failed: ${terminalText(view.error || 'Execution failed')}\n`); return 1; }
  if (view.status === 'cancelled') return 130;
  if (pendingQuestion || view.status === 'waiting_for_input') {
    errorOutput.write(`Waiting for input. Resume with worklite chat --resume ${conversation.id}.\n`);
    return 3;
  }
  return 0;
}

async function interactive(conversation, options, prompt, { input, output, env, signal, terminalFactory }) {
  const terminal = await terminalFactory({ input, output, env, apiBase: conversation.client.baseUrl, plain: options.plain, noColor: options.noColor });
  if (signal.aborted) { terminal.close(); await terminal.whenClosed; throw signal.reason; }
  const lifecycle = new AbortController();
  const paneSignal = AbortSignal.any([signal, lifecycle.signal]);
  const panes = new Map();
  let finish, exitCode = 0, modelInfo, coders = [];
  const done = new Promise((resolve) => { finish = resolve; });
  const detailPoll = terminal.setCoderDetail ? pollCoderDetail(conversation.client,
    (id, detail) => terminal.setCoderDetail(id, detail),
    { signal: paneSignal, onError: (id) => terminal.setCoderDetailError?.(id) }) : null;
  terminal.onAgentSelect = (coder) => detailPoll?.select(coder);
  const coderListeners = new Set();
  const coderPoll = pollCoders(conversation.client, (items) => { coders = items; terminal.setCoders?.(items); for (const listener of coderListeners) listener(items); }, { signal: paneSignal });

  const exit = (code = 0) => {
    if (lifecycle.signal.aborted) return;
    exitCode = code;
    lifecycle.abort(); coderPoll.stop(); detailPoll?.stop(); terminal.close(); finish();
  };
  const setModelInfo = (agent) => {
    const revision = agent?.chatConfiguration?.revision;
    if (revision < modelInfo?.chatConfiguration?.revision) return;
    modelInfo = agent;
    for (const pane of panes.keys()) pane.setModelInfo?.(agent);
  };
  const canSplit = Boolean(terminal.split && terminal.unsplit);
  const handleSplitCommand = (command, arg) => {
    if (!canSplit || !Object.hasOwn(SPLIT_COMMANDS, command)) return false;
    if (arg) throw new CliError(`Usage: ${command}`);
    if (command === '/unsplit') terminal.unsplit();
    else {
      const pane = terminal.split();
      // The primary pane owns --continue; opening or using a second session must not overwrite it.
      if (!panes.has(pane)) attachPane(pane, new Conversation(conversation.client, { save() {} }));
    }
    return true;
  };
  const attachPane = (pane, session) => {
    const stop = startInteractivePane(session, pane, {
      signal: paneSignal, exit, coderPoll, getCoders: () => coders, onCoders: (listener) => { coderListeners.add(listener); return () => coderListeners.delete(listener); }, setModelInfo, canSplit, handleSplitCommand,
      sessionInOtherPane: (id) => [...panes.values()].some(({ session: other }) => other !== session && other.id === id),
    });
    panes.set(pane, { session, stop });
    if (modelInfo) pane.setModelInfo?.(modelInfo);
  };

  const abort = () => exit();
  signal.addEventListener('abort', abort, { once: true });
  try {
    attachPane(terminal, conversation);
    terminal.start();
    if (terminal.setModelInfo) {
      void conversation.client.request(chatAgentPath, { signal: paneSignal, timeout: 5000 })
        .then((agent) => { if (!modelInfo && !paneSignal.aborted) setModelInfo(agent); }).catch(() => {});
    }
    if (prompt) await terminal.onLine(prompt);
    await done;
  } finally {
    signal.removeEventListener('abort', abort);
    exit();
    await Promise.all([...panes.values()].map(({ stop }) => stop()));
    await terminal.whenClosed;
  }
  return exitCode;
}

function startInteractivePane(conversation, terminal, { signal, exit, coderPoll, getCoders, onCoders, setModelInfo, canSplit, handleSplitCommand, sessionInOtherPane }) {
  let watchController, watching, transcript, generation = 0, busy = false, operation = false, questionSignature = '', lastInterrupt = 0, sending, stopping;
  let coderSelection = [];
  const reportedFailures = new Set();
  let modelChoices = [];
  let page, search = '', queue = new MessageQueue(), delivering, withdrawing = false, queuePaused = false;
  queue.reconcile(conversation.view);
  const warn = (error) => terminal.print(`Error: ${readableError(error).message}`);
  terminal.onPasteImage = async ({ bytes, mimeType, fileName }) => {
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[mimeType];
    const query = new URLSearchParams({ fileName: fileName ?? `clipboard-${Date.now()}.${extension}` });
    if (conversation.id) query.set('conversationId', conversation.id);
    return conversation.client.request(`/chat/attachments?${query}`, { method: 'POST', body: bytes, headers: { 'Content-Type': mimeType }, signal });
  };
  conversation.onWarning = (text) => terminal.print(text);
  const setBusy = (value, generating = value) => { busy = value; terminal.setBusy(generating); };
  const showQueue = () => terminal.setQueue?.(queue.rows());
  // Optional channel capability: cards are derived from observed state and never sent to the Agent.
  const taskCards = new BackgroundTaskWatcher((task) => terminal.showBackgroundTask?.(task),
    { wantQuestions: () => { void coderPoll.refresh({ fresh: true }).finally(() => taskCards.settle()); } });
  const unsubscribeCoders = onCoders((items) => taskCards.setCoders(items));
  taskCards.setCoders(getCoders());
  const showExecution = (view) => {
    taskCards.update(view);
    terminal.setExecution?.(view); terminal.setChatUsage?.(view?.usage); queue.reconcile(view); showQueue();
  };
  // Answers to background task questions bypass the Chat turn: they never use the queue, dispatch or transcript.
  const replying = new Set();
  const reply = async (arg) => {
    const { target, answer } = resolveBackgroundReply(arg, taskCards.pendingQuestions());
    const { label, name, question } = target, id = conversation.id;
    if (replying.has(question.id)) throw new CliError(`An answer for #${label} is already being submitted.`);
    replying.add(question.id);
    try {
      await conversation.answerBackgroundQuestion(question.id, answer, signal);
    } catch (error) {
      if (signal.aborted) return;
      const failure = readableError(error);
      if (failure.status === 409 || failure.status === 404) throw new CliError(`Question #${label} was not answered: ${failure.message} Check the task card for its current state.`);
      throw new CliError(`Answer for #${label} was not confirmed: ${failure.message} If it was delivered, the task card will update; otherwise retry /reply #${label}.`);
    } finally { replying.delete(question.id); }
    taskCards.markAnswered(question.id);
    terminal.print(`Answer submitted to #${label} ${terminalText(name)}.`);
    // Pull the new state now instead of waiting for the next poll; the card follows the normal status rules.
    void Promise.allSettled([coderPoll.refresh({ fresh: true }), conversation.refresh(signal).then((view) => { if (conversation.id === id && !signal.aborted) showExecution(view); })]);
  };
  const makeTranscript = () => new Transcript({
    onText: (text, message, streaming) => terminal.updateMessage ? terminal.updateMessage(message, { streaming }) : terminal.chunk(text),
    onBoundary: () => terminal.finish(),
    onUser: (text) => terminal.print(`> ${text}`),
    onTool: terminal.showToolCall && ((call) => terminal.showToolCall(call)),
    onReplyComplete: terminal.setReplyDuration && ((message) => terminal.setReplyDuration(message)),
  });
  const stopWatch = () => { generation++; watchController?.abort(); watchController = undefined; };
  const showQuestion = () => {
    const q = conversation.view?.pendingQuestion;
    const signature = q ? JSON.stringify(q) : '';
    if (!q) { terminal.clearQuestion?.(); return; }
    if (signature === questionSignature) return;
    questionSignature = signature;
    const shown = [...transcript.messages.values()].find((message) => !transcript.hidden.has(message.id) && message.content?.includes(q.question));
    if (terminal.showQuestion) { terminal.showQuestion(q, { questionShown: Boolean(shown) }); return; }
    if (!shown) { terminal.chunk(q.question); terminal.finish(); }
    if (q.options?.length) {
      const optionsShown = q.options.every((option, i) => shown?.content.includes(`${i + 1}. ${option}`));
      terminal.print((optionsShown ? '' : q.options.map((option, i) => `  ${i + 1}. ${option}`).join('\n') + '\n') + 'Enter an option number or type a reply.');
    }
    if (q.action === 'new_conversation') terminal.print('Run /answer new to start a new session.');
    if (q.recovery) terminal.print(`Recovery: ${q.recovery.commandExecutionId ? '/answer adopt or ' : ''}/answer fail.`);
  };
  const watch = (afterSequence = conversation.sequence) => {
    stopWatch();
    terminal.setSession?.(conversation.id);
    const current = generation;
    watchController = new AbortController();
    const watchSignal = AbortSignal.any([signal, watchController.signal]);
    setBusy(isBusy(conversation.view) || !conversation.view);
    watching = conversation.observe(transcript, { signal: watchSignal, afterSequence, observeWhileWaiting: true,
      onState: (view) => {
        if (current !== generation || signal.aborted) return;
        setBusy(isBusy(view), isBusy(view) && view.phase === 'model');
        showExecution(view);
        if (view.status === 'failed') {
          const userMessage = view.messages?.findLast((message) => message.role === 'user');
          const turn = JSON.stringify([view.id, userMessage?.id]);
          if (!reportedFailures.has(turn)) {
            reportedFailures.add(turn);
            transcript.finish();
            terminal.print(`Failed: ${view.error || 'Execution failed'}. Send a message to continue.`);
          }
        }
        showQuestion();
        void deliverQueue();
      },
      onActivity: (activity) => {
        if (current !== generation) return;
        if (activity.phase === 'model_start') terminal.setBusy(isBusy(conversation.view));
        else if (['model_end', 'tool_start', 'run_end'].includes(activity.phase)) terminal.setBusy(false);
      },
      onReconnect: (attempt, ms) => { if (current === generation) terminal.print(`Connection lost, reconnecting in ${ms / 1000}s (${attempt}/5)…`); },
    }).then((view) => {
      if (current !== generation || signal.aborted) return;
      setBusy(false); showQuestion();
      if (view.status === 'cancelled') terminal.print('Stopped.');
    }).catch((error) => {
      if (watchSignal.aborted || current !== generation || signal.aborted) return;
      transcript.finish(); setBusy(false); warn(error);
    });
  };
  const send = async (text, extra) => {
    queuePaused = false; setBusy(true); questionSignature = '';
    sending = conversation.send(text, signal, extra);
    let reference;
    try { reference = await sending; }
    finally { sending = undefined; }
    if (stopping) terminal.setSession?.(conversation.id);
    else watch(reference.afterSequence || 0);
  };
  // Serialize only transport, not user input. The server queue owns actual consumption.
  const deliverQueue = () => {
    if (delivering || withdrawing || operation || sending || signal.aborted || queuePaused || !conversation.id) return;
    if (!['running', 'completed'].includes(conversation.view?.status) || conversation.view?.pendingQuestion) return;
    const currentQueue = queue, id = conversation.id, pending = queue.pending;
    if (!pending.length) return;
    delivering = (async () => {
      for (const entry of pending) {
        if (signal.aborted || withdrawing || queuePaused || queue !== currentQueue || conversation.id !== id) break;
        if (currentQueue.entries.get(entry.id)?.status !== 'queued') continue;
        entry.attempted = true;
        try {
          const view = await conversation.queue(entry, signal);
          if (queue !== currentQueue || signal.aborted || conversation.id !== id) break;
          if (queuePaused) { queue.reconcile(await conversation.refresh(signal)); showQueue(); break; }
          // A live snapshot may have already confirmed consumption before this HTTP receipt.
          if (entry.status === 'queued') { entry.status = 'delivered'; entry.error = undefined; }
          queue.reconcile(view); showQueue();
          // Reconcile canonical state and reconnect even when the previous observer settled.
          watch();
        } catch (error) {
          if (signal.aborted || queue !== currentQueue) break;
          // Reconcile uncertain acceptance before offering an idempotent retry.
          try { queue.reconcile(await conversation.refresh(signal)); } catch { /* Keep the receipt and its stable ID. */ }
          if (queuePaused) { showQueue(); break; }
          if (queue.entries.get(entry.id)?.status !== 'queued') { showQueue(); watch(); continue; }
          entry.deliveryUnconfirmed = !error.status || error.status >= 500;
          entry.error = readableError(error).message; queuePaused = true; showQueue(); break;
        }
      }
    })().finally(() => {
      delivering = undefined;
      void deliverQueue();
    });
    return delivering;
  };
  const withdrawQueued = async (entry) => {
    const currentQueue = queue, id = conversation.id;
    withdrawing = true;
    try {
      let view;
      if (entry.attempted || entry.status === 'delivered') {
        // Let an in-flight POST settle before trying to withdraw the same ID.
        await delivering;
        if (signal.aborted || queue !== currentQueue || conversation.id !== id) return;
        if (queue.entries.get(entry.id)?.status === 'consumed') throw new CliError('This queued message has already started.');
        try { view = await conversation.removeQueuedMessage(entry.id, signal); }
        catch (error) {
          // A lost response or a queue boundary may race the removal. Read the persisted ID before restoring a draft.
          view = await conversation.readSession(id, signal);
          if (signal.aborted || queue !== currentQueue || conversation.id !== id) return;
          queue.reconcile(view); showQueue();
          if (view.messages.some((message) => message.id === entry.id) || queue.entries.get(entry.id)?.status === 'consumed') {
            throw new CliError('This queued message has already started.');
          }
          const current = queue.entries.get(entry.id);
          if (view.queuedMessages?.some((message) => message.id === entry.id) || (error.status && error.status !== 409)) throw error;
          if (current.status === 'queued' && current.deliveryUnconfirmed) {
            throw new CliError('Queue delivery is unconfirmed. Could not safely restore this message.');
          }
        }
        if (signal.aborted || queue !== currentQueue || conversation.id !== id) return;
      }
      const retrying = Boolean(queue.entries.get(entry.id)?.error);
      queue.withdraw(entry.id);
      queue.reconcile(view); showQueue();
      if (retrying) queuePaused = false;
      terminal.restoreDraft(entry.text);
    } catch (error) { if (!signal.aborted) warn(error); }
    finally { withdrawing = false; void deliverQueue(); }
  };
  const showSessions = async (cursor) => {
    page = await listSessions(conversation.client, { search, cursor, signal });
    // Numbered selection and rendered rows use the same filtered list.
    page = { ...page, items: page.items.filter((item) => item.executionId && (!item.state || item.state === 'active')) };
    if (terminal.showSessions) { terminal.showSessions(page, { onSelect: (id) => terminal.onLine(`/resume ${id}`), onMore: page.nextCursor ? () => terminal.onLine('/more') : undefined }); return; }
    terminal.print(formatSessions(page));
    terminal.print(`Use /resume <index|id> to resume.${page.nextCursor ? ' /more for next page.' : ''}`);
  };
  const selectModel = async (arg) => {
    const [agent, providers] = await Promise.all([
      conversation.client.request(chatAgentPath, { signal }),
      conversation.client.request('/gateway/providers', { signal }),
    ]);
    if (signal.aborted) return;
    const choices = providers.filter((provider) => provider.status === 'connected').flatMap((provider) =>
      provider.models.map((model) => ({
        providerId: provider.id, model, label: `${provider.name}/${model}`,
        current: provider.id === agent.providerId && model === agent.model,
      })));
    setModelInfo(agent);
    if (!choices.length) throw new CliError('No models available. Configure a model provider first.');
    if (!arg) {
      modelChoices = choices;
      if (terminal.showModels) {
        terminal.showModels(choices, (label) => terminal.onLine(`/model ${label}`));
      } else {
        terminal.print(choices.map(({ label, current }, index) => `${index + 1}. ${label}${current ? ' (current)' : ''}`).join('\n'));
        terminal.print('Use /model <index|provider/model> to switch.');
      }
      return;
    }
    const choice = /^\d+$/.test(arg)
      ? choices.find(({ label }) => label === modelChoices[Number(arg) - 1]?.label)
      : choices.find(({ label }) => label === arg);
    if (!choice) throw new CliError('Model not found. Run /model to list available models.');
    if (choice.current) { terminal.print(`Current Chat model: ${choice.label}.`); return; }
    const saved = await conversation.client.request(chatAgentPath, {
      method: 'PATCH', signal,
      body: JSON.stringify({ providerId: choice.providerId, model: choice.model, modelParameters: {}, expectedConfigurationRevision: agent.chatConfiguration?.revision }),
    });
    if (signal.aborted) return;
    setModelInfo(saved);
    terminal.print(`Chat model switched to ${choice.label} (applies next turn).`);
  };
  terminal.onLine = async (line) => {
    const text = line.trim();
    if (!text || signal.aborted) return;
    const match = /^(\/\S+)(?:\s+([\s\S]*))?$/.exec(text);
    const [, enteredCommand, arg = ''] = match ?? [];
    const command = enteredCommand === '/clear' ? '/new' : enteredCommand;
    if (command === '/reload') { exit(RELOAD_EXIT_CODE); return; }
    if (command === '/exit' || command === '/quit' || text === 'exit' || text === 'quit') { exit(); return; }
    if (command === '/cancel') { terminal.onInterrupt(true); return; }
    if (command === '/help') {
      const commands = canSplit ? { ...COMMANDS, ...SPLIT_COMMANDS } : COMMANDS;
      const shortcuts = canSplit ? '\nF6 or click a pane to focus it · Page Up/Down scrolls the focused chat' : '';
      terminal.print(Object.entries(commands).map(([key, value]) => `${key.padEnd(12)} ${value}`).join('\n') + '\n\nEnter send · Ctrl+J / backslash+Enter newline · Tab complete · ↑↓ history\nEsc edit latest queued message, or stop with an empty queue and draft\nF1 help · Ctrl/Cmd+C copy selection (TUI), or clear draft / stop / exit · Ctrl+D exit\nCtrl+V paste image in local TUI (PNG/JPEG/GIF/WebP, max 10 MB).\nMultiline paste stays one message; input history is kept for this process.' + shortcuts);
      return;
    }
    try { if (handleSplitCommand(command, arg)) return; }
    catch (error) { warn(error); return; }
    if (command === '/reply') { try { await reply(arg); } catch (error) { if (!signal.aborted) warn(error); } return; }
    if (command === '/status') { terminal.print(`${stateLabel(conversation.view)}${conversation.id ? ` · ${conversation.id}` : ''}`); return; }
    // A message entered during cancellation starts a new turn once the stop is acknowledged.
    // The cancelled turn clears its queue, so wait before sending the new message.
    if (!command && stopping) {
      try { await stopping; }
      catch { if (!signal.aborted) terminal.restoreDraft(line); return; }
      if (signal.aborted) return;
    }
    // A completed snapshot can still have accepted follow-ups waiting for the runner.
    const queueHasWork = queue.pending.length > 0 || (conversation.view?.status === 'completed' && Boolean(queue.latest));
    if (!command && (operation || sending || busy || isBusy(conversation.view) || queueHasWork && !conversation.view?.pendingQuestion)) {
      queue.enqueue(line); showQueue(); void deliverQueue(); return;
    }
    if (command === '/retry' && queue.pending.length && !conversation.failedSubmission) {
      if (conversation.view?.pendingQuestion) { terminal.print('Queue is waiting for the pending question to be answered.'); return; }
      if (['failed', 'cancelled'].includes(conversation.view?.status)) { terminal.print('Queue paused. Run /cancel to clear queued messages, then send a message to continue.'); return; }
      queuePaused = false; await deliverQueue(); return;
    }
    if (operation || delivering && command) { terminal.print('Previous command is still running. Please wait.'); return; }
    if (withdrawing && ['/new', '/resume'].includes(command)) { terminal.print('Queued message removal is still running. Please wait.'); return; }
    if (['/new', '/resume'].includes(command) && queue.pending.length) {
      terminal.print('Undelivered messages remain in queue. Run /retry or /cancel before switching sessions.'); return;
    }
    operation = true;
    try {
      if (command === '/coders') {
        const items = await coderPoll.refresh();
        if (!items) throw new CliError('Failed to load coders.');
        coderSelection = [...items]; terminal.print(formatCoders(coderSelection));
      } else if (command === '/transfer') {
        if (sending) throw new CliError('Message submission in progress. Try transferring again shortly.');
        const [selector, target, ...extra] = arg.trim().split(/\s+/);
        if (!selector || !target || extra.length) throw new CliError('Usage: /transfer <index|id> <sessionId|here> (/coders, /sessions).');
        const coder = /^\d+$/.test(selector) ? coderSelection[Number(selector) - 1] : getCoders().find((item) => item.id === selector);
        if (!coder) throw new CliError('Coder not found. Run /coders to refresh.');
        let conversationId = target === 'here' ? conversation.id : target;
        if (!conversationId && target === 'here') {
          const created = await conversation.client.request('/chat/conversations', { method: 'POST', signal });
          conversationId = created.id;
          await conversation.load(conversationId, signal); watch();
        }
        const receipt = await conversation.client.request(`/chat/coders/${encodeURIComponent(coder.id)}/transfer`, { method: 'POST', signal,
          body: JSON.stringify({ kind: coder.kind, conversationId, expectedConversationId: coder.conversationId }) });
        terminal.print(`Transferred ${coder.id} → ${receipt.conversationId}`);
        await coderPoll.refresh({ fresh: true });
      } else if (command === '/sessions') { search = arg; await showSessions(); }
      else if (command === '/model') await selectModel(arg);
      else if (command === '/more') { if (page?.nextCursor) await showSessions(page.nextCursor); else terminal.print('No more sessions.'); }
      else if (command === '/history') {
        if (!conversation.id) terminal.print('Current session is new.');
        else {
          const view = await conversation.refresh(signal);
          stopWatch(); terminal.resetConversation?.(); transcript = makeTranscript(); questionSignature = '';
          transcript.snapshot(view); transcript.finish(); watch();
        }
      } else if (command === '/resume') {
        if (!arg) { search = ''; await showSessions(); }
        else {
          const id = /^\d+$/.test(arg) ? page?.items[Number(arg) - 1]?.id : arg;
          if (!id) throw new CliError('Invalid session index. Run /sessions first.');
          const view = await conversation.readSession(id, signal);
          if (signal.aborted) return;
          if (sessionInOtherPane(id)) throw new CliError('This session is already open in the other chat pane.');
          stopWatch();
          conversation.selectSession(id, view);
          const pending = queue.pending; queue = new MessageQueue();
          for (const entry of pending) queue.entries.set(entry.id, entry);
          queuePaused = false; terminal.resetConversation?.(); transcript = makeTranscript(); questionSignature = '';
          terminal.print('Session resumed.'); transcript.snapshot(conversation.view); transcript.finish(); watch();
        }
      } else if (command === '/new') {
        stopWatch(); transcript.finish(); conversation.fresh(); terminal.setSession?.(null); queue = new MessageQueue(); queuePaused = false; terminal.resetConversation?.(); showExecution(null); transcript = makeTranscript(); questionSignature = ''; setBusy(false); terminal.print('Started a new session. Previous sessions remain in history.');
      } else if (command === '/retry') {
        if (busy) throw new CliError('A run is still active. Wait or run /cancel first.');
        if (conversation.failedSubmission) { const ref = await conversation.submit(conversation.failedSubmission, signal); watch(ref.afterSequence || 0); }
        else if (conversation.id) watch();
        else throw new CliError('No session to reconnect.');
      } else if (command === '/answer') {
        const q = conversation.view?.pendingQuestion;
        if (!q) throw new CliError('No pending question.');
        if (arg === 'new' && q.action === 'new_conversation') await send('Start new session', { newConversation: true });
        else if (arg === 'adopt' && q.recovery?.commandExecutionId) await send('Adopt execution', { recoveryDecision: 'adopt_command' });
        else if (arg === 'fail' && q.recovery) await send('Mark failed', { recoveryDecision: 'mark_failed' });
        else throw new CliError('Action not supported for this question. Select an option or type a reply.');
      } else if (command) throw new CliError(`Unknown command ${command}. Run /help for commands.`);
      else {
        await send(line);
      }
    } catch (error) { if (!signal.aborted) { setBusy(isBusy(conversation.view)); warn(error); } }
    finally { operation = false; void deliverQueue(); }
  };
  terminal.onEscape = () => {
    if (withdrawing) return true;
    const entry = queue.latest;
    if (!entry) return false;
    void withdrawQueued(entry);
    return true;
  };
  terminal.onInterrupt = async (explicit = false) => {
    if (!explicit && terminal.rl?.line) { terminal.clearDraft(); return; }
    if (!explicit && Date.now() - lastInterrupt < 1000) { exit(); return; }
    lastInterrupt = Date.now();
    if (stopping) return;
    if (queue.pending.length) { queuePaused = true; queue.cancelPending(); showQueue(); }
    if (busy || isBusy(conversation.view) || conversation.view?.conversationStatus === 'running' || conversation.view?.status === 'waiting_for_input') {
      queuePaused = true; terminal.print('Stopping… (press Ctrl+C again to exit)');
      const submission = sending;
      stopping = (async () => {
        await submission;
        if (signal.aborted) return;
        await conversation.cancel(signal);
        stopWatch(); transcript.snapshot(conversation.view); transcript.finish(); terminal.clearQuestion?.(); setBusy(false); showExecution(conversation.view); terminal.print('Stopped.');
      })().finally(() => { stopping = undefined; });
      try { await stopping; }
      catch (error) { if (!signal.aborted) warn(error); }
    } else if (explicit) terminal.print('No active run; pending queue cleared.');
    else exit();
  };
  terminal.onClose = exit;
  terminal.print('WorkLite · /help commands · /exit quit');
  terminal.setSession?.(conversation.id);
  transcript = makeTranscript();
  if (conversation.view) { terminal.print('Resumed previous session.'); transcript.snapshot(conversation.view); transcript.finish(); }
  terminal.setChatUsage?.(conversation.view?.usage);
  if (queue.latest) showQueue();
  if (conversation.id) watch();
  return () => { unsubscribeCoders(); stopWatch(); return watching; };
}

export async function run(options = {}, { input = process.stdin, output = process.stdout, errorOutput = process.stderr, env = process.env, terminalFactory = (settings) => new ChatTerminal(settings) } = {}) {
  const baseUrl = apiBaseUrl(options.apiUrl, env);
  const client = new ApiClient(baseUrl);
  const store = new SessionStore(baseUrl, env.WORKLITE_CLI_HOME);
  const conversation = new Conversation(client, store, { onWarning: (text) => errorOutput.write(`${text}\n`) });
  const single = Boolean(options.print || options.json || options.noInput || !input.isTTY || !output.isTTY);
  const controller = new AbortController();
  let interrupted = false;
  const onSignal = () => { interrupted = true; controller.abort(new CliError('Operation interrupted.', 130)); };
  const onPipeError = (error) => { if (error.code === 'EPIPE') controller.abort(new CliError('Output pipe closed.', 0)); else controller.abort(error); };
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal); output.on('error', onPipeError);
  let timer;
  if (single) timer = setTimeout(() => controller.abort(new CliError(`Timed out after ${options.timeout ?? 300}s. Task may still be running; use --continue or --resume.`, 124)), (options.timeout ?? 300) * 1000);
  try {
    const prompt = await readPrompt(options, input, controller.signal);
    if (single && !prompt.trim()) throw new CliError('Provide a prompt, e.g. worklite chat -p "Hello", or pipe via stdin.', 2);
    await client.request('/health', { signal: controller.signal });
    await restore(conversation, options, controller.signal);
    const code = single ? await batch(conversation, options, prompt, { output, errorOutput, signal: controller.signal })
      : await interactive(conversation, options, prompt, { input, output, env, signal: controller.signal, terminalFactory });
    if (controller.signal.aborted) throw controller.signal.reason;
    return code;
  } catch (error) {
    const failure = controller.signal.aborted ? controller.signal.reason : readableError(error);
    if (interrupted && conversation.id) {
      try { await conversation.cancel(AbortSignal.timeout(5000)); } catch { /* Do not hang exit on unavailable server. */ }
    }
    if (failure.exitCode === 0) return 0;
    if (options.json) output.write(`${JSON.stringify({ conversationId: conversation.id, status: 'error', text: '', messages: [], pendingQuestion: null, error: failure.message })}\n`);
    errorOutput.write(`Error: ${terminalText(failure.message)}${conversation.id ? `\nSession: ${conversation.id}` : ''}\n`);
    return failure.exitCode || 1;
  } finally {
    clearTimeout(timer); controller.abort(); process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal); output.off('error', onPipeError);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { const options = parseArgs(['chat', ...process.argv.slice(2)]); if (options.help) console.log(HELP); else process.exitCode = await launchChat(options, run); }
  catch (error) { console.error(terminalText(readableError(error).message)); process.exitCode = error.exitCode || 1; }
}
