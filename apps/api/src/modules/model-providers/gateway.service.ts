import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { resolve } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { BadRequestException, NotFoundException, Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { CreateModelProviderRequest, DiscoverModelProviderRequest, DiscoverModelProviderResult, GatewayAttributionFilters, GatewayRequestLogDetail, GatewayRequestLogList, GatewayRequestLogQuery, ModelProviderProtocol, ModelProviderTestResult, ModelProviderView, GatewayModelList, GatewayStats, GatewayStatsQuery, GatewayStatus, GatewayView, SystemOneTestInput, TestModelProviderRequest, UpdateModelProviderModelsRequest, UpdateModelProviderModelsResult, UpdateModelProviderRequest } from '@worklite/contracts';
import { type ModelCandidate } from '@worklite/model-gateway';

const GATEWAY_PORT = Number(process.env.WORKLITE_GATEWAY_PORT ?? 23392);

// Attribution filters are named identically on statistics and request details so a
// reader can carry one question between the permanent and the 12-hour store.
function appendAttributionFilters(search: URLSearchParams, filters: GatewayAttributionFilters): void {
  const entries: Array<[string, string | undefined]> = [
    ['surface', filters.surface],
    ['conversationId', filters.conversationId],
    ['executor', filters.executor],
  ];
  for (const [name, value] of entries) {
    const trimmed = value?.trim();
    if (trimmed) search.set(name, trimmed);
  }
}

const gatewayRequire = createRequire(__filename);
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'content-length',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

type GatewayProxyOperation = 'models' | 'chat/completions' | 'responses' | 'responses/compact' | 'messages' | 'images/generations' | 'systemone';

function forwardedHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) => {
      if (value === undefined || HOP_BY_HOP_HEADERS.has(name) || name === 'authorization') return [];
      return [[name, Array.isArray(value) ? value.join(', ') : value]];
    }),
  );
}

function responseHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) => {
      if (value === undefined || HOP_BY_HOP_HEADERS.has(name)) return [];
      return [[name, Array.isArray(value) ? value.join(', ') : value]];
    }),
  );
}

function protocolOperation(protocol: ModelProviderProtocol): 'chat/completions' | 'responses' | 'messages' | 'systemone' {
  if (protocol === 'typesafe/systemone') return 'systemone';
  if (protocol === 'anthropic/messages') return 'messages';
  if (protocol === 'cli/responses' || protocol === 'openai/responses') return 'responses';
  if (protocol === 'openai/chat') return 'chat/completions';
  throw new BadRequestException('Unsupported model provider protocol.');
}

function discoveryConfig(input: DiscoverModelProviderRequest) {
  const protocol = input.protocol;
  if (protocol !== 'openai/chat' && protocol !== 'openai/responses' && protocol !== 'anthropic/messages' ) throw new BadRequestException('Unsupported model provider protocol.');
  const apiKey = input.apiKey?.trim() ?? '';
  if (!apiKey) throw new BadRequestException('An API key is required to fetch models.');
  const baseURL = input.baseURL?.trim();
  if (!baseURL) throw new BadRequestException('Base URL is required to fetch models.');
  if (input.headers !== undefined && (input.headers === null || typeof input.headers !== 'object' || Array.isArray(input.headers) || Object.values(input.headers).some((value) => typeof value !== 'string'))) {
    throw new BadRequestException('Custom headers must be a JSON object with string values.');
  }
  const headers = input.headers === undefined ? undefined : Object.fromEntries(Object.entries(input.headers).map(([name, value]) => [name.trim().toLowerCase(), value]));
  if (headers && Object.keys(headers).some((name) => !name)) throw new BadRequestException('Custom header names must be non-empty.');
  return { protocol, apiKey, baseURL, headers };
}

function gatewayErrorMessage(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'WorkLite Gateway request failed.';
  const record = body as Record<string, unknown>;
  if (typeof record.message === 'string') return record.message;
  const error = record.error;
  if (error && typeof error === 'object' && !Array.isArray(error) && typeof (error as Record<string, unknown>).message === 'string') {
    return (error as Record<string, unknown>).message as string;
  }
  return 'WorkLite Gateway request failed.';
}

function isSystemOneTestInput(value: unknown): value is SystemOneTestInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const state = record.state;
  const questions = record.questions;
  if (!state || typeof state !== 'object' || Array.isArray(state) || typeof (state as Record<string, unknown>).message !== 'string') return false;
  if (!questions || typeof questions !== 'object' || Array.isArray(questions)) return false;
  const connection = (questions as Record<string, unknown>).connection;
  return Boolean(connection && typeof connection === 'object' && !Array.isArray(connection)
    && (connection as Record<string, unknown>).type === 'noul'
    && typeof (connection as Record<string, unknown>).instructions === 'string');
}

@Injectable()
export class GatewayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GatewayService.name);
  private readonly activeGatewayPort = GATEWAY_PORT;
  private readonly managedGateway = process.env.WORKLITE_MANAGED_GATEWAY === '1';
  private gateway: ChildProcess | null = null;
  private gatewayReady = false;
  private startup: Promise<void> | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private gatewayStatus: GatewayStatus = 'starting';
  private gatewayError: string | null = null;
  private gatewayUpdatedAt = new Date().toISOString();

  async onModuleInit(): Promise<void> {
    await this.start();
  }

  async status(): Promise<GatewayView> {
    if (this.managedGateway) await this.refreshManagedStatus();
    return this.snapshot();
  }

  async providers(): Promise<ModelProviderView[]> {
    return this.gatewayJson<ModelProviderView[]>('/worklite/providers');
  }

  /** Public ids of connected providers whose protocol Agent execution supports. */
  async agentModelIds(): Promise<string[]> {
    const providers = await this.providers();
    return providers
      .filter((provider) => provider.status === 'connected' && provider.protocol !== 'typesafe/systemone')
      .flatMap((provider) => provider.models.map((model) => `${provider.name}/${model}`));
  }

  async publicModelCandidates(ids: readonly string[]): Promise<ModelCandidate[]> {
    const providers = await this.providers();
    return ids.map((id) => {
      const separator = id.indexOf('/');
      const name = id.slice(0, separator);
      const model = id.slice(separator + 1);
      if (separator <= 0 || !model) throw new BadRequestException('A public provider/model id is required.');
      const provider = providers.find((candidate) => candidate.name === name);
      if (!provider) throw new NotFoundException(`Model provider ${name} was not found.`);
      if (!provider.models.includes(model)) throw new BadRequestException(`Model ${model} is not configured for ${name}.`);
      const base = { id: 'worklite-gateway', apiKey: 'worklite-gateway', gatewayProviderName: name };
      switch (protocolOperation(provider.protocol)) {
        case 'messages': return { model, provider: { ...base, adapter: 'anthropic', operation: 'messages' } };
        case 'responses': return { model, provider: { ...base, adapter: 'openai', operation: 'responses' } };
        case 'chat/completions': return { model, provider: { ...base, adapter: 'openai', operation: 'chat/completions' } };
        default: throw new BadRequestException(`Model provider ${name} does not support Agent execution.`);
      }
    });
  }

  async stats(query: GatewayStatsQuery = {}, options?: { startGateway?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<GatewayStats> {
    if (options?.startGateway !== false) await this.ensureGatewayForDiscovery();
    const search = new URLSearchParams();
    if (query.from?.trim()) search.set('from', query.from.trim());
    if (query.to?.trim()) search.set('to', query.to.trim());
    if (query.groupBy) search.set('groupBy', query.groupBy);
    appendAttributionFilters(search, query);
    const suffix = search.size > 0 ? `?${search.toString()}` : '';
    const signals = [options?.signal, options?.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined]
      .filter((signal) => signal !== undefined);
    return this.gatewayJson<GatewayStats>(`/worklite/stats${suffix}`, signals.length ? { signal: AbortSignal.any(signals) } : undefined);
  }

  async requestLogs(query: GatewayRequestLogQuery, options?: { signal?: AbortSignal; startGateway?: boolean }): Promise<GatewayRequestLogList> {
    if (options?.startGateway !== false) await this.ensureGatewayForDiscovery();
    const search = new URLSearchParams();
    if (query.from?.trim()) search.set('from', query.from.trim());
    if (query.to?.trim()) search.set('to', query.to.trim());
    if (query.provider?.trim()) search.set('provider', query.provider.trim());
    if (query.model?.trim()) search.set('model', query.model.trim());
    if (query.statusClass) search.set('statusClass', query.statusClass);
    appendAttributionFilters(search, query);
    if (query.limit) search.set('limit', String(query.limit));
    if (query.cursor?.trim()) search.set('cursor', query.cursor.trim());
    const suffix = search.size > 0 ? `?${search.toString()}` : '';
    return this.gatewayJson<GatewayRequestLogList>(`/worklite/request-logs${suffix}`, options?.signal ? { signal: options.signal } : undefined);
  }

  async requestLog(requestLogId: string): Promise<GatewayRequestLogDetail> {
    await this.ensureGatewayForDiscovery();
    return this.gatewayJson<GatewayRequestLogDetail>(`/worklite/request-logs/${encodeURIComponent(requestLogId)}`);
  }

  async subscriptionManagement<T>(path: string, init?: RequestInit): Promise<T> {
    await this.ensureGatewayForDiscovery();
    return this.gatewayJson<T>(`/worklite/subscriptions/${path}`, init);
  }

  async createProvider(input: CreateModelProviderRequest): Promise<ModelProviderView> {
    return this.gatewayJson<ModelProviderView>('/worklite/providers', { method: 'POST', body: JSON.stringify(input), headers: { 'content-type': 'application/json' } });
  }

  async updateProvider(providerId: string, input: UpdateModelProviderRequest): Promise<ModelProviderView> {
    return this.gatewayJson<ModelProviderView>(`/worklite/providers/${encodeURIComponent(providerId)}`, { method: 'PATCH', body: JSON.stringify(input), headers: { 'content-type': 'application/json' } });
  }

  async discoverProviderModels(providerId: string): Promise<DiscoverModelProviderResult> {
    await this.ensureGatewayForDiscovery();
    return this.gatewayJson<DiscoverModelProviderResult>('/worklite/providers/' + encodeURIComponent(providerId) + '/discover-models', { method: 'POST' });
  }

  async updateProviderModels(providerId: string, input: UpdateModelProviderModelsRequest): Promise<UpdateModelProviderModelsResult> {
    return this.gatewayJson<UpdateModelProviderModelsResult>('/worklite/providers/' + encodeURIComponent(providerId) + '/models', {
      method: 'PATCH',
      body: JSON.stringify(input),
      headers: { 'content-type': 'application/json' },
    });
  }

  async deleteProvider(providerId: string) {
    await this.gatewayJson(`/worklite/providers/${encodeURIComponent(providerId)}`, { method: 'DELETE' });
  }

  async testProvider(providerId: string, input: TestModelProviderRequest): Promise<ModelProviderTestResult> {
    return this.gatewayJson<ModelProviderTestResult>(`/worklite/providers/${encodeURIComponent(providerId)}/test`, { method: 'POST', body: JSON.stringify(input), headers: { 'content-type': 'application/json' } });
  }

  async models(_request: Request): Promise<GatewayModelList> {
    await this.ensureGatewayForDiscovery();
    const providers = await this.providers();
    return {
      object: 'list',
      data: providers.flatMap((provider) => provider.models.map((model) => ({
        id: `${provider.name}/${model}`,
        object: 'model' as const,
        created: 0,
        owned_by: provider.name,
      }))),
    };
  }

  async start(): Promise<GatewayView> {
    if (this.gatewayStatus === 'running') return this.snapshot();
    if (this.gatewayStatus === 'starting' && this.startup) {
      await this.startup.catch(() => undefined);
      return this.snapshot();
    }
    this.stopping = false;
    this.markStatus('starting', null);
    try {
      this.startup = this.startGateway();
      await this.startup;
      this.markStatus('running', null);
    } catch (error: unknown) {
      this.markStatus('failed', error instanceof Error ? error.message : 'WorkLite Gateway failed to start.');
      this.scheduleRestart();
    } finally {
      this.startup = null;
    }
    return this.snapshot();
  }

  private async shutdown(): Promise<void> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.stopping = true;
    const gateway = this.gateway;
    this.gatewayReady = false;
    this.gateway = null;
    if (gateway && !gateway.killed) {
      gateway.kill('SIGTERM');
      await new Promise<void>((resolvePromise) => {
        const timer = setTimeout(() => {
          if (gateway.exitCode === null && gateway.signalCode === null) gateway.kill('SIGKILL');
          resolvePromise();
        }, 9_000);
        gateway.once('exit', () => {
          clearTimeout(timer);
          resolvePromise();
        });
      });
    }
    this.markStatus('failed', null);
  }

  async onModuleDestroy(): Promise<void> {
    await this.shutdown();
  }

  async proxy(request: Request, response: Response, providerId: string, operation: GatewayProxyOperation, selectedModel?: string): Promise<void> {
    await this.ensureGatewayForDiscovery();
    const provider = (await this.providers()).find((candidate) => candidate.id === providerId);
    if (!provider) throw new BadRequestException('Model provider not found.');
    const model = selectedModel?.trim() || provider.models[0];
    if (!model) throw new BadRequestException('Add at least one model id before using this provider.');
    if (selectedModel && !provider.models.includes(model)) throw new BadRequestException('The selected model is not configured for this provider.');
    const configuredProtocol = provider.protocol;
    const configuredOperation = protocolOperation(configuredProtocol);
    // System One is forwarded verbatim and shares no operation with the chat
    // protocols, so it is matched exactly instead of through the general rules.
    const operationSupported = configuredProtocol === 'typesafe/systemone' || operation === 'systemone'
      ? configuredProtocol === 'typesafe/systemone' && operation === 'systemone'
      : operation === 'models' || operation === configuredOperation || (operation === 'responses/compact' && configuredOperation === 'responses') || (configuredProtocol.startsWith('openai/') && operation === 'images/generations');
    if (!operationSupported) throw new BadRequestException(`Provider protocol ${configuredProtocol} does not support ${operation}.`);
    const bodyValue = selectedModel && request.body && typeof request.body === 'object' && !Array.isArray(request.body)
      ? { ...request.body, model }
      : request.body;
    const body = request.method === 'GET' || bodyValue === undefined ? undefined : JSON.stringify(bodyValue);
    const headers = {
      ...forwardedHeaders(request.headers),
      host: `127.0.0.1:${this.activeGatewayPort}`,
      'x-worklite-provider-id': providerId,
      ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
    };

    await new Promise<void>((resolvePromise) => {
      const upstream = httpRequest(
        { hostname: '127.0.0.1', port: this.activeGatewayPort, path: `/worklite/proxy/${operation}${request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : ''}`, method: request.method, headers },
        (upstreamResponse) => {
          response.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders(upstreamResponse.headers));
          upstreamResponse.pipe(response);
          upstreamResponse.once('end', resolvePromise);
          upstreamResponse.once('close', resolvePromise);
        },
      );
      upstream.on('error', () => {
        if (!response.headersSent) {
          response.status(502).json({ error: { message: 'Provider proxy request failed.' } });
        } else {
          response.end();
        }
        resolvePromise();
      });
      request.once('aborted', () => upstream.destroy());
      response.once('close', () => {
        if (!response.writableEnded) upstream.destroy();
      });
      if (body === undefined) upstream.end();
      else upstream.end(body);
    });
  }

  async proxyUnified(request: Request, response: Response, operation: Exclude<GatewayProxyOperation, 'models'>): Promise<void> {
    const model = request.body && typeof request.body === 'object' && !Array.isArray(request.body) && 'model' in request.body
      ? request.body.model
      : undefined;
    if (typeof model !== 'string') throw new BadRequestException('The model must use the <providerName>/<modelId> format.');
    const separator = model.indexOf('/');
    if (separator <= 0 || separator === model.length - 1) throw new BadRequestException('The model must use the <providerName>/<modelId> format.');
    const providerName = model.slice(0, separator).trim();
    const modelId = model.slice(separator + 1).trim();
    if (!providerName || !modelId) throw new BadRequestException('The model must use the <providerName>/<modelId> format.');
    const provider = (await this.providers()).find((candidate) => candidate.name === providerName);
    if (!provider) throw new BadRequestException('Model provider not found.');
    await this.proxy(request, response, provider.id, operation, modelId);
  }

  /** System One request to the provider named in `publicModel` (`<provider>/<model>`); returns the answers by question ID. */
  async systemOne(publicModel: string, request: { state: unknown; questions: Record<string, unknown> }, conversationId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const separator = publicModel.indexOf('/');
    const provider = (await this.providers()).find((candidate) => candidate.name === publicModel.slice(0, separator));
    if (!provider || provider.protocol !== 'typesafe/systemone') throw new BadRequestException(`模型提供商 ${publicModel.slice(0, separator)} 不可用于 System One。`);
    await this.ensureGatewayForDiscovery();
    const endpoint = `http://127.0.0.1:${this.activeGatewayPort}/worklite/proxy/systemone`;
    const options = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-worklite-provider-id': provider.id, 'x-worklite-surface': 'router', 'x-worklite-conversation-id': conversationId },
      body: JSON.stringify({ ...request, model: publicModel.slice(separator + 1) }),
      signal,
    };
    const retryDelays = [500, 1000];
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const retryDelay = retryDelays[attempt];
      let response: Awaited<ReturnType<typeof fetch>>;
      let text: string;
      try {
        response = await fetch(endpoint, options);
        text = await response.text();
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof TypeError) || retryDelay === undefined) throw error;
        await delay(retryDelay, undefined, { signal });
        continue;
      }
      if (retryDelay !== undefined && [408, 429, 500, 502, 503, 504].includes(response.status)) {
        await delay(retryDelay, undefined, { signal });
        continue;
      }
      let body: unknown;
      try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
      const answers = body && typeof body === 'object' ? (body as { answers?: unknown }).answers : undefined;
      if (!response.ok || !answers || typeof answers !== 'object') throw new Error(response.ok ? 'System One 返回了无法识别的响应。' : gatewayErrorMessage(body));
      return answers as Record<string, unknown>;
    }
  }

  async discoverModels(input: DiscoverModelProviderRequest): Promise<DiscoverModelProviderResult> {
    const provider = discoveryConfig(input);
    await this.ensureGatewayForDiscovery();
    return this.gatewayJson<DiscoverModelProviderResult>('/worklite/discover-models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(provider),
    });
  }

  private async refreshManagedStatus(): Promise<boolean> {
    try {
      const response = await fetch(`http://127.0.0.1:${this.activeGatewayPort}/`, { signal: AbortSignal.timeout(500) });
      if (response.ok && (await response.json() as { name?: string }).name === 'worklite-gateway') {
        this.gatewayReady = true;
        this.markStatus('running', null);
        return true;
      }
    } catch {
      // The independent Gateway supervisor retries a failed child process.
    }
    this.gatewayReady = false;
    this.markStatus('failed', 'WorkLite Gateway is unavailable while it is restarting.');
    return false;
  }

  private async gatewayJson<T>(path: string, init?: RequestInit): Promise<T> {
    let response: globalThis.Response;
    try {
      response = await fetch(`http://127.0.0.1:${this.activeGatewayPort}${path}`, init);
    } catch {
      throw new ServiceUnavailableException('WorkLite Gateway is unavailable while it is starting or recovering.');
    }
    const text = await response.text();
    let body: unknown = undefined;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
    if (!response.ok) {
      const message = gatewayErrorMessage(body);
      const record = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
      const details = {
        ...(typeof record?.requestLogId === 'string' ? { requestLogId: record.requestLogId } : {}),
        ...(isSystemOneTestInput(record?.testInput) ? { testInput: record.testInput } : {}),
      };
      throw new BadRequestException(Object.keys(details).length > 0 ? { message, ...details } : message);
    }
    return body as T;
  }

  private async ensureGatewayForDiscovery(): Promise<void> {
    if (this.managedGateway && await this.refreshManagedStatus()) return;
    if (this.gatewayReady && this.gatewayStatus === 'running') return;
    const gateway = await this.start();
    if (gateway.status !== 'running') throw new ServiceUnavailableException(gateway.error ?? 'WorkLite Gateway failed to start for model discovery.');
  }

  private async startGateway(): Promise<void> {
    if (this.managedGateway) return this.waitUntilReady();
    if (this.gateway && !this.gateway.killed) return this.waitUntilReady();
    const gatewayEntry = gatewayRequire.resolve('@worklite/gateway/start-server');
    const child = spawn(process.execPath, [gatewayEntry], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        WORKLITE_GATEWAY_PORT: String(this.activeGatewayPort),
        WORKLITE_GATEWAY_DB_PATH: this.gatewayDatabasePath(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.gateway = child;
    child.stdout?.on('data', (chunk: Buffer) => this.logger.debug(String(chunk).trim()));
    child.stderr?.on('data', (chunk: Buffer) => this.logger.warn(String(chunk).trim()));
    child.once('error', (error) => {
      this.gatewayReady = false;
      this.markStatus('failed', error.message);
      if (this.gateway === child) this.gateway = null;
      this.logger.warn(`WorkLite Gateway process failed: ${error.message}`);
    });
    child.once('exit', (code, signal) => {
      this.gatewayReady = false;
      if (!this.stopping) {
        this.markStatus('failed', `WorkLite Gateway exited (${code ?? 'no code'}${signal ? `, ${signal}` : ''}).`);
        this.scheduleRestart();
      }
      if (this.gateway === child) this.gateway = null;
      if (!this.stopping) this.logger.warn(`WorkLite Gateway exited (${code ?? 'no code'}${signal ? `, ${signal}` : ''}).`);
    });
    try {
      await this.waitUntilReady();
    } catch (error) {
      if (!child.killed) child.kill('SIGTERM');
      if (this.gateway === child) this.gateway = null;
      throw error;
    }
  }

  private async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + 15 * 60_000;
    while (Date.now() < deadline) {
      if (!this.managedGateway && !this.gateway) throw new Error('WorkLite Gateway exited before it became ready.');
      try {
        const response = await fetch(`http://127.0.0.1:${this.activeGatewayPort}/`, { signal: AbortSignal.timeout(500) });
        if (response.ok && (await response.json() as { name?: string }).name === 'worklite-gateway') {
          this.gatewayReady = true;
          return;
        }
      } catch {
        // The sidecar may need a few attempts to bind its internal port.
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }
    throw new Error(`WorkLite Gateway did not become ready on port ${this.activeGatewayPort}.`);
  }

  private markStatus(status: GatewayStatus, error: string | null): void {
    this.gatewayStatus = status;
    this.gatewayError = error;
    this.gatewayUpdatedAt = new Date().toISOString();
  }

  private scheduleRestart(): void {
    if (this.stopping || this.restartTimer) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.start();
    }, 250);
  }

  private snapshot(): GatewayView {
    return { port: GATEWAY_PORT, host: '127.0.0.1', status: this.gatewayStatus, error: this.gatewayError, updatedAt: this.gatewayUpdatedAt };
  }

  private gatewayDatabasePath(): string {
    const configured = process.env.WORKLITE_GATEWAY_DB_PATH?.trim();
    return resolve(process.cwd(), configured || '../../.data/deployment/worklite-gateway.db');
  }

}
