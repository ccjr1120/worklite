import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { subscriptionInput, toolOutputs, type SubscriptionInput, type SubscriptionUsage } from './request.ts';
import { SubscriptionCliError, type JsonObject } from './rpc.ts';
import { runSubscription } from './runtime.ts';
import { claimSubscription, readSubscriptionProfile, subscriptionProfiles, subscriptionProvider, type SubscriptionProfile } from './store.ts';

type RelayRequest = { model: string; body: JsonObject; headers: Headers; signal: AbortSignal };
type TurnEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool'; id: string; name: string; arguments: string }
  | { type: 'done' }
  | { type: 'error'; error: SubscriptionCliError };

const turns = new Set<Turn>();
const awaitingTool = new Map<string, Turn>();

function scope(headers: Headers): string {
  return ['x-worklite-conversation-id', 'x-worklite-agent-execution-id', 'x-worklite-workflow-run-id',
    'x-worklite-team-run-id', 'x-worklite-node-run-id'].map((key) => headers.get(key) ?? '').join('\0');
}

function exhausted(account: SubscriptionProfile): boolean {
  return account.quota.some(({ remaining, resetsAt }) => remaining <= 0 && resetsAt && Date.parse(resetsAt) > Date.now());
}

function turnSettings({ history: _history, ...settings }: SubscriptionInput): string {
  return JSON.stringify(settings);
}

class Turn {
  readonly controller = new AbortController();
  readonly name: string;
  readonly scope: string;
  readonly run: Promise<void>;
  usage?: SubscriptionUsage;
  busy = false;
  private emitted = false;
  private readonly settings: string;
  private readonly allowedTools: Set<string>;
  private events: TurnEvent[] = [];
  private receive?: (event: TurnEvent) => void;
  private pending = new Map<string, { resolve: (value: string) => void; reject: (error: Error) => void }>();

  constructor(name: string, source: string, input: SubscriptionInput, candidates: SubscriptionProfile[]) {
    this.name = name;
    this.scope = source;
    this.settings = turnSettings(input);
    this.allowedTools = new Set(input.tools.map(({ name }) => name));
    turns.add(this);
    this.run = this.attempt(input, candidates).then(
      () => this.emit({ type: 'done' }),
      (error: unknown) => this.emit({ type: 'error', error: error instanceof SubscriptionCliError ? error : new SubscriptionCliError('The subscription CLI request failed.') }),
    ).finally(() => {
      turns.delete(this);
      for (const [id, pending] of this.pending) {
        awaitingTool.delete(id);
        pending.reject(new Error('The subscription turn has ended.'));
      }
      this.pending.clear();
    });
  }

  private emit(event: TurnEvent) {
    if (event.type === 'text' || event.type === 'tool') this.emitted = true;
    if (this.receive) {
      const deliver = this.receive;
      this.receive = undefined;
      deliver(event);
    } else this.events.push(event);
  }

  next(): Promise<TurnEvent> {
    const event = this.events.shift();
    return event ? Promise.resolve(event) : new Promise((resolve) => { this.receive = resolve; });
  }

  canResume(input: SubscriptionInput): boolean {
    const last = input.history.at(-1);
    return last?.type === 'function_call_output' && typeof last.call_id === 'string' &&
      this.pending.has(last.call_id) && this.settings === turnSettings(input);
  }

  resume(results: ReturnType<typeof toolOutputs>) {
    for (const { id, output } of results) {
      const call = this.pending.get(id);
      if (!call) continue;
      this.pending.delete(id);
      awaitingTool.delete(id);
      call.resolve(output);
    }
  }

  cancel() {
    this.controller.abort(new Error('The WorkLite subscription request was cancelled.'));
    for (const call of this.pending.values()) call.reject(new Error('The WorkLite subscription request was cancelled.'));
  }

  private tool = (name: string, input: JsonObject): Promise<string> => {
    if (!this.allowedTools.has(name) || this.controller.signal.aborted) return Promise.reject(new Error('This tool is unavailable.'));
    const id = `call_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      awaitingTool.set(id, this);
      this.emit({ type: 'tool', id, name, arguments: JSON.stringify(input) });
    });
  };

  private async attempt(input: SubscriptionInput, accounts: SubscriptionProfile[]): Promise<void> {
    const signal = this.controller.signal;
    // Prefer accounts with room. An expired reading is advisory and never discards an account.
    const candidates = [...accounts].sort((a, b) => Number(exhausted(a)) - Number(exhausted(b)));
    let failure: unknown = new SubscriptionCliError('No enabled subscription account can serve this model.', 503);
    while (candidates.length) {
      signal.throwIfAborted();
      let busy = false;
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        const release = claimSubscription(candidate.id);
        if (!release) { busy = true; continue; }
        candidates.splice(i--, 1);
        try {
          const current = await readSubscriptionProfile(candidate.id);
          if (!current?.enabled || !current.models.includes(input.model)) continue;
          await runSubscription(current, input, {
            text: (delta) => { if (delta) this.emit({ type: 'text', delta }); },
            usage: (usage) => { this.usage = usage; },
            tool: this.tool,
          }, signal);
          return;
        } catch (error) {
          signal.throwIfAborted();
          if (this.emitted || !(error instanceof SubscriptionCliError) || error.status === 400) throw error;
          this.usage = undefined;
          failure = error;
        } finally {
          release();
        }
      }
      if (busy && candidates.length) await wait(100, undefined, { signal });
    }
    throw failure;
  }
}

export async function closeSubscriptionTurns(): Promise<void> {
  const active = [...turns];
  for (const turn of active) turn.cancel();
  await Promise.all(active.map(({ run }) => run));
}

function responseUsage(value?: SubscriptionUsage) {
  const { input = 0, output = 0, cached = 0, reasoning = 0 } = value ?? {};
  return { input_tokens: input, output_tokens: output, total_tokens: input + output,
    input_tokens_details: { cached_tokens: cached }, output_tokens_details: { reasoning_tokens: reasoning } };
}

function responseSegment(model: string, turn: Turn, first: TurnEvent, emit?: (name: string, fields: JsonObject) => void) {
  const id = `resp_${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  function response(status: string, output: JsonObject[], error?: Error, usage?: SubscriptionUsage) {
    return { id, object: 'response', created_at: created, model, status, output, error: error ? { code: 'provider_error', message: error.message } : null,
      incomplete_details: null, usage: status === 'completed' ? responseUsage(usage) : null };
  }
  return (async () => {
    let text = '';
    const itemId = `msg_${randomUUID()}`;
    const output: JsonObject[] = [];
    const part = (value: string) => ({ type: 'output_text', text: value, annotations: [] });
    const message = (status: string, content: JsonObject[]) => ({ id: itemId, type: 'message', role: 'assistant', status, content });
    emit?.('response.created', { response: response('in_progress', []) });
    let event = first;
    while (event.type === 'text') {
      if (!text) {
        emit?.('response.output_item.added', { output_index: 0, item: message('in_progress', []) });
        emit?.('response.content_part.added', { output_index: 0, content_index: 0, item_id: itemId, part: part('') });
      }
      text += event.delta;
      emit?.('response.output_text.delta', { output_index: 0, content_index: 0, item_id: itemId, delta: event.delta });
      event = await turn.next();
    }
    if (text) {
      const item = message('completed', [part(text)]);
      output.push(item);
      emit?.('response.output_text.done', { output_index: 0, content_index: 0, item_id: itemId, text });
      emit?.('response.content_part.done', { output_index: 0, content_index: 0, item_id: itemId, part: part(text) });
      emit?.('response.output_item.done', { output_index: 0, item });
    }
    if (event.type === 'error') {
      if (!emit) throw event.error;
      emit('response.failed', { response: response('failed', output, event.error) });
      return response('failed', output, event.error);
    }
    if (event.type === 'tool') {
      const output_index = output.length;
      const item = { id: `fc_${event.id.slice(5)}`, type: 'function_call', call_id: event.id,
        name: event.name, arguments: event.arguments, status: 'completed' };
      emit?.('response.output_item.added', { output_index, item: { ...item, arguments: '', status: 'in_progress' } });
      emit?.('response.function_call_arguments.delta', { output_index, item_id: item.id, delta: event.arguments });
      emit?.('response.function_call_arguments.done', { output_index, item_id: item.id, name: item.name, arguments: event.arguments });
      emit?.('response.output_item.done', { output_index, item });
      output.push(item);
    }
    const result = response('completed', output, undefined, event.type === 'done' ? turn.usage : undefined);
    emit?.('response.completed', { response: result });
    return result;
  })();
}

export async function relaySubscription(request: RelayRequest): Promise<Response> {
  const { model, body, headers, signal } = request;
  const separator = model.indexOf('/');
  const provider = model.slice(0, separator);
  const name = model.slice(separator + 1);
  if (separator < 1 || !subscriptionProvider(provider) || !name) throw new SubscriptionCliError('Unknown CLI subscription model.', 400);
  const input = subscriptionInput(name, body);
  const source = scope(headers);
  const outputs = toolOutputs(input);
  const continuations = [...new Set(outputs.flatMap(({ id }) => {
    const active = awaitingTool.get(id);
    return active ? [active] : [];
  }))];
  if (continuations.length > 1) throw new SubscriptionCliError('Tool results belong to different subscription turns.', 400);
  const continuation = continuations[0];
  if (continuation && (continuation.name !== model || continuation.scope !== source)) {
    throw new SubscriptionCliError('Tool results belong to a different subscription request.', 400);
  }
  if (continuation?.busy) throw new SubscriptionCliError('A response for this subscription turn is already in progress.', 409);
  const resume = continuation?.canResume(input) ?? false;
  let turn: Turn;
  if (resume && continuation) {
    turn = continuation;
  } else {
    if (body.previous_response_id || body.conversation) throw new SubscriptionCliError('Send the conversation items in the request to a CLI subscription.', 400);
    // The caller can update available tools or append a user message between Responses requests.
    if (continuation) {
      continuation.busy = true;
      continuation.cancel();
      await continuation.run;
    }
    const candidates = (await subscriptionProfiles()).filter((profile) => profile.enabled && profile.provider === provider && profile.models.includes(name));
    turn = new Turn(model, source, input, candidates);
  }
  turn.busy = true;
  const abort = () => turn.cancel();
  const finish = () => {
    turn.busy = false;
    signal.removeEventListener('abort', abort);
  };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    if (resume) turn.resume(outputs);
    const first = await turn.next();
    if (first.type === 'error') throw first.error;
    if (body.stream !== true) {
      const result = await responseSegment(model, turn, first);
      finish();
      return Response.json(result);
    }
    const encoder = new TextEncoder();
    let closed = false;
    let sequence = 0;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          await responseSegment(model, turn, first, (type, fields) => {
            if (!closed) controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`));
          });
          if (!closed) controller.close();
        } catch (error) {
          if (!closed) controller.error(error);
        } finally { finish(); }
      },
      cancel() { closed = true; abort(); finish(); },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
  } catch (error) {
    finish();
    throw error;
  }
}
