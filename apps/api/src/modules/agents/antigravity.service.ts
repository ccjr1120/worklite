import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { BadRequestException, Injectable } from '@nestjs/common';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { validateModelParameters } from '@worklite/contracts';
import type { AntigravityLaunch } from '@worklite/db';
import { McpClientService } from '../mcp-servers/mcp-client.service';
import { requireAntigravityModel } from './agent-runtime.configuration';
import { openChatRuntimeMcp } from './chat-runtime-mcp';
import {
  EmptyExecutorResultError, type AgentRuntimeAdapter,
  type PreparedProjectExecution, type ProjectExecutorActivity, type ProjectExecutorRequest,
} from './project-executor.types';

const RPC_TIMEOUT_MS = 30_000;
const CANCEL_TIMEOUT_MS = 2_000;
type RecordValue = Record<string, unknown>;
type RpcId = number | string;

export class AntigravityError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}

@Injectable()
export class AntigravityService implements AgentRuntimeAdapter {
  readonly capabilities = { resume: true, steer: false, liveQuestions: false, approvals: true } as const;
  constructor(private readonly mcp: McpClientService) {}

  captureLaunch(model: string | null): AntigravityLaunch {
    requireAntigravityModel(model);
    const installedPath = join(homedir(), '.local', 'bin', 'agy');
    const command = process.env.WORKLITE_AGY_BIN || (existsSync(installedPath) ? installedPath : 'agy');
    return { executor: 'antigravity', commandArguments: [command, 'acp', '--disable-telemetry'], model };
  }

  async execute(request: ProjectExecutorRequest, prepared: PreparedProjectExecution): Promise<string> {
    const { projectDirectory, runtimeSession, signal } = request;
    signal.throwIfAborted();
    const launch = request.launch;
    if (launch.executor !== 'antigravity') throw new AntigravityError('Invalid Antigravity launch configuration.');
    const [command, ...args] = launch.commandArguments;
    if (!command) throw new AntigravityError('The saved Antigravity launch has no executable.');
    const model = request.model ?? launch.model;
    requireAntigravityModel(model);
    const parameters = validateModelParameters(request.modelParameters);
    if (Object.keys(parameters.requestBody ?? {}).length || parameters.serviceTier) {
      throw new BadRequestException('Antigravity supports native model selection and reasoning effort. Request JSON and service tier are unavailable.');
    }
    const bridges: Array<Awaited<ReturnType<typeof openChatRuntimeMcp>>> = [];
    try {
      const mcpServers = [];
      for (const server of prepared.mcpServers) {
        if (!server.allowedTools.length) continue;
        const assigned = await this.mcp.discover(server, signal);
        const tools = assigned.filter(({ name }) => server.allowedTools.includes(name));
        if (!tools.length) continue;
        // ACP accepts HTTP MCP connections, with no per-server tool filter. Expose only the
        // captured allowlist over loopback, including when a managed server changes its tools.
        const declaredToolSummary = new Set(
          tools.filter((tool) => Object.hasOwn(record(tool.inputSchema.properties), 'toolSummary')).map((tool) => tool.name),
        );
        const bridge = await openChatRuntimeMcp({
          definitions: tools.map((tool) => ({
            ...tool,
            description: tool.description ?? '',
            inputSchema: antigravityToolSchema(tool.inputSchema),
          })),
          execute: async (name, input) => {
            const forwarded = declaredToolSummary.has(name) ? input : omitToolSummary(input);
            return CallToolResultSchema.parse(await this.mcp.call(server, name, forwarded, signal));
          },
        }, async () => { throw new Error('Use the assigned WorkLite delivery tool for questions.'); });
        bridges.push(bridge);
        mcpServers.push({
          type: 'http', name: server.key, url: bridge.runtime.endpoint,
          headers: [{ name: 'Authorization', value: `Bearer ${bridge.runtime.authToken}` }],
        });
      }
      const { skillRoot } = prepared;
      const skillPaths = skillRoot
        ? (await readdir(skillRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory())
          .map((entry) => join(skillRoot, entry.name, 'SKILL.md')).sort()
        : [];
      const systemPrompt = [
        prepared.systemPrompt,
        skillPaths.length ? `WorkLite selected these Skills. Read the relevant SKILL.md before using a Skill:\n${skillPaths.join('\n')}` : '',
      ].filter(Boolean).join('\n\n');
      signal.throwIfAborted();
      const connection = new AntigravityConnection(
        spawn(command, [...args, '--add-dir', prepared.directory], { cwd: projectDirectory, stdio: 'pipe' }),
        request,
      );
      try {
        const initialized = await connection.call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'WorkLite', version: '1' } });
        if (initialized.protocolVersion !== 1) throw new AntigravityError('Antigravity requires ACP protocol version 1.');
        const capabilities = record(initialized.agentCapabilities);
        const params = { cwd: projectDirectory, mcpServers, _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } };
        const resumeId = runtimeSession?.resumeId;
        let session: RecordValue;
        if (resumeId) {
          try { session = await connection.call('session/resume', { ...params, sessionId: resumeId }); }
          catch (error) {
            if (!(error instanceof AntigravityError) || error.code !== -32601 || capabilities.loadSession !== true) throw error;
            session = await connection.call('session/load', { ...params, sessionId: resumeId });
          }
          if (session.sessionId !== undefined && session.sessionId !== resumeId) throw new AntigravityError('Antigravity returned a different session ID.');
        } else {
          session = await connection.call('session/new', params);
        }
        const sessionId = resumeId ?? string(session.sessionId);
        if (!sessionId) throw new AntigravityError('Antigravity did not return a session ID. Check agy authentication.');
        connection.sessionId = sessionId;
        await runtimeSession?.onSession(sessionId);
        await request.onEvent?.({ phase: 'antigravity.session_started', sessionId });
        const config = Array.isArray(session.configOptions) ? session.configOptions.map(record) : [];
        if (request.approvalPolicy === 'ask' && config.some((option) => option.id === 'mode' && option.currentValue !== 'default')) {
          await connection.call('session/set_config_option', { sessionId, configId: 'mode', value: 'default' });
        }
        if (model) {
          const modelOptions = config.find((option) => option.id === 'model')?.options;
          if (Array.isArray(modelOptions) && modelOptions.some((option) => record(option).value === model)) {
            await connection.call('session/set_config_option', { sessionId, configId: 'model', value: model });
          } else {
            await connection.call('session/set_model', { sessionId, modelId: model });
          }
        }
        if (parameters.reasoningEffort) {
          await connection.call('session/set_config_option', { sessionId, configId: 'thought_level', value: parameters.reasoningEffort });
        }
        return await connection.prompt(request.input);
      } finally {
        await connection.close();
      }
    } finally {
      await Promise.all(bridges.map((bridge) => bridge.close()));
    }
  }
}

class AntigravityConnection {
  sessionId?: string;
  private readonly pending = new Map<number, { method: string; resolve: (result: RecordValue) => void; reject: (error: unknown) => void }>();
  private readonly closed: Promise<void>;
  private sequence = 0;
  private failure?: Error;
  private updates = Promise.resolve();
  private permissions = Promise.resolve();
  private prompting = false;
  private closing = false;
  private cancelTimer?: ReturnType<typeof setTimeout>;
  private readonly tools = new Map<string, string>();
  private text = '';
  private message = '';
  private thought = '';

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly request: ProjectExecutorRequest) {
    this.closed = new Promise<void>((resolve) => child.once('close', (code, signal) => {
      if (!this.closing) this.fail(new AntigravityError(`Antigravity ACP exited (${signal ?? code}) before completing its task.`));
      resolve();
    }));
    child.once('error', (error: NodeJS.ErrnoException) => this.fail(new AntigravityError(
      error.code === 'ENOENT' ? 'Antigravity CLI (agy) was not found. Install it or set WORKLITE_AGY_BIN.' : `Could not start Antigravity ACP: ${error.message}`,
    )));
    child.stdin.on('error', () => {
      if (!this.closing) this.fail(new AntigravityError('Antigravity ACP input closed unexpectedly.'));
    });
    child.stderr.resume();
    createInterface({ input: child.stdout }).on('line', (line) => this.receive(line));
    request.signal.addEventListener('abort', this.cancel, { once: true });
    if (request.signal.aborted) this.cancel();
  }

  async call(method: string, params: RecordValue, timeout = RPC_TIMEOUT_MS): Promise<RecordValue> {
    if (!this.closing) this.request.signal.throwIfAborted();
    if (this.failure) throw this.failure;
    const id = ++this.sequence;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<RecordValue>((resolve, reject) => {
        this.pending.set(id, { method, resolve, reject });
        if (timeout) timer = setTimeout(() => reject(new AntigravityError(`Antigravity ACP timed out during ${method}.`)), timeout);
        this.send({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  async prompt(input: string): Promise<string> {
    this.prompting = true;
    try {
      const reply = await this.call('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: input }] }, 0);
      await this.updates;
      if (this.failure) throw this.failure;
      await this.flushTextActivity();
      const usage = promptUsage(reply.usage);
      if (usage) await this.activity({ phase: 'antigravity.usage', usage });
      this.request.signal.throwIfAborted();
      if (!['end_turn', 'stop_sequence'].includes(String(reply.stopReason))) {
        throw new AntigravityError(`Antigravity stopped with reason ${String(reply.stopReason)}.`);
      }
      if (!this.text.trim() && !this.request.hasDeliveredResult?.()) throw new EmptyExecutorResultError('Antigravity returned an empty task result.');
      await this.activity({ phase: 'antigravity.completed' });
      return this.text;
    } catch (error) {
      this.request.signal.throwIfAborted();
      throw error;
    } finally {
      this.prompting = false;
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    this.request.signal.removeEventListener('abort', this.cancel);
    clearTimeout(this.cancelTimer);
    if (this.sessionId && !this.failure && !this.request.signal.aborted) {
      await this.call('session/close', { sessionId: this.sessionId }, CANCEL_TIMEOUT_MS).catch(() => undefined);
    }
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill('SIGTERM'), CANCEL_TIMEOUT_MS);
    const kill = setTimeout(() => this.child.kill('SIGKILL'), 2 * CANCEL_TIMEOUT_MS);
    try { await this.closed; }
    finally { clearTimeout(terminate); clearTimeout(kill); }
  }

  private readonly cancel = () => {
    if (this.prompting && this.sessionId && !this.failure) {
      this.send({ method: 'session/cancel', params: { sessionId: this.sessionId } });
      this.cancelTimer = setTimeout(() => this.fail(new AntigravityError('Antigravity did not acknowledge cancellation.')), CANCEL_TIMEOUT_MS);
    } else {
      this.fail(new AntigravityError('Antigravity execution was cancelled.'));
    }
  };

  private send(message: RecordValue): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const pending of this.pending.values()) pending.reject(this.failure);
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    try {
      const message = record(JSON.parse(line));
      const { id, method } = message;
      const params = record(message.params);
      if (typeof method === 'string') {
        if (typeof id === 'string' || typeof id === 'number') {
          this.permissions = this.permissions.then(() => this.handleRequest(id, method, params))
            .catch((error: unknown) => this.fail(error instanceof Error ? error : new AntigravityError('Antigravity ACP callback failed.')));
        } else if (this.prompting && method === 'session/update' && params.sessionId === this.sessionId) {
          // Preserve stream order without blocking RPC replies or permission responses.
          this.updates = this.updates.then(() => {
            if (!this.failure) return this.update(record(params.update));
          }).catch((error: unknown) => this.fail(error instanceof Error ? error : new AntigravityError('Antigravity ACP update failed.')));
        }
      } else if (typeof id === 'number') {
        const pending = this.pending.get(id);
        if (!pending) return;
        if (message.error) {
          const error = record(message.error);
          pending.reject(new AntigravityError(`Antigravity ACP rejected ${pending.method}: ${string(error.message) ?? 'unknown error'}`, number(error.code) ?? undefined));
        } else {
          pending.resolve(record(message.result));
        }
      }
    } catch {
      this.fail(new AntigravityError('Antigravity ACP returned invalid JSON.'));
    }
  }

  private async handleRequest(id: RpcId, method: string, params: RecordValue): Promise<void> {
    if (method !== 'session/request_permission') {
      this.send({ id, error: { code: -32601, message: 'Unsupported ACP client request' } });
      return;
    }
    let optionId: string | undefined;
    const signal = this.request.signal;
    if (this.prompting && params.sessionId === this.sessionId && !signal.aborted) {
      const tool = record(params.toolCall);
      const allowed = this.request.approvalPolicy !== 'ask'
        || await this.request.onApproval?.(string(tool.title) ?? 'Antigravity requests tool permission.');
      const options = Array.isArray(params.options) ? params.options.map(record) : [];
      optionId = string(options.find((option) => option.kind === (allowed ? 'allow_once' : 'reject_once'))?.optionId);
    }
    if (this.closing || this.failure) return;
    this.send({ id, result: { outcome: !signal.aborted && optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
  }

  private async update(update: RecordValue): Promise<void> {
    const content = record(update.content);
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (content.type !== 'text' || typeof content.text !== 'string') return;
        if (this.thought) await this.flushTextActivity();
        this.text += content.text;
        this.message += content.text;
        await this.request.onTextDelta?.(content.text);
        return;
      }
      case 'agent_thought_chunk': {
        if (content.type !== 'text' || typeof content.text !== 'string') return;
        if (this.message) await this.flushTextActivity();
        this.thought += content.text;
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const itemId = string(update.toolCallId);
        if (!itemId) return;
        await this.flushTextActivity();
        const status = update.status === 'completed' || update.status === 'failed' ? update.status : 'running';
        // Text before a tool call is retained as activity. Only text after the final
        // tool call is the reply, which may need to satisfy a structured output contract.
        if (update.sessionUpdate === 'tool_call') this.text = '';
        const itemType = string(update.title) ?? this.tools.get(itemId) ?? string(update.kind) ?? 'tool';
        this.tools.set(itemId, itemType);
        await this.activity({ phase: status === 'running' ? 'antigravity.tool_started' : 'antigravity.tool_completed',
          itemId, itemType, status,
          input: toolDetail(update.rawInput), output: toolDetail(update.rawOutput ?? update.content),
        });
      }
    }
  }

  private async flushTextActivity(): Promise<void> {
    if (this.thought) await this.activity({ phase: 'antigravity.reasoning', text: this.thought });
    if (this.message) await this.activity({ phase: 'antigravity.agent_message', text: this.message });
    this.thought = '';
    this.message = '';
  }

  private async activity(activity: ProjectExecutorActivity): Promise<void> {
    await this.request.onEvent?.({ ...activity, sessionId: this.sessionId });
  }
}

function record(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
}
function string(value: unknown): string | undefined { return typeof value === 'string' && value ? value : undefined; }
function number(value: unknown): number | null { return typeof value === 'number' && Number.isSafeInteger(value) ? value : null; }
function toolDetail(value: unknown): string | undefined {
  if (value == null) return undefined;
  return (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 16_000);
}

function promptUsage(value: unknown): ProjectExecutorActivity['usage'] {
  if (!value || typeof value !== 'object') return undefined;
  const usage = record(value);
  // agy reports uncached input separately, while WorkLite counts cached input in its total.
  const uncachedInput = number(usage.inputTokens);
  const cacheReadTokens = number(usage.cachedReadTokens);
  const cacheCreationTokens = number(usage.cachedWriteTokens);
  return {
    inputTokens: uncachedInput === null ? null : uncachedInput + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0),
    outputTokens: number(usage.outputTokens), totalTokens: number(usage.totalTokens), cacheReadTokens, cacheCreationTokens,
  };
}

/**
 * Antigravity's ACP client (`agy`) injects a required top-level `toolSummary` argument into
 * every MCP tool schema and validates calls before stripping `toolSummary`, without rewriting
 * root `anyOf` / `oneOf` / `allOf` branches that restrict `additionalProperties: false`.
 */
export function antigravityToolSchema(schema: RecordValue): RecordValue {
  return describeDiscriminatedProperties(allowRootToolSummary(schema, true));
}

function describeDiscriminatedProperties(schema: RecordValue): RecordValue {
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined;
  const rootProps = record(schema.properties);
  if (!branches?.length || !Object.keys(rootProps).length) return schema;
  let nextProps: RecordValue | undefined;
  for (const [propName, propRaw] of Object.entries(rootProps)) {
    const prop = record(propRaw);
    if (prop.type !== 'object' || typeof prop.description === 'string' || prop.properties) continue;
    const hints: string[] = [];
    for (const branchRaw of branches) {
      const branchProps = record(record(branchRaw).properties);
      const sub = record(branchProps[propName]);
      if (!Object.keys(sub).length) continue;
      const tagEntry = Object.entries(branchProps).find(([key, value]) => key !== propName && Array.isArray(record(value).enum) && (record(value).enum as unknown[]).length === 1);
      const label = tagEntry ? `${String((record(tagEntry[1]).enum as unknown[])[0])}: ` : '';
      const shape = describeSubschemaKeys(sub);
      if (shape) hints.push(`${label}${shape}`);
    }
    if (hints.length) nextProps = { ...(nextProps ?? rootProps), [propName]: { ...prop, description: `Object shape — ${hints.join('; ')}.` } };
  }
  return nextProps ? { ...schema, properties: nextProps } : schema;
}

function describeSubschemaKeys(sub: RecordValue): string {
  const variants = Array.isArray(sub.anyOf) ? sub.anyOf : Array.isArray(sub.oneOf) ? sub.oneOf : [sub];
  return variants.map((variantRaw) => {
    const variant = record(variantRaw);
    const props = Object.keys(record(variant.properties));
    if (!props.length) return '';
    const req = new Set(Array.isArray(variant.required) ? variant.required.filter((key): key is string => typeof key === 'string') : []);
    return `{${props.map((key) => (req.has(key) ? key : `${key}?`)).join(', ')}}`;
  }).filter(Boolean).join(' | ');
}

function allowRootToolSummary(schema: RecordValue, isRoot: boolean): RecordValue {
  let next: RecordValue | undefined;
  if (!isRoot && schema.additionalProperties === false) {
    const properties = record(schema.properties);
    if (!Object.hasOwn(properties, 'toolSummary')) {
      next = { ...(next ?? schema), properties: { ...properties, toolSummary: { type: 'string' } } };
    }
  }
  for (const keyword of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = schema[keyword];
    if (!Array.isArray(branches)) continue;
    let changed = false;
    const mapped = branches.map((branch) => {
      if (!branch || typeof branch !== 'object' || Array.isArray(branch)) return branch;
      const updated = allowRootToolSummary(branch as RecordValue, false);
      if (updated !== branch) changed = true;
      return updated;
    });
    if (changed) next = { ...(next ?? schema), [keyword]: mapped };
  }
  return next ?? schema;
}

function omitToolSummary(input: RecordValue): RecordValue {
  if (!Object.hasOwn(input, 'toolSummary')) return input;
  const copy = { ...input };
  delete copy.toolSummary;
  return copy;
}
