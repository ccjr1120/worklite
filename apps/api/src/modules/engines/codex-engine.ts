import { Injectable } from '@nestjs/common';
import type { CommandExecutionView } from '@worklite/contracts';
import { gatewayAttributionHeaders } from '@worklite/model-gateway';
import { redactToolInput } from '../../infrastructure/run-recorder';
import { CommandsService, type CommandStdioProcess } from '../commands/commands.service';
import {
  EngineError, isGatewayPublicModel, localGatewayBaseUrl, settleInterruption,
  type Engine, type EngineActivity, type EngineRequest, type EngineToolUse, type PreparedSkills,
} from './engine.types';

// Codex app-server JSON-RPC payloads are not schema-typed; field access is guarded at each use.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CodexJson = any;
type RpcMessage = { id?: number | string; method?: string; params?: Record<string, CodexJson>; result?: CodexJson; error?: { code: number; message: string } };

const LOGIN_SHELL = '/bin/zsh';
const GATEWAY_PROVIDER = 'worklite';
const GATEWAY_KEY_ENV = 'WORKLITE_GATEWAY_API_KEY';

/** Codex App Server: one `codex app-server` process per run, continued through its thread id. */
@Injectable()
export class CodexEngine implements Engine {
  constructor(private readonly commands: CommandsService) {}

  async run(request: EngineRequest, skills: PreparedSkills): Promise<string> {
    request.signal.throwIfAborted();
    const session = new CodexSession(request);
    const gatewayModel = isGatewayPublicModel(request.model);
    const { config, env } = codexConfig(request, gatewayModel);
    let process: CommandStdioProcess | undefined;
    let completed = false;
    let closing = false;
    let cancellation: Promise<void> | undefined;
    const cancel = () => {
      cancellation ??= (async () => {
        if (session.threadId && session.turnId) {
          await settleInterruption(async () => {
            await session.call('turn/interrupt', { threadId: session.threadId, turnId: session.turnId });
            await session.waitForTurnEnd();
          });
        }
        session.fail(request.signal.reason ?? new Error('The Codex run was cancelled.'));
      })();
    };
    try {
      process = await this.commands.openStdioProcess(
        [LOGIN_SHELL, '-ic', 'codex "$@"', '--', ...Object.entries(config).flatMap(([key, value]) => ['-c', `${key}=${tomlValue(value)}`]), 'app-server', '--listen', 'stdio://'],
        request.workingDirectory, env,
        (event) => { if (event.type === 'stdout') session.consume(event.data); },
      );
      session.attach(process);
      const commandId = process.executionId;
      void process.completion.then((execution) => {
        if (!closing) session.fail(exitError('Codex App Server stopped before completing its run.', commandId, execution));
      }, (error) => session.fail(error));
      request.signal.addEventListener('abort', cancel, { once: true });
      if (request.signal.aborted) { cancel(); request.signal.throwIfAborted(); }
      const initialized = await session.call('initialize', {
        clientInfo: { name: 'worklite', title: 'WorkLite', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      });
      requireSupportedVersion(initialized.userAgent);
      await session.notify('initialized', {});
      if (skills) await session.call('skills/extraRoots/set', { extraRoots: [skills.root] });
      const started = await session.call(request.resumeId ? 'thread/resume' : 'thread/start', {
        ...(request.resumeId ? { threadId: request.resumeId } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(gatewayModel ? { modelProvider: GATEWAY_PROVIDER } : {}),
        cwd: request.workingDirectory,
        approvalPolicy: 'never',
        sandbox: request.readOnly ? 'read-only' : 'danger-full-access',
        developerInstructions: request.instructions,
      });
      session.threadId = started.thread.id;
      await request.onSession(started.thread.id);
      await session.emit({ phase: 'session', text: started.thread.id });
      const turn = await session.call('turn/start', {
        threadId: session.threadId,
        input: [{ type: 'text', text: request.input, text_elements: [] }],
      });
      session.turnId = turn.turn.id;
      const output = await session.result();
      request.signal.throwIfAborted();
      closing = true;
      await process.close();
      const execution = await process.completion;
      if (execution.status !== 'succeeded') throw exitError('Codex App Server did not shut down successfully.', commandId, execution);
      completed = true;
      return output;
    } catch (error) {
      request.signal.throwIfAborted();
      throw error;
    } finally {
      request.signal.removeEventListener('abort', cancel);
      await cancellation;
      try {
        if (process && !completed) {
          await this.commands.cancel(process.executionId);
          await process.completion.catch(() => undefined);
        }
      } finally {
        await session.flushEvents();
        session.fail(new Error('The Codex App Server session is closed.'));
      }
    }
  }
}

class CodexSession {
  threadId?: string;
  turnId?: string;
  private transport?: CommandStdioProcess;
  private sequence = 0;
  private buffer = '';
  private text = '';
  private readonly items = new Map<string, Record<string, CodexJson>>();
  private failed?: unknown;
  private readonly pending = new Map<number | string, { method: string; resolve: (result: CodexJson) => void; reject: (error: unknown) => void }>();
  private requestQueue = Promise.resolve();
  private eventQueue = Promise.resolve();
  private lastUsage?: string;
  private readonly finished: Promise<string>;
  private readonly failure: Promise<never>;
  private rejectFailure!: (error: unknown) => void;
  private finish!: (text: string) => void;
  private reject!: (error: unknown) => void;

  constructor(private readonly request: EngineRequest) {
    this.finished = new Promise((resolve, reject) => { this.finish = resolve; this.reject = reject; });
    void this.finished.catch(() => undefined);
    this.failure = new Promise<never>((_resolve, reject) => { this.rejectFailure = reject; });
    void this.failure.catch(() => undefined);
  }

  attach(transport: CommandStdioProcess): void { this.transport = transport; }
  async flushEvents(): Promise<void> { await this.eventQueue; }
  async waitForTurnEnd(): Promise<void> { await this.finished.catch(() => undefined); }

  async call(method: string, params: unknown): Promise<CodexJson> {
    if (this.failed) throw this.failed;
    const id = ++this.sequence;
    const result = new Promise((resolve, reject) => this.pending.set(id, { method, resolve, reject }));
    void result.catch(() => undefined);
    try { await this.send({ id, method, params }); }
    catch (error) { this.fail(error); }
    return result;
  }

  notify(method: string, params: unknown): Promise<void> { return this.send({ method, params }); }

  consume(data: string): void {
    this.buffer += data;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      try { this.receive(JSON.parse(line) as RpcMessage); }
      catch (error) { this.fail(error); }
    }
  }

  fail(error: unknown): void {
    if (this.failed) return;
    this.failed = error;
    this.rejectFailure(error);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.reject(error);
  }

  async result(): Promise<string> {
    const text = await this.finished;
    await Promise.race([this.requestQueue, this.failure]);
    await Promise.race([this.eventQueue, this.failure]);
    if (this.failed) throw this.failed;
    if (!text.trim()) throw new EngineError('Codex App Server returned an empty reply.');
    return text.trim();
  }

  emit(activity: EngineActivity): Promise<void> {
    return Promise.resolve(this.request.onActivity?.(activity));
  }

  private queue(task: () => unknown): void {
    this.eventQueue = this.eventQueue.then(task).then(() => undefined).catch((error) => this.fail(error));
  }

  private receive(message: RpcMessage): void {
    if (message.id !== undefined && !message.method) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new EngineError(`Codex App Server rejected ${pending.method} (${message.error.code}): ${message.error.message}`));
      else {
        if ((pending.method === 'thread/start' || pending.method === 'thread/resume') && typeof message.result?.thread?.id === 'string') this.threadId = message.result.thread.id;
        if (pending.method === 'turn/start' && typeof message.result?.turn?.id === 'string') this.turnId = message.result.turn.id;
        pending.resolve(message.result);
      }
      return;
    }
    if (message.id !== undefined && message.method) {
      this.requestQueue = this.requestQueue.then(() => this.failed ? undefined : this.respond(message)).catch((error) => this.fail(error));
      return;
    }
    const params = message.params ?? {};
    if (this.threadId && params.threadId && params.threadId !== this.threadId) return;
    if (message.method === 'thread/tokenUsage/updated' && params.tokenUsage?.total) {
      const usage = tokenUsage(params.tokenUsage.total);
      const snapshot = JSON.stringify(usage);
      if (usage && snapshot !== this.lastUsage) {
        this.lastUsage = snapshot;
        this.queue(() => this.emit({ phase: 'usage', usage }));
      }
    }
    if (message.method === 'turn/plan/updated' && Array.isArray(params.plan)) {
      const plan = params.plan.flatMap((entry: { step?: unknown; status?: unknown }) => {
        const status = entry.status === 'inProgress' ? 'in_progress' : entry.status;
        return typeof entry.step === 'string' && ['pending', 'in_progress', 'completed'].includes(String(status))
          ? [{ step: entry.step, status: status as 'pending' | 'in_progress' | 'completed' }] : [];
      });
      this.queue(() => this.emit({ phase: 'plan', plan }));
    }
    if (message.method === 'turn/started') this.turnId = params.turn?.id;
    if (message.method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      this.queue(() => this.request.onTextDelta?.(params.delta));
    }
    if (message.method === 'item/started' || message.method === 'item/completed') {
      const item = params.item as Record<string, CodexJson> | undefined;
      if (typeof item?.id === 'string') this.items.set(item.id, item);
      if (message.method === 'item/completed' && item?.type === 'agentMessage' && item.phase !== 'commentary'
        && typeof item.text === 'string' && item.text.trim()) this.text = item.text;
      const completed = message.method === 'item/completed';
      if (item && (completed || item.type !== 'agentMessage')) this.queue(() => this.emit(itemActivity(completed, item)));
    }
    if (message.method === 'turn/completed') {
      if (params.turn?.status === 'completed') this.finish(this.text);
      else this.fail(new EngineError(params.turn?.status === 'interrupted'
        ? 'The Codex turn was interrupted.'
        : `The Codex turn failed: ${params.turn?.error?.message ?? 'No error reason was returned.'}`));
    }
  }

  private async respond(message: RpcMessage): Promise<void> {
    this.request.signal.throwIfAborted();
    const params = message.params ?? {};
    if (message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval') {
      const item = typeof params.itemId === 'string' ? this.items.get(params.itemId) : undefined;
      const use: EngineToolUse = message.method === 'item/commandExecution/requestApproval'
        ? { tool: 'commandExecution', cwd: typeof params.cwd === 'string' ? params.cwd : item?.cwd, command: typeof params.command === 'string' ? params.command : item?.command, paths: [], input: params }
        : { tool: 'fileChange', paths: changedPaths(item?.changes), input: item?.changes ?? params };
      const rejection = await this.request.checkToolUse(use);
      this.request.signal.throwIfAborted();
      await this.send({ id: message.id, result: { decision: rejection ? 'decline' : 'accept' } });
      return;
    }
    if (message.method === 'item/permissions/requestApproval') {
      const rejection = await this.request.checkToolUse({ tool: 'permissions', paths: [], input: params.permissions ?? {} });
      await this.send({ id: message.id, result: { permissions: rejection ? {} : params.permissions ?? {}, scope: 'turn' } });
      return;
    }
    if (message.method === 'item/tool/requestUserInput' && this.request.onQuestion) {
      const answers: Record<string, { answers: string[] }> = {};
      for (const question of (params.questions ?? []) as Array<{ id: string; question: string; options?: Array<{ label: string }> }>) {
        if (typeof question.id !== 'string' || typeof question.question !== 'string') throw new EngineError('Codex returned an invalid user question.');
        const answer = await this.request.onQuestion(question.question, question.options?.map((option) => option.label));
        this.request.signal.throwIfAborted();
        if (answer === undefined) throw new EngineError('The Codex question was cancelled.');
        answers[question.id] = { answers: [answer] };
      }
      await this.send({ id: message.id, result: { answers } });
      return;
    }
    await this.send({ id: message.id, error: { code: -32601, message: 'This request is unavailable in WorkLite.' } });
  }

  private send(message: unknown): Promise<void> {
    if (!this.transport) return Promise.reject(new EngineError('Codex App Server transport is unavailable.'));
    return this.transport.write(`${JSON.stringify(message)}\n`);
  }
}

function itemActivity(completed: boolean, item: Record<string, CodexJson>): EngineActivity {
  const id = typeof item.id === 'string' ? item.id : undefined;
  if (item.type === 'agentMessage') return { phase: 'message', itemId: id, text: typeof item.text === 'string' ? item.text : '' };
  if (item.type === 'reasoning') {
    const text = Array.isArray(item.summary) ? item.summary.filter((part: unknown): part is string => typeof part === 'string').join('\n') : '';
    return { phase: 'reasoning', itemId: id, text };
  }
  const input = item.type === 'commandExecution' ? item.command : item.type === 'fileChange' ? item.changes :
    item.type === 'mcpToolCall' ? redactToolInput(item.tool, item.arguments) : item.arguments;
  const output = item.aggregatedOutput ?? item.result ?? item.contentItems ?? item.error;
  const failed = item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
  return {
    phase: completed ? 'tool-completed' : 'tool-started',
    itemId: id,
    tool: typeof item.type === 'string' ? item.type : undefined,
    summary: itemSummary(item),
    ...(input !== undefined ? { input: typeof input === 'string' ? input : JSON.stringify(input, null, 2) } : {}),
    ...(completed && output !== undefined ? { output: typeof output === 'string' ? output : JSON.stringify(output, null, 2) } : {}),
    ...(completed ? { status: failed ? 'failed' as const : 'completed' as const } : {}),
  };
}

function itemSummary(item: Record<string, CodexJson>): string | undefined {
  if (item.type === 'commandExecution' && typeof item.command === 'string') return item.command;
  if (item.type === 'fileChange') return changedPaths(item.changes).join(', ') || undefined;
  if (item.type === 'mcpToolCall' && typeof item.tool === 'string') return [item.server, item.tool].filter((part) => typeof part === 'string').join(' · ');
  if (item.type === 'webSearch' && typeof item.query === 'string') return item.query;
  return undefined;
}

function changedPaths(changes: unknown): string[] {
  return Array.isArray(changes) ? changes.flatMap((change: { path?: unknown }) => typeof change?.path === 'string' ? [change.path] : []) : [];
}

function tokenUsage(total: Record<string, unknown>): EngineActivity['usage'] {
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const inputTokens = count(total.inputTokens);
  const outputTokens = count(total.outputTokens);
  const totalTokens = count(total.totalTokens) ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
  if (inputTokens === null && outputTokens === null && totalTokens === null) return undefined;
  return { inputTokens, outputTokens, totalTokens };
}

/** Permissions, MCP servers and Gateway provider as per-process `-c` overrides. */
export function codexConfig(request: EngineRequest, gatewayModel: boolean): { config: Record<string, unknown>; env: Record<string, string> } {
  const config: Record<string, unknown> = {
    ...(request.correlation.surface === 'books' ? { web_search: 'live' } : {}),
    approval_policy: 'never',
    sandbox_mode: request.readOnly ? 'read-only' : 'danger-full-access',
  };
  const env: Record<string, string> = {};
  request.mcpServers.forEach((server, index) => {
    const tokenVariable = `WORKLITE_MCP_TOKEN_${index}`;
    if (server.authToken) env[tokenVariable] = server.authToken;
    config[`mcp_servers.${server.key}`] = {
      url: server.endpoint,
      enabled_tools: server.tools,
      ...(server.authToken ? { bearer_token_env_var: tokenVariable } : {}),
    };
  });
  if (gatewayModel) {
    const headers = gatewayAttributionHeaders({ ...request.correlation, executor: 'codex' });
    config.model_provider = GATEWAY_PROVIDER;
    config[`model_providers.${GATEWAY_PROVIDER}`] = {
      name: 'WorkLite Gateway',
      base_url: `${localGatewayBaseUrl()}/v1`,
      wire_api: 'responses',
      env_key: GATEWAY_KEY_ENV,
      http_headers: headers,
    };
    // The Gateway resolves the real Provider credential; Codex only requires the variable to exist.
    env[GATEWAY_KEY_ENV] = 'worklite';
    config['features.apps'] = false;
  }
  return { config, env };
}

function tomlValue(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(', ')}]`;
  return `{ ${Object.entries(value as Record<string, unknown>).map(([key, entry]) => `${JSON.stringify(key)} = ${tomlValue(entry)}`).join(', ')} }`;
}

function exitError(message: string, commandId: string, { exitCode, signal }: CommandExecutionView) {
  const reason = signal ? `signal ${signal}` : `exit code ${exitCode ?? 'unknown'}`;
  return new EngineError(`${message} Check stderr for command ${commandId} (${reason}).`);
}

function requireSupportedVersion(userAgent: unknown): void {
  const match = typeof userAgent === 'string' ? userAgent.match(/\b(\d+)\.(\d+)\.(\d+)\b/) : null;
  if (!match || (Number(match[1]) === 0 && (Number(match[2]) < 157 || (Number(match[2]) === 157 && Number(match[3]) < 1)))) {
    throw new EngineError(`Codex 版本 ${match?.[0] ?? '未知'} 不支持此执行协议；需要 0.157.1 或更高版本。`);
  }
}
