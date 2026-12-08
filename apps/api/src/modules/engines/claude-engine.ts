import { Injectable, Logger } from '@nestjs/common';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { query, type CanUseTool, type McpServerConfig, type PermissionResult, type Query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { gatewayAttributionHeaders } from '@worklite/model-gateway';
import { agentsRoot } from '../agent-packages/agent-packages';
import { McpClientService } from './mcp-client.service';
import {
  EngineError, isGatewayPublicModel, localGatewayBaseUrl, settleInterruption,
  type Engine, type EngineActivity, type EngineRequest, type PreparedSkills,
} from './engine.types';

const FILE_INPUT_KEYS = ['file_path', 'notebook_path'];
const logger = new Logger('ClaudeEngine');

/** Claude CLI through the Agent SDK: one streamed turn per run, continued through its session id. */
@Injectable()
export class ClaudeEngine implements Engine {
  constructor(private readonly mcp: McpClientService) {}

  async run(request: EngineRequest, skills: PreparedSkills): Promise<string> {
    request.signal.throwIfAborted();
    const mcpServers = await this.mcpServers(request);
    const session = new ClaudeSession(request);
    const sdkQuery = query({
      prompt: session.inputStream(),
      options: {
        cwd: request.workingDirectory,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: request.instructions },
        ...(request.model ? { model: request.model } : {}),
        includePartialMessages: true,
        persistSession: true,
        ...(request.resumeId ? { resume: request.resumeId } : {}),
        settingSources: request.readOnly ? [] : ['user', 'project', 'local'],
        ...(request.readOnly ? { tools: [] } : {}),
        settings: { env: settingsEnv(request) },
        env: await isolatedEnvironment(request.model),
        permissionMode: request.readOnly ? 'default' : 'bypassPermissions',
        allowDangerouslySkipPermissions: !request.readOnly,
        canUseTool: session.canUseTool,
        ...(mcpServers.config ? { mcpServers: mcpServers.config } : {}),
        ...(mcpServers.disallowedTools.length ? { disallowedTools: mcpServers.disallowedTools } : {}),
        ...(skills ? { plugins: [{ type: 'local' as const, path: skills.pluginDirectory }] } : {}),
      },
    });
    session.attach(sdkQuery);
    let cancellation: Promise<void> | undefined;
    const cancel = () => { cancellation ??= session.cancel(request.signal.reason ?? new Error('The Claude run was cancelled.')); };
    request.signal.addEventListener('abort', cancel, { once: true });
    try {
      if (request.signal.aborted) { cancel(); request.signal.throwIfAborted(); }
      session.start();
      return await session.result();
    } catch (error) {
      request.signal.throwIfAborted();
      throw error;
    } finally {
      request.signal.removeEventListener('abort', cancel);
      await cancellation;
      await session.close();
    }
  }

  // Claude has no per-server tool allowlist; tools outside it are disallowed by their qualified name.
  private async mcpServers(request: EngineRequest) {
    const config: Record<string, McpServerConfig> = {};
    const disallowedTools: string[] = [];
    for (const server of request.mcpServers) {
      let tools: Array<{ name: string }>;
      try {
        tools = await this.mcp.discover({ endpoint: server.endpoint, ...(server.authToken ? { authToken: server.authToken } : {}) }, request.signal);
      } catch (error) {
        logger.warn(`MCP server ${server.key} could not be discovered: ${error instanceof Error ? error.message : 'unknown error'}`);
        continue;
      }
      config[server.key] = { type: 'http', url: server.endpoint, alwaysLoad: true, ...(server.authToken ? { headers: { Authorization: `Bearer ${server.authToken}` } } : {}) };
      disallowedTools.push(...tools.filter((tool) => !server.tools.includes(tool.name)).map((tool) => `mcp__${server.key}__${tool.name}`));
    }
    return { config: Object.keys(config).length ? config : undefined, disallowedTools };
  }
}

// WorkLite's own Claude configuration directory, apart from the operator's ~/.claude.
function claudeConfigDirectory(): string {
  return join(dirname(agentsRoot()), 'claude');
}

function settingsEnv(request: EngineRequest): Record<string, string> {
  const headers = Object.entries(gatewayAttributionHeaders({ ...request.correlation, executor: 'claude' })).map(([name, value]) => `${name}: ${value}`).join('\n');
  if (!isGatewayPublicModel(request.model)) return { ANTHROPIC_CUSTOM_HEADERS: headers };
  return { ANTHROPIC_BASE_URL: localGatewayBaseUrl(), ANTHROPIC_AUTH_TOKEN: 'worklite', ANTHROPIC_CUSTOM_HEADERS: headers };
}

/** The API's environment without inherited ANTHROPIC_* / CLAUDE_* variables, pointed at WorkLite's config. */
async function isolatedEnvironment(model: string | null): Promise<Record<string, string>> {
  const directory = claudeConfigDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const inherited = Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !/^(ANTHROPIC_|CLAUDE_)/.test(entry[0]));
  let baseUrl = localGatewayBaseUrl();
  if (!isGatewayPublicModel(model)) {
    try {
      const settings = JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8')) as { env?: Record<string, unknown> };
      if (typeof settings.env?.ANTHROPIC_BASE_URL === 'string') baseUrl = settings.env.ANTHROPIC_BASE_URL;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new EngineError(`无法读取 ${join(directory, 'settings.json')}。`);
    }
  }
  return { ...Object.fromEntries(inherited), CLAUDE_CONFIG_DIR: directory, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: 'worklite' };
}

class ClaudeSession {
  private sdkQuery?: Query;
  private text = '';
  private readonly pendingQuestions = new Map<string, (result: PermissionResult) => void>();
  private readonly toolNames = new Map<string, string>();
  private eventQueue = Promise.resolve();
  private failed?: unknown;
  private readonly finished: Promise<string>;
  private finish!: (text: string) => void;
  private reject!: (error: unknown) => void;
  private closing = false;
  private consumption?: Promise<void>;
  private release?: () => void;

  constructor(private readonly request: EngineRequest) {
    this.finished = new Promise((resolve, reject) => { this.finish = resolve; this.reject = reject; });
    void this.finished.catch(() => undefined);
  }

  attach(sdkQuery: Query): void { this.sdkQuery = sdkQuery; }

  // Streamed input keeps the control channel (interrupt, canUseTool) open until close().
  async *inputStream(): AsyncGenerator<SDKUserMessage> {
    yield { type: 'user', message: { role: 'user', content: this.request.input }, parent_tool_use_id: null };
    await new Promise<void>((resolve) => { this.release = resolve; });
  }

  start(): void { this.consumption = this.consume(); }

  private async consume(): Promise<void> {
    try {
      if (!this.sdkQuery) throw new EngineError('Claude session is not attached.');
      for await (const message of this.sdkQuery) {
        if (this.failed) break;
        await this.receive(message);
      }
      if (!this.failed && !this.closing) this.fail(new EngineError('Claude stopped before completing its run.'));
    } catch (error) {
      if (!this.closing) this.fail(error);
    }
  }

  readonly canUseTool: CanUseTool = async (toolName, input, options) => {
    if (this.failed) return { behavior: 'deny', message: 'The Claude session has ended.' };
    if (toolName === 'AskUserQuestion') return this.ask(input, options.requestId);
    const values = input as Record<string, unknown>;
    const rejection = await this.request.checkToolUse({
      tool: toolName,
      command: typeof values.command === 'string' ? values.command : undefined,
      paths: FILE_INPUT_KEYS.flatMap((key) => typeof values[key] === 'string' ? [values[key] as string] : []),
      input,
    });
    this.request.signal.throwIfAborted();
    return rejection ? { behavior: 'deny', message: rejection } : { behavior: 'allow', updatedInput: input };
  };

  private ask(input: Record<string, unknown>, requestId: string): Promise<PermissionResult> {
    const asked = Array.isArray(input.questions) ? input.questions as Array<{ question?: unknown; options?: Array<{ label?: unknown }> }> : [];
    const text = asked.map((item) => item.question).filter((item): item is string => typeof item === 'string' && !!item.trim()).join('\n');
    if (!text || !this.request.onQuestion) return Promise.resolve({ behavior: 'deny', message: 'Questions are not available in this run; decide and continue.' });
    const options = asked.flatMap((item) => Array.isArray(item.options) ? item.options.flatMap((option) => typeof option.label === 'string' ? [option.label] : []) : []);
    return new Promise<PermissionResult>((resolve) => {
      const settle = (result: PermissionResult) => { if (this.pendingQuestions.delete(requestId)) resolve(result); };
      this.pendingQuestions.set(requestId, settle);
      void this.request.onQuestion!(text, options.length ? options : undefined).then((answer) => {
        if (answer === undefined) return settle({ behavior: 'deny', message: 'The question was cancelled.' });
        const answers = Object.fromEntries(asked.flatMap((item) => typeof item.question === 'string' ? [[item.question, answer]] : []));
        settle({ behavior: 'allow', updatedInput: { ...input, answers } });
      }, (error) => {
        settle({ behavior: 'deny', message: 'Answering the question failed.' });
        this.fail(error);
      });
    });
  }

  async cancel(reason: unknown): Promise<void> {
    if (this.failed) return;
    for (const settle of [...this.pendingQuestions.values()]) settle({ behavior: 'deny', message: 'The run was cancelled.' });
    await settleInterruption(async () => {
      await this.sdkQuery?.interrupt();
      await this.finished.catch(() => undefined);
    });
    this.fail(reason);
  }

  async close(): Promise<void> {
    this.closing = true;
    this.release?.();
    this.sdkQuery?.close();
    this.fail(new EngineError('The Claude session is closed.'));
    await this.consumption;
  }

  fail(error: unknown): void {
    if (this.failed) return;
    this.failed = error;
    this.reject(error);
  }

  async result(): Promise<string> {
    let text: string;
    try { text = await this.finished; }
    finally { await this.eventQueue; }
    if (!text.trim()) throw new EngineError('Claude returned an empty reply.');
    return text.trim();
  }

  private queue(activity: EngineActivity): void {
    this.eventQueue = this.eventQueue.then(() => this.request.onActivity?.(activity)).then(() => undefined).catch((error) => this.fail(error));
  }

  private async receive(message: SDKMessage): Promise<void> {
    if (message.type === 'system' && message.subtype === 'init') {
      await this.request.onSession(message.session_id);
      this.queue({ phase: 'session', text: message.session_id });
      return;
    }
    const topLevel = 'parent_tool_use_id' in message ? message.parent_tool_use_id == null : true;
    if (message.type === 'stream_event' && topLevel) {
      const event = message.event;
      if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
        const delta = event.delta.text;
        this.eventQueue = this.eventQueue.then(() => this.request.onTextDelta?.(delta)).then(() => undefined).catch((error) => this.fail(error));
      }
      return;
    }
    if (message.type === 'assistant' && Array.isArray(message.message.content)) {
      for (const [index, block] of message.message.content.entries()) {
        const itemId = `${message.uuid}:${index}`;
        if (block.type === 'text' && topLevel) { this.text = block.text; this.queue({ phase: 'message', itemId, text: block.text }); }
        if (block.type === 'thinking' && topLevel) this.queue({ phase: 'reasoning', itemId, text: block.thinking });
        if (block.type === 'tool_use') {
          this.toolNames.set(block.id, block.name);
          this.queue({ phase: 'tool-started', itemId: block.id, tool: block.name, input: JSON.stringify(block.input, null, 2), summary: toolSummary(block.input) });
        }
      }
      return;
    }
    if (message.type === 'user' && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        const result = block as { type?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown };
        if (result.type !== 'tool_result' || typeof result.tool_use_id !== 'string') continue;
        this.queue({
          phase: 'tool-completed', itemId: result.tool_use_id, tool: this.toolNames.get(result.tool_use_id),
          status: result.is_error ? 'failed' : 'completed',
          ...(result.content !== undefined ? { output: typeof result.content === 'string' ? result.content : JSON.stringify(result.content, null, 2) } : {}),
        });
      }
      return;
    }
    if (message.type === 'result') {
      if (typeof message.usage?.input_tokens === 'number' && typeof message.usage?.output_tokens === 'number') {
        const inputTokens = message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0);
        this.queue({ phase: 'usage', usage: { inputTokens, outputTokens: message.usage.output_tokens, totalTokens: inputTokens + message.usage.output_tokens } });
      }
      if (message.subtype === 'success' && !message.is_error) this.finish(message.result.trim() ? message.result : this.text);
      else {
        const errors = 'errors' in message && Array.isArray(message.errors) && message.errors.length ? `: ${message.errors.join('; ')}` : '';
        this.fail(new EngineError(`The Claude turn failed (${message.subtype})${errors}.`));
      }
    }
  }
}

function toolSummary(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const values = input as Record<string, unknown>;
  const key = ['command', 'file_path', 'notebook_path', 'pattern', 'url', 'query', 'description'].find((candidate) => typeof values[candidate] === 'string' && (values[candidate] as string).trim());
  if (!key) return undefined;
  const value = (values[key] as string).trim().replace(/\s+/g, ' ');
  return value.length > 300 ? `${value.slice(0, 297)}…` : value;
}
