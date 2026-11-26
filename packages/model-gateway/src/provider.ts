import { modelRequestParameters, type ModelParameters } from '@worklite/contracts';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';
import { gatewayAttributionHeaders, type GatewayCorrelation } from './attribution.ts';
import type { ModelProviderConfig, PublicModelList } from './types.ts';
import { ModelGatewayError } from './errors.ts';

// Anthropic requires max_tokens, so retain a protocol default unless explicitly
// configured. OpenAI/Codex requests omit an artificial local output ceiling.
const DEFAULT_ANTHROPIC_MAX_OUTPUT_TOKENS = 64_000;

export function defaultMaxOutputTokens(provider: ModelProviderConfig): number | undefined {
  return provider.adapter === 'anthropic' ? DEFAULT_ANTHROPIC_MAX_OUTPUT_TOKENS : undefined;
}

export function normalizePublicModelList(value: PublicModelList): string[] {
  const list = Array.isArray(value) ? value : [value];
  return [...new Set(list.map((entry) => entry.trim()).filter(Boolean))];
}

export function isResponsesProvider(provider: ModelProviderConfig): boolean {
  return provider.adapter === 'codex' || provider.operation === 'responses';
}

export function resolveModel(provider: ModelProviderConfig, modelId: string, correlation?: GatewayCorrelation, parameters?: ModelParameters): LanguageModel {
  if (!modelId.trim()) {
    throw new ModelGatewayError('INVALID_REQUEST', 'A model id is required.');
  }

  if (!provider.apiKey.trim() && provider.adapter !== 'codex') {
    throw new ModelGatewayError('INVALID_PROVIDER', `Provider ${provider.id} has no usable API key.`);
  }

  const forwardHeaders = Object.keys(provider.headers ?? {}).filter((name) => !name.toLowerCase().startsWith('x-worklite-'));
  const portkeyConfig = JSON.stringify({
    provider: provider.adapter,
    api_key: provider.apiKey,
    ...(provider.baseURL ? { custom_host: provider.baseURL } : {}),
    ...(forwardHeaders.length > 0 ? { forward_headers: forwardHeaders } : {}),
  });
  const headers = {
    ...(provider.headers ?? {}),
    ...(provider.gatewayProviderName ? { 'x-worklite-stat-provider': provider.gatewayProviderName } : {}),
    ...gatewayAttributionHeaders(correlation),
    'x-portkey-config': portkeyConfig,
  };
  const protocol = provider.adapter === 'codex' ? 'codex/responses' : provider.adapter === 'anthropic' ? 'anthropic/messages' : isResponsesProvider(provider) ? 'openai/responses' : 'openai/chat';
  const requestParameters = modelRequestParameters(protocol, parameters);
  const parameterFetch: typeof fetch = (input, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    if (!body) return globalThis.fetch(input, init);
    // Merge nested reasoning/output_config without removing SDK-generated structured output settings.
    const merged = { ...body, ...requestParameters };
    for (const key of ['reasoning', 'output_config', 'text']) {
      if (body[key] && requestParameters[key] && typeof body[key] === 'object' && typeof requestParameters[key] === 'object') merged[key] = { ...body[key] as object, ...requestParameters[key] as object };
    }
    return globalThis.fetch(input, { ...init, body: JSON.stringify(merged) });
  };
  const baseURL = gatewayBaseURL();
  const gatewayModel = provider.gatewayProviderName ? `${provider.gatewayProviderName}/${modelId}` : modelId;

  if (provider.adapter === 'anthropic') {
    return createAnthropic({
      apiKey: 'worklite-gateway',
      fetch: parameterFetch,
      baseURL,
      headers,
    })(gatewayModel) as unknown as LanguageModel;
  }

  const openai = createOpenAI({
    apiKey: 'worklite-gateway',
      fetch: parameterFetch,
    baseURL,
    headers,
  });
  return isResponsesProvider(provider) ? openai.responses(gatewayModel) as unknown as LanguageModel : openai.chat(gatewayModel);
}

export function gatewayBaseURL(): string {
  const apiURL = process.env.WORKLITE_API_URL?.trim();
  return apiURL ? `${apiURL.replace(/\/$/, '')}/portkey-gateway/v1` : 'http://127.0.0.1:23392/v1';
}
