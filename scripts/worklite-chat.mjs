#!/usr/bin/env node
import { formatCoders, pollCoderDetail, pollCoders } from './cli/coders.mjs';
import { pathToFileURL } from 'node:url';
import { addAbortSignal } from 'node:stream';
import { ApiClient, CHAT_AGENT_ID, SessionStore, apiBaseUrl, readableError } from './cli/client.mjs';
import { MessageQueue } from './cli/message-queue.mjs';
import { Conversation, Transcript, isBusy } from './cli/conversation.mjs';
import { ChatTerminal, COMMANDS, terminalText } from './cli/terminal.mjs';
import { launchChat, RELOAD_EXIT_CODE } from './cli/launch.mjs';
import { CliError, HELP, parseArgs } from './cli/options.mjs';

const stateLabel = (view) => ({ running: '正在回复', waiting_for_input: '等待回答', completed: '已完成', failed: '失败', cancelled: '已停止' })[view?.status] || '新会话';
const chatAgentPath = `/agents/${CHAT_AGENT_ID}`;

export async function readPrompt(options, input = process.stdin, signal) {
  let piped = '';
  const chunks = [];
  if (!input.isTTY) {
    if (signal) addAbortSignal(signal, input);
    let bytes = 0;
    for await (const chunk of input) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) throw new CliError('stdin 超过 1 MiB，请缩小输入内容。', 2);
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
    if (options.continue) throw new CliError('没有可恢复的 CLI 会话。请先用 --new 发送消息。');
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
  return items.length ? items.map((item, index) => `${index + 1}. ${item.id}  ${terminalText(item.title).replace(/\s+/g, ' ').slice(0, 100)}`).join('\n') : '没有会话。';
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
  if (view.status === 'failed') { if (!options.json) errorOutput.write(`失败：${terminalText(view.error || '执行失败')}\n`); return 1; }
  if (view.status === 'cancelled') return 130;
  if (pendingQuestion || view.status === 'waiting_for_input') {
    errorOutput.write(`等待回答。使用 worklite chat --resume ${conversation.id} 继续。\n`);
    return 3;
  }
  return 0;
}

async function interactive(conversation, options, prompt, { input, output, env, signal, terminalFactory }) {
  const terminal = await terminalFactory({ input, output, env, plain: options.plain, noColor: options.noColor });
  if (signal.aborted) { terminal.close(); await terminal.whenClosed; throw signal.reason; }
  let watchController, watching, transcript, generation = 0, busy = false, operation = false, exiting = false, questionSignature = '', lastInterrupt = 0, sending = false, cancelRequested = false;
  let coders = [], coderSelection = [];
  let modelChoices = [], modelInfoUpdated = false;
  let page, search = '', queue = new MessageQueue(), delivering = false, queuePaused = false;
  let finish, exitCode = 0;
  const done = new Promise((resolve) => { finish = resolve; });
  const warn = (error) => terminal.print(`错误：${readableError(error).message}`);
  terminal.onPasteImage = async ({ bytes, mimeType }) => {
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[mimeType];
    const query = new URLSearchParams({ fileName: `clipboard-${Date.now()}.${extension}` });
    if (conversation.id) query.set('conversationId', conversation.id);
    return conversation.client.request(`/chat/attachments?${query}`, { method: 'POST', body: bytes, headers: { 'Content-Type': mimeType }, signal });
  };
  conversation.onWarning = (text) => terminal.print(text);
  const setBusy = (value, generating = value) => { busy = value; terminal.setBusy(generating); };
  const showQueue = () => terminal.setQueue?.(queue.rows());
  const showExecution = (view) => {
    if (!terminal.setCoders) terminal.setExecution?.(view); queue.reconcile(view); showQueue();
  };
  const makeTranscript = () => new Transcript({ onText: (text, message, streaming) => terminal.updateMessage ? terminal.updateMessage(message, { streaming }) : terminal.chunk(text), onBoundary: () => terminal.finish(), onUser: (text) => terminal.print(`> ${text}`) });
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
      terminal.print((optionsShown ? '' : q.options.map((option, i) => `  ${i + 1}. ${option}`).join('\n') + '\n') + '输入序号或直接回答。');
    }
    if (q.action === 'new_conversation') terminal.print('输入 /answer new 开始新会话。');
    if (q.recovery) terminal.print(`恢复操作：${q.recovery.commandExecutionId ? '/answer adopt（接管） 或 ' : ''}/answer fail（标记失败）。`);
  };
  const watch = (afterSequence = conversation.sequence) => {
    stopWatch();
    const current = generation;
    watchController = new AbortController();
    const watchSignal = AbortSignal.any([signal, watchController.signal]);
    setBusy(isBusy(conversation.view) || !conversation.view);
    watching = conversation.observe(transcript, { signal: watchSignal, afterSequence, observeWhileWaiting: true,
      onState: (view) => { if (current === generation) { setBusy(isBusy(view), isBusy(view) && view.phase === 'model'); showExecution(view); showQuestion(); void deliverQueue(); } },
      onActivity: (activity) => {
        if (current !== generation) return;
        if (activity.phase === 'model_start') terminal.setBusy(isBusy(conversation.view));
        else if (['model_end', 'tool_start', 'run_end'].includes(activity.phase)) terminal.setBusy(false);
      },
      onReconnect: (attempt, ms) => { if (current === generation) terminal.print(`连接中断，${ms / 1000} 秒后重连（${attempt}/5）…`); },
    }).then((view) => {
      if (current !== generation || exiting) return;
      setBusy(false); showQuestion();
      if (view.status === 'failed') terminal.print(`失败：${view.error || '执行失败'}。可输入新消息继续。`);
      if (view.status === 'cancelled') terminal.print('已停止。');
    }).catch((error) => {
      if (watchSignal.aborted || current !== generation || exiting) return;
      transcript.finish(); setBusy(false); warn(error);
    });
  };
  const detailPoll = terminal.setCoderDetail ? pollCoderDetail(conversation.client,
    (id, detail, kind) => terminal.setCoderDetail(id, detail, kind),
    { signal, onError: (id) => terminal.setCoderDetailError?.(id) }) : null;
  terminal.onAgentSelect = (coder) => detailPoll?.select(coder);
  const coderPoll = pollCoders(conversation.client, (items) => { coders = items; terminal.setCoders?.(items); }, { signal });
  const exit = () => { if (exiting) return; exiting = true; coderPoll.stop(); detailPoll?.stop(); stopWatch(); terminal.close(); finish(); };
  const send = async (text, extra) => {
    queuePaused = false; setBusy(true); questionSignature = '';
    sending = true; cancelRequested = false;
    let reference;
    try { reference = await conversation.send(text, signal, extra); }
    finally { sending = false; }
    if (cancelRequested) {
      await conversation.cancel(signal); stopWatch(); transcript.finish(); terminal.clearQuestion?.(); setBusy(false); showExecution(conversation.view); terminal.print('已停止。'); return;
    }
    watch(reference.afterSequence || 0);
  };
  // Serialize only transport, not user input. The server queue owns actual consumption.
  const deliverQueue = async () => {
    if (delivering || operation || sending || exiting || queuePaused || !conversation.id) return;
    if (!['running', 'completed'].includes(conversation.view?.status) || conversation.view?.pendingQuestion) return;
    delivering = true;
    const currentQueue = queue, id = conversation.id;
    try {
      for (const entry of currentQueue.pending) {
        if (exiting || queuePaused || queue !== currentQueue || conversation.id !== id) break;
        try {
          const view = await conversation.queue(entry, signal);
          if (queue !== currentQueue || exiting || conversation.id !== id) break;
          if (queuePaused) { queue.reconcile(await conversation.refresh(signal)); showQueue(); break; }
          // A live snapshot may have already confirmed consumption before this HTTP receipt.
          if (entry.status === 'queued') { entry.status = 'delivered'; entry.error = undefined; }
          queue.reconcile(view); showQueue();
          // Reconcile canonical state and reconnect even when the previous observer settled.
          watch();
        } catch (error) {
          if (signal.aborted || exiting || queue !== currentQueue) break;
          // Reconcile uncertain acceptance before offering an idempotent retry.
          try { queue.reconcile(await conversation.refresh(signal)); } catch { /* Keep the receipt and its stable ID. */ }
          if (queuePaused) { showQueue(); break; }
          if (queue.entries.get(entry.id)?.status !== 'queued') { showQueue(); watch(); continue; }
          entry.error = readableError(error).message; queuePaused = true; showQueue(); break;
        }
      }
    } finally { delivering = false; if (queue.pending.length && !queuePaused) void deliverQueue(); }
  };
  const showSessions = async (cursor) => {
    page = await listSessions(conversation.client, { search, cursor, signal });
    // Numbered selection and rendered rows use the same filtered list.
    page = { ...page, items: page.items.filter((item) => item.executionId) };
    if (terminal.showSessions) { terminal.showSessions(page, { onSelect: (id) => terminal.onLine(`/resume ${id}`), onMore: page.nextCursor ? () => terminal.onLine('/more') : undefined }); return; }
    terminal.print(formatSessions(page));
    terminal.print(`用 /resume <序号或ID> 恢复；其他渠道会话可查看，发送时受渠道限制。${page.nextCursor ? ' /more 下一页。' : ''}`);
  };
  const selectModel = async (arg) => {
    const [agent, providers] = await Promise.all([
      conversation.client.request(chatAgentPath, { signal }),
      conversation.client.request('/portkey-gateway/providers', { signal }),
    ]);
    if (exiting) return;
    const choices = providers.filter((provider) => provider.status === 'connected').flatMap((provider) =>
      provider.models.map((model) => ({
        providerId: provider.id, model, label: `${provider.name}/${model}`,
        current: provider.id === agent.providerId && model === agent.model,
      })));
    modelInfoUpdated = true;
    terminal.setModelInfo?.(agent);
    if (!choices.length) throw new CliError('没有可用模型。请在模型提供商页面配置模型。');
    if (!arg) {
      modelChoices = choices;
      if (terminal.showModels) {
        terminal.showModels(choices, (label) => terminal.onLine(`/model ${label}`));
      } else {
        terminal.print(choices.map(({ label, current }, index) => `${index + 1}. ${label}${current ? '（当前）' : ''}`).join('\n'));
        terminal.print('用 /model <序号或提供商/模型> 切换。');
      }
      return;
    }
    const choice = /^\d+$/.test(arg)
      ? choices.find(({ label }) => label === modelChoices[Number(arg) - 1]?.label)
      : choices.find(({ label }) => label === arg);
    if (!choice) throw new CliError('未找到该模型。输入 /model 查看可用模型。');
    if (choice.current) { terminal.print(`当前 Chat 模型为 ${choice.label}。`); return; }
    const saved = await conversation.client.request(chatAgentPath, {
      method: 'PATCH', signal,
      body: JSON.stringify({ providerId: choice.providerId, model: choice.model, modelParameters: {}, expectedConfigurationRevision: agent.chatConfiguration?.revision }),
    });
    if (exiting) return;
    terminal.setModelInfo?.(saved);
    terminal.print(`Chat 模型已切换为 ${choice.label}，下一轮生效。`);
  };
  terminal.onLine = async (line) => {
    const text = line.trim();
    if (!text || exiting) return;
    const match = /^(\/\S+)(?:\s+([\s\S]*))?$/.exec(text);
    const command = match?.[1], arg = match?.[2] || '';
    if (command === '/reload') { exitCode = RELOAD_EXIT_CODE; exit(); return; }
    if (command === '/exit' || command === '/quit' || text === 'exit' || text === 'quit') { exit(); return; }
    if (command === '/cancel') { terminal.onInterrupt(true); return; }
    if (command === '/help') { terminal.print(Object.entries(COMMANDS).map(([key, value]) => `${key.padEnd(12)} ${value}`).join('\n') + '\n\nEnter 发送 · Ctrl+J / 反斜杠+Enter 换行 · Tab 补全 · ↑↓ 历史\nF1 帮助 · 有选区时 Ctrl/Cmd+C 复制（TUI）；无选区时 Ctrl+C 清空草稿、停止或退出 · Ctrl+D 退出\nTUI 本机 Ctrl+V 粘贴图片（PNG/JPEG/GIF/WebP，最大 10 MB），上传后插入草稿，Enter 发送。\n多行粘贴保持为一条消息；历史输入仅保存在当前进程内。'); return; }
    if (command === '/clear') { terminal.clear(); showExecution(conversation.view); return; }
    if (command === '/status') { terminal.print(`${stateLabel(conversation.view)}${conversation.id ? ` · ${conversation.id}` : ''}`); return; }
    if (!command && (operation || sending || busy || isBusy(conversation.view) || queue.pending.length && !conversation.view?.pendingQuestion)) {
      queue.enqueue(line); showQueue(); void deliverQueue(); return;
    }
    if (command === '/retry' && queue.pending.length && !conversation.failedSubmission) {
      if (conversation.view?.pendingQuestion) { terminal.print('队列等待当前问题的回答。'); return; }
      if (['failed', 'cancelled'].includes(conversation.view?.status)) { terminal.print('队列已暂停。可用 /cancel 清除排队消息，再输入消息继续会话。'); return; }
      queuePaused = false; await deliverQueue(); return;
    }
    if (operation || delivering && command) { terminal.print('正在处理上一条命令，请稍候。'); return; }
    if (['/new', '/resume'].includes(command) && queue.pending.length) {
      terminal.print('仍有未投递消息，请先 /retry 重试，或 /cancel 清除队列后切换会话。'); return;
    }
    operation = true;
    try {
      if (command === '/coders') {
        const items = await coderPoll.refresh();
        if (!items) throw new CliError('无法获取 coder 列表。');
        coderSelection = [...items]; terminal.print(formatCoders(coderSelection));
      } else if (command === '/transfer') {
        if (sending) throw new CliError('正在提交消息，请稍后转交。');
        const [selector, target, ...extra] = arg.trim().split(/\s+/);
        if (!selector || !target || extra.length) throw new CliError('用法：/transfer <coder序号或ID> <会话ID|here>；/coders 查看 coder，/sessions 查看目标会话。');
        const coder = /^\d+$/.test(selector) ? coderSelection[Number(selector) - 1] : coders.find((item) => item.id === selector);
        if (!coder) throw new CliError('未找到 coder，请先 /coders 刷新列表。');
        let conversationId = target === 'here' ? conversation.id : target;
        if (!conversationId && target === 'here') {
          const created = await conversation.client.request('/chat/conversations', { method: 'POST', signal });
          conversationId = created.id;
          await conversation.load(conversationId, signal); watch();
        }
        const receipt = await conversation.client.request(`/chat/coders/${encodeURIComponent(coder.id)}/transfer`, { method: 'POST', signal,
          body: JSON.stringify({ kind: coder.kind, conversationId, expectedConversationId: coder.conversationId }) });
        terminal.print(`已转交 ${coder.id} → ${receipt.conversationId}`);
        await coderPoll.refresh({ fresh: true });
      } else if (command === '/sessions') { search = arg; await showSessions(); }
      else if (command === '/model') await selectModel(arg);
      else if (command === '/more') { if (page?.nextCursor) await showSessions(page.nextCursor); else terminal.print('没有下一页。'); }
      else if (command === '/history') {
        if (!conversation.id) terminal.print('当前是新会话。');
        else {
          const view = await conversation.refresh(signal);
          stopWatch(); terminal.resetConversation?.(); transcript = makeTranscript(); questionSignature = '';
          transcript.snapshot(view, { showUsers: true }); transcript.finish(); watch();
        }
      } else if (command === '/resume') {
        if (!arg) { search = ''; await showSessions(); }
        else {
          const id = /^\d+$/.test(arg) ? page?.items[Number(arg) - 1]?.id : arg;
          if (!id) throw new CliError('无效的会话序号。请先输入 /sessions。');
          stopWatch();
          await conversation.load(id, signal);
          const pending = queue.pending; queue = new MessageQueue();
          for (const entry of pending) queue.entries.set(entry.id, entry);
          queuePaused = false; terminal.resetConversation?.(); transcript = makeTranscript(); questionSignature = '';
          terminal.print('已恢复会话。'); transcript.snapshot(conversation.view, { showUsers: true }); transcript.finish(); watch();
        }
      } else if (command === '/new') {
        stopWatch(); transcript.finish(); conversation.fresh(); queue = new MessageQueue(); queuePaused = false; terminal.resetConversation?.(); showExecution(null); transcript = makeTranscript(); questionSignature = ''; setBusy(false); terminal.print('已开始新会话。旧会话保留在历史中。');
      } else if (command === '/retry') {
        if (busy) throw new CliError('当前仍在执行，请先等待或 /cancel。');
        if (conversation.failedSubmission) { const ref = await conversation.submit(conversation.failedSubmission, signal); watch(ref.afterSequence || 0); }
        else if (conversation.id) watch();
        else throw new CliError('没有可重连的会话。');
      } else if (command === '/answer') {
        const q = conversation.view?.pendingQuestion;
        if (!q) throw new CliError('当前没有待回答的问题。');
        if (arg === 'new' && q.action === 'new_conversation') await send('开始新会话', { newConversation: true });
        else if (arg === 'adopt' && q.recovery?.commandExecutionId) await send('接管执行', { recoveryDecision: 'adopt_command' });
        else if (arg === 'fail' && q.recovery) await send('标记失败', { recoveryDecision: 'mark_failed' });
        else throw new CliError('该问题不支持此操作。请按问题提示选择，或直接输入回答。');
      } else if (command) throw new CliError(`未知命令 ${command}。输入 /help 查看命令。`);
      else {
        await send(line);
      }
    } catch (error) { if (!signal.aborted && !exiting) { setBusy(isBusy(conversation.view)); warn(error); } }
    finally { operation = false; void deliverQueue(); }
  };
  terminal.onInterrupt = async (explicit = false) => {
    if (!explicit && terminal.rl?.line) { terminal.clearDraft(); return; }
    if (!explicit && Date.now() - lastInterrupt < 1000) { exit(); return; }
    lastInterrupt = Date.now();
    if (queue.pending.length) { queuePaused = true; queue.cancelPending(); showQueue(); }
    if (busy || isBusy(conversation.view) || conversation.view?.conversationStatus === 'running' || conversation.view?.status === 'waiting_for_input') {
      queuePaused = true; terminal.print('正在停止…（再次 Ctrl+C 退出）');
      if (sending) { cancelRequested = true; return; }
      try { await conversation.cancel(signal); stopWatch(); transcript.finish(); terminal.clearQuestion?.(); setBusy(false); showExecution(conversation.view); terminal.print('已停止。'); }
      catch (error) { if (!exiting) warn(error); }
    } else if (explicit) terminal.print('没有正在执行的任务；未投递队列已清除。');
    else exit();
  };
  terminal.onClose = exit;
  const abort = () => exit();
  signal.addEventListener('abort', abort, { once: true });
  try {
    terminal.print('WorkLite · /help 查看命令 · /exit 退出');
    transcript = makeTranscript();
    if (conversation.view) { terminal.print('已恢复上次会话。'); transcript.snapshot(conversation.view, { showUsers: true }); transcript.finish(); }
    terminal.start();
    if (terminal.setModelInfo) {
      void conversation.client.request(chatAgentPath, { signal, timeout: 5000 })
        .then((agent) => { if (!modelInfoUpdated && !exiting) terminal.setModelInfo(agent); }).catch(() => {});
    }
    if (conversation.id) watch();
    if (prompt) { terminal.print(`> ${prompt}`); await terminal.onLine(prompt); }
    await done;
  } finally { signal.removeEventListener('abort', abort); exit(); await watching; await terminal.whenClosed; }
  return exitCode;
}

export async function run(options = {}, { input = process.stdin, output = process.stdout, errorOutput = process.stderr, env = process.env, terminalFactory = (settings) => new ChatTerminal(settings) } = {}) {
  const baseUrl = apiBaseUrl(options.apiUrl, env);
  const client = new ApiClient(baseUrl);
  const store = new SessionStore(baseUrl, env.WORKLITE_CLI_HOME, !options.apiUrl && !env.WORKLITE_API_URL);
  const conversation = new Conversation(client, store, { onWarning: (text) => errorOutput.write(`${text}\n`) });
  const single = Boolean(options.print || options.json || options.noInput || !input.isTTY || !output.isTTY);
  const controller = new AbortController();
  let interrupted = false;
  const onSignal = () => { interrupted = true; controller.abort(new CliError('操作已中断。', 130)); };
  const onPipeError = (error) => { if (error.code === 'EPIPE') controller.abort(new CliError('输出管道已关闭。', 0)); else controller.abort(error); };
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal); output.on('error', onPipeError);
  let timer;
  if (single) timer = setTimeout(() => controller.abort(new CliError(`等待超过 ${options.timeout ?? 300} 秒。任务可能仍在运行，可用 --continue 或 --resume 恢复。`, 124)), (options.timeout ?? 300) * 1000);
  try {
    const prompt = await readPrompt(options, input, controller.signal);
    if (single && !prompt.trim()) throw new CliError('请提供消息，例如 worklite chat -p "你好"，或通过 stdin 输入。', 2);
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
    errorOutput.write(`错误：${terminalText(failure.message)}${conversation.id ? `\n会话：${conversation.id}` : ''}\n`);
    return failure.exitCode || 1;
  } finally {
    clearTimeout(timer); controller.abort(); process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal); output.off('error', onPipeError);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { const options = parseArgs(['chat', ...process.argv.slice(2)]); if (options.help) console.log(HELP); else process.exitCode = await launchChat(options, run); }
  catch (error) { console.error(terminalText(readableError(error).message)); process.exitCode = error.exitCode || 1; }
}
