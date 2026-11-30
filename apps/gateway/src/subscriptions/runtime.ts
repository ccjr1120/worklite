import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGY_DATA_DIR, agyArguments, agyEnvironment, agyExecutable,
  codexAccount, codexArguments, codexEnvironment, codexQuotas, codexToolOverrides, initializeAgy, initializeCodex,
} from './cli.ts';
import { subscriptionMcp } from './mcp.ts';
import { cliTextHistory, extractTurn, messageParts, type SubscriptionInput, type SubscriptionUsage } from './request.ts';
import { deferred, jsonObject, openSubscriptionCli, type JsonObject, SubscriptionCliError } from './rpc.ts';
import { subscriptionDirectory, subscriptionQuota, type SubscriptionProfile } from './store.ts';

export type SubscriptionEvents = {
  text: (delta: string) => void;
  usage: (usage: SubscriptionUsage) => void;
  tool: (name: string, input: JsonObject) => Promise<string>;
};

const TURN_TIMEOUT = 15 * 60_000;

function terminalError(value: unknown): SubscriptionCliError {
  const message = JSON.stringify(value);
  const quota = /quota|rate.limit|usage.limit|too.many.requests/i.test(message ?? '');
  return new SubscriptionCliError(quota ? 'The subscription reached its usage limit.' : 'The subscription CLI did not complete the turn.', quota ? 429 : 502);
}

function partsForCodex(parts: JsonObject[]) {
  return parts.flatMap<JsonObject>((part) => {
    if (part.type === 'input_image' && typeof part.image_url === 'string') return [{ type: 'image', url: part.image_url }];
    if (part.type === 'input_text' && typeof part.text === 'string') return [{ type: 'text', text: part.text, text_elements: [] }];
    throw new SubscriptionCliError('This message content is not supported by the Codex CLI.', 400);
  });
}

function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function codexUsage(value: unknown): SubscriptionUsage | undefined {
  const { inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens } = jsonObject(value);
  const input = integer(inputTokens), output = integer(outputTokens);
  return input === undefined || output === undefined ? undefined
    : { input, output, cached: integer(cachedInputTokens), reasoning: integer(reasoningOutputTokens) };
}

async function codexTurn(account: SubscriptionProfile, input: SubscriptionInput, events: SubscriptionEvents, cwd: string, signal: AbortSignal) {
  const profile = join(subscriptionDirectory(account.id), 'auth');
  if (!account.hostCli) {
    await access(join(profile, 'auth.json')).catch(() => { throw new SubscriptionCliError('Reconnect this Codex subscription in WorkLite.', 503); });
  }
  const notice = deferred<void>();
  void notice.promise.catch(() => undefined);
  let threadId: string | undefined;
  let turnId: string | undefined;
  const rpc = openSubscriptionCli('codex', [
    ...codexArguments(account.hostCli), '--disable', 'shell_tool', '-c', 'web_search="disabled"',
  ], cwd, codexEnvironment(profile, account.hostCli), (method, params) => {
    if (method === 'account/rateLimits/updated') {
      const quota = codexQuotas(params.rateLimits);
      if (quota.length) subscriptionQuota(account.id, quota);
    }
    if (params.threadId !== threadId) return;
    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') events.text(params.delta);
    if (method === 'thread/tokenUsage/updated') {
      const usage = codexUsage(jsonObject(params.tokenUsage).last);
      if (usage) events.usage(usage);
    }
    if (method === 'turn/completed') {
      const turn = jsonObject(params.turn);
      if (turn.status === 'completed') notice.resolve();
      else notice.reject(terminalError(turn.error));
    }
  }, async (method, params) => {
    if (method !== 'item/tool/call' || params.threadId !== threadId || typeof params.tool !== 'string') {
      throw new Error('This subscription request may only use caller-provided tools.');
    }
    const output = await events.tool(params.tool, jsonObject(params.arguments));
    return { success: true, contentItems: [{ type: 'inputText', text: output }] };
  }, notice.reject);
  const abort = () => {
    if (threadId && turnId) rpc.notify('turn/interrupt', { threadId, turnId });
    notice.reject(signal.reason);
    void rpc.close();
  };
  signal.addEventListener('abort', abort, { once: true });
  const deadline = setTimeout(() => notice.reject(new SubscriptionCliError('The Codex turn timed out.', 504)), TURN_TIMEOUT);
  deadline.unref();
  try {
    signal.throwIfAborted();
    await initializeCodex(rpc);
    let config: JsonObject | undefined;
    if (account.hostCli) {
      const current = await codexAccount(rpc, true);
      if (current.identity !== account.identity) {
        throw new SubscriptionCliError('The Codex CLI signed-in account has changed. Reconnect it in WorkLite.', 503);
      }
      config = await codexToolOverrides(rpc, cwd);
    }
    const thread = jsonObject((await rpc.call('thread/start', {
      cwd, model: input.model, modelProvider: 'openai', baseInstructions: '', config,
      developerInstructions: input.instructions, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
      environments: [], allowProviderModelFallback: false,
      dynamicTools: input.tools.map((tool) => ({ type: 'function', ...tool, deferLoading: false })),
    })).thread);
    if (typeof thread.id !== 'string') throw new SubscriptionCliError('Codex did not start a thread.');
    threadId = thread.id;
    const { context, parts } = extractTurn(input);
    if (context.length) await rpc.call('thread/inject_items', { threadId, items: context });
    const started = await rpc.call('turn/start', { threadId, input: partsForCodex(parts), environments: [],
      ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
    });
    const turn = jsonObject(started.turn);
    turnId = typeof turn.id === 'string' ? turn.id : undefined;
    if (turn.status === 'failed') throw terminalError(turn.error);
    await notice.promise;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener('abort', abort);
    await rpc.close();
  }
}

function partsForAgy(parts: JsonObject[]) {
  return parts.flatMap<JsonObject>((part) => {
    if (part.type === 'input_text' && typeof part.text === 'string') return [{ type: 'text', text: part.text }];
    if (part.type === 'input_image' && typeof part.image_url === 'string') {
      const data = /^data:(image\/[a-z0-9+.-]+);base64,([a-z0-9+/=\r\n]+)$/i.exec(part.image_url);
      if (data) return [{ type: 'image', mimeType: data[1], data: data[2] }];
    }
    throw new SubscriptionCliError('Antigravity requires text or inline images.', 400);
  });
}

async function antigravityTurn(account: SubscriptionProfile, input: SubscriptionInput, events: SubscriptionEvents, cwd: string, signal: AbortSignal) {
  const executable = await agyExecutable();
  const profile = join(subscriptionDirectory(account.id), 'auth');
  if (!account.hostCli) {
    await access(join(profile, AGY_DATA_DIR, 'antigravity-oauth-token')).catch(() => { throw new SubscriptionCliError('Reconnect this Antigravity subscription in WorkLite.', 503); });
  }
  const bridge = input.tools.length ? await subscriptionMcp(input.tools, events.tool) : undefined;
  let sessionId: string | undefined;
  const rpc = openSubscriptionCli(executable, [
    ...agyArguments(profile), '--sandbox', '--include-default-customizations=false', ...(bridge ? ['--process-per-session'] : []),
  ], cwd, agyEnvironment(profile, account.hostCli), (method, params) => {
    if (method !== 'session/update' || params.sessionId !== sessionId) return;
    const update = jsonObject(params.update), content = jsonObject(update.content);
    if (update.sessionUpdate === 'agent_message_chunk' && content.type === 'text' && typeof content.text === 'string') events.text(content.text);
  }, async (method, params) => {
    if (method !== 'session/request_permission') throw new Error('Unsupported ACP client request.');
    const tool = jsonObject(params.toolCall);
    // Antigravity supplies the MCP tool identifier in the ACP name field.
    const allowed = sessionId !== undefined && params.sessionId === sessionId && tool.kind === 'other'
      && input.tools.some(({ name }) => tool.name === `mcp_worklite_${name}`);
    const options = Array.isArray(params.options) ? params.options.map(jsonObject) : [];
    const optionId = options.find((option) => option.kind === (allowed ? 'allow_once' : 'reject_once'))?.optionId;
    return { outcome: typeof optionId === 'string' ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
  }, () => undefined);
  const abort = () => {
    if (sessionId) rpc.notify('session/cancel', { sessionId });
    void rpc.close();
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    await initializeAgy(rpc);
    const session = await rpc.call('session/new', {
      cwd, mcpServers: bridge ? [bridge.config] : [],
      _meta: { antigravity: { systemPrompt: { append: input.instructions }, ...(bridge ? { eagerMcpServers: [bridge.config.name] } : {}) } },
    });
    if (typeof session.sessionId !== 'string') throw new SubscriptionCliError('Antigravity did not start an ACP session.');
    sessionId = session.sessionId;
    const options = Array.isArray(session.configOptions) ? session.configOptions.map(jsonObject) : [];
    const model = options.find((option) => option.id === 'model' || option.category === 'model');
    if (model && typeof model.id === 'string') {
      if (model.currentValue !== input.model) await rpc.call('session/set_config_option', { sessionId, configId: model.id, value: input.model });
    } else {
      await rpc.call('session/set_model', { sessionId, modelId: input.model });
    }
    if (input.effort) await rpc.call('session/set_config_option', { sessionId, configId: 'thought_level', value: input.effort });
    const { context, parts } = extractTurn(input);
    const prefix = cliTextHistory(context);
    const priorImages = context.filter((item) => item.type === 'message').flatMap((item) => messageParts(item.content).filter((part) => part.type === 'input_image'));
    const prompt = [...(prefix ? [{ type: 'text', text: prefix }] : []), ...partsForAgy(priorImages), ...partsForAgy(parts)];
    const result = await rpc.call('session/prompt', { sessionId, prompt }, TURN_TIMEOUT);
    if (!['end_turn', 'stop_sequence'].includes(String(result.stopReason))) throw terminalError(result);
    const usage = jsonObject(result.usage);
    const inputTokens = integer(usage.inputTokens), outputTokens = integer(usage.outputTokens);
    if (inputTokens !== undefined && outputTokens !== undefined) events.usage({ input: inputTokens, output: outputTokens });
  } finally {
    signal.removeEventListener('abort', abort);
    if (sessionId && !signal.aborted) await rpc.call('session/close', { sessionId }, 2_000).catch(() => undefined);
    await rpc.close();
    await bridge?.close();
  }
}

export async function runSubscription(account: SubscriptionProfile, input: SubscriptionInput, events: SubscriptionEvents, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), 'worklite-subscription-turn-'));
  try {
    if (account.provider === 'codex') await codexTurn(account, input, events, cwd, signal);
    else await antigravityTurn(account, input, events, cwd, signal);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
