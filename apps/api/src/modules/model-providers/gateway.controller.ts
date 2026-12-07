import { BadRequestException, Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { GATEWAY_STATS_GROUP_BYS, GATEWAY_SURFACES } from '@worklite/contracts';
import { GatewayKeysService } from './gateway-keys.service';
import { GatewayService } from './gateway.service';
import { LocalClaudeProxyService } from './local-claude-proxy.service';
import { requireLocalGatewayRequest } from './local-gateway-request';
import type { GatewayApiKey, GeneratedGatewayApiKey, CreateModelProviderRequest, DiscoverModelProviderResult, LocalClaudeProxyView, SubscriptionSignIn, SubscriptionAccount, GatewayAttributionFilters, GatewayRequestLogDetail, GatewayRequestLogList, GatewayStatsGroupBy, GatewaySurface, GatewayStats, TestModelProviderRequest, UpdateModelProviderModelsRequest, UpdateModelProviderModelsResult, UpdateModelProviderRequest } from '@worklite/contracts';

// Express turns a repeated query parameter into an array, so every value is reduced to
// one string before it is validated or forwarded; a repeated filter takes its first
// value rather than reaching the Gateway as a malformed one.
type RawQuery = Record<string, unknown>;

function queryText(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first.trim() ? first.trim() : undefined;
}

// An unrecognised surface or groupBy is rejected rather than ignored: ignoring it
// answers an unfiltered question that looks filtered, which is the one failure mode
// this attribution is meant to rule out. The id filters are opaque and pass through.
function attributionFilters(query: RawQuery): GatewayAttributionFilters {
  const surface = queryText(query.surface);
  if (surface && !GATEWAY_SURFACES.includes(surface as GatewaySurface)) {
    throw new BadRequestException(`Unknown Gateway usage surface ${surface}.`);
  }
  return {
    surface: surface as GatewaySurface | undefined,
    conversationId: queryText(query.conversationId),
    agentRunId: queryText(query.agentRunId),
    agentExecutionId: queryText(query.agentExecutionId),
    executor: queryText(query.executor),
    coderId: queryText(query.coderId),
    teamRunId: queryText(query.teamRunId),
    workflowId: queryText(query.workflowId),
    workflowRunId: queryText(query.workflowRunId),
    nodeRunId: queryText(query.nodeRunId),
  };
}

function statsGroupBy(value: unknown): GatewayStatsGroupBy | undefined {
  const groupBy = queryText(value);
  if (!groupBy) return undefined;
  if (!GATEWAY_STATS_GROUP_BYS.includes(groupBy as GatewayStatsGroupBy)) {
    throw new BadRequestException(`Unknown Gateway usage grouping ${groupBy}.`);
  }
  return groupBy as GatewayStatsGroupBy;
}

@Controller('gateway')
export class GatewayController {
  constructor(
    private readonly gateway: GatewayService,
    private readonly keys: GatewayKeysService,
    private readonly localClaude: LocalClaudeProxyService,
  ) {}

  @Get()
  get() {
    return this.gateway.status();
  }

  @Get('providers')
  providers() {
    return this.gateway.providers();
  }

  @Get('stats')
  stats(@Query() query: RawQuery): Promise<GatewayStats> {
    return this.gateway.stats({
      from: queryText(query.from),
      to: queryText(query.to),
      groupBy: statsGroupBy(query.groupBy),
      ...attributionFilters(query),
    });
  }

  @Get('request-logs')
  requestLogs(@Query() query: RawQuery): Promise<GatewayRequestLogList> {
    const statusClass = queryText(query.statusClass);
    const limit = queryText(query.limit);
    return this.gateway.requestLogs({
      from: queryText(query.from),
      to: queryText(query.to),
      provider: queryText(query.provider),
      model: queryText(query.model),
      statusClass: statusClass === 'success' || statusClass === 'client_error' || statusClass === 'server_error' ? statusClass : undefined,
      ...attributionFilters(query),
      limit: limit ? Number(limit) : undefined,
      cursor: queryText(query.cursor),
    });
  }

  @Get('request-logs/:requestLogId')
  requestLog(@Param('requestLogId') requestLogId: string): Promise<GatewayRequestLogDetail> {
    return this.gateway.requestLog(requestLogId);
  }

  @Get('local-claude-proxy')
  @Header('Cache-Control', 'no-store')
  localClaudeProxy(@Req() request: Request): LocalClaudeProxyView {
    requireLocalGatewayRequest(request, '请在本机打开 WorkLite 来修改 Claude Code 配置。');
    return this.localClaude.status();
  }

  @Patch('local-claude-proxy')
  @Header('Cache-Control', 'no-store')
  updateLocalClaudeProxy(@Req() request: Request, @Body() body: { models?: unknown } | undefined): LocalClaudeProxyView | Promise<LocalClaudeProxyView> {
    requireLocalGatewayRequest(request, '请在本机打开 WorkLite 来修改 Claude Code 配置。');
    if (body?.models === null) return this.localClaude.restore();
    return this.localClaude.apply(body?.models);
  }

  @Get('subscriptions/accounts')
  @Header('Cache-Control', 'no-store')
  subscriptionAccounts(@Req() request: Request): Promise<SubscriptionAccount[]> {
    return this.subscriptionRequest(request, 'accounts');
  }

  @Post('subscriptions/accounts')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  changeSubscriptionAccount(@Req() request: Request, @Body() body: unknown): Promise<void> {
    return this.subscriptionRequest(request, 'accounts', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  }

  @Post('subscriptions/sign-in')
  @Header('Cache-Control', 'no-store')
  startSubscriptionSignIn(@Req() request: Request, @Body() body: unknown): Promise<SubscriptionSignIn> {
    return this.subscriptionRequest(request, 'sign-in', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  }

  @Get('subscriptions/sign-in/:id')
  @Header('Cache-Control', 'no-store')
  subscriptionSignIn(@Req() request: Request, @Param('id') id: string): Promise<SubscriptionSignIn> {
    return this.subscriptionRequest(request, `sign-in/${encodeURIComponent(id)}`);
  }

  @Post('subscriptions/sign-in/:id/complete')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  completeSubscriptionSignIn(@Req() request: Request, @Param('id') id: string, @Body() body: unknown): Promise<void> {
    return this.subscriptionRequest(request, `sign-in/${encodeURIComponent(id)}/complete`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  }

  @Delete('subscriptions/sign-in/:id')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  cancelSubscriptionSignIn(@Req() request: Request, @Param('id') id: string): Promise<void> {
    return this.subscriptionRequest(request, `sign-in/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  private subscriptionRequest<T>(request: Request, path: string, init?: RequestInit): Promise<T> {
    requireLocalGatewayRequest(request, '请在本机打开 WorkLite 来管理订阅账号。');
    return this.gateway.subscriptionManagement(path, init);
  }

  @Get('api-keys')
  @Header('Cache-Control', 'no-store')
  gatewayKeys(@Req() request: Request): Promise<GatewayApiKey[]> {
    requireLocalGatewayRequest(request, '请通过 WorkLite 管理 Gateway API Key。');
    return this.keys.list();
  }

  @Post('api-keys')
  @Header('Cache-Control', 'no-store')
  generateGatewayKey(@Req() request: Request, @Body() body: { name?: unknown } | undefined): Promise<GeneratedGatewayApiKey> {
    requireLocalGatewayRequest(request, '请通过 WorkLite 管理 Gateway API Key。');
    return this.keys.generate(body?.name);
  }

  @Delete('api-keys/:id')
  @HttpCode(204)
  revokeGatewayKey(@Req() request: Request, @Param('id') id: string): Promise<void> {
    requireLocalGatewayRequest(request, '请通过 WorkLite 管理 Gateway API Key。');
    return this.keys.revoke(id);
  }

  @Post('providers')
  createProvider(@Body() body: CreateModelProviderRequest) {
    return this.gateway.createProvider(body);
  }

  @Patch('providers/:providerId')
  updateProvider(@Param('providerId') providerId: string, @Body() body: UpdateModelProviderRequest) {
    return this.gateway.updateProvider(providerId, body);
  }

  @Post('providers/:providerId/discover-models')
  discoverProviderModels(@Param('providerId') providerId: string): Promise<DiscoverModelProviderResult> {
    return this.gateway.discoverProviderModels(providerId);
  }

  @Patch('providers/:providerId/models')
  updateProviderModels(@Param('providerId') providerId: string, @Body() body: UpdateModelProviderModelsRequest): Promise<UpdateModelProviderModelsResult> {
    return this.gateway.updateProviderModels(providerId, body);
  }

  @Delete('providers/:providerId')
  deleteProvider(@Param('providerId') providerId: string) {
    return this.gateway.deleteProvider(providerId);
  }

  @Post('providers/:providerId/test')
  testProvider(@Param('providerId') providerId: string, @Body() body: TestModelProviderRequest) {
    return this.gateway.testProvider(providerId, body);
  }
}
