import type { ModelParameters } from './model-parameters.ts';

export type ModelProviderProtocol = 'openai/chat' | 'openai/responses' | 'anthropic/messages' | 'codex/responses' | 'typesafe/systemone';

export const ANTIGRAVITY_PROXY_BASE_URL = 'http://127.0.0.1:8317/v1';

export function isLocalAntigravityProxy(input: { protocol?: ModelProviderProtocol; baseURL?: string | null }): boolean {
  return input.protocol === 'openai/chat' && input.baseURL?.trim().replace(/\/+$/, '') === ANTIGRAVITY_PROXY_BASE_URL;
}

export type ModelProviderView = {
  id: string;
  name: string;
  baseURL: string | null;
  protocol: ModelProviderProtocol;
  status: 'connected' | 'unconfigured' | 'invalid';
  apiKey: string;
  maskedKey: string;
  models: string[];
  headerNames: string[];
};

export type SystemOneTestInput = {
  state: {
    message: string;
  };
  questions: {
    connection: {
      type: 'noul';
      instructions: string;
    };
  };
};

export type SystemOneTestOutput = {
  answers: {
    connection: {
      type: 'noul';
      noul: number;
    };
  };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
};

export type SystemOneWorkflowOutput = {
  answers: Record<string, unknown>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
};

export type SystemOneWorkflowRequest = {
  model: string;
  state: unknown;
  questions: Record<string, unknown>;
};

export type ModelProviderTestResult =
  | {
    protocol: 'typesafe/systemone';
    model: string;
    input: SystemOneTestInput;
    output: SystemOneTestOutput;
    traceId: string;
  }
  | {
    protocol: Exclude<ModelProviderProtocol, 'typesafe/systemone'>;
    model: string;
    prompt: string;
    response: string;
    traceId: string;
  };

export type TestModelProviderRequest = {
  modelParameters?: ModelParameters;
  model: string;
};

export type CreateModelProviderRequest = {
  name: string;
  protocol: ModelProviderView['protocol'];
  apiKey?: string;
  baseURL?: string;
  models?: string[];
  headers?: Record<string, string>;
};

export type UpdateModelProviderRequest = {
  name?: string;
  protocol?: ModelProviderView['protocol'];
  apiKey?: string;
  baseURL?: string;
  models?: string[];
  headers?: Record<string, string>;
};

export type DiscoverModelProviderRequest = {
  protocol: CreateModelProviderRequest['protocol'];
  apiKey?: string;
  baseURL?: string;
  headers?: Record<string, string>;
};

export type DiscoverModelProviderResult = {
  models: string[];
};

export type UpdateModelProviderModelsRequest = {
  addModels: string[];
};

export type UpdateModelProviderModelsResult = {
  providerId: string;
  models: string[];
};
