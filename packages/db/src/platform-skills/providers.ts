import { LOCAL_CLAUDE_MODEL_ROLES, LOCAL_CLAUDE_PROXY_TOOLS } from '@worklite/contracts';
import { toolInput, toolString, toolStrings } from './shared';
import type { PlatformSkillModule } from './types';

const localClaudeModels = toolInput(Object.fromEntries(LOCAL_CLAUDE_MODEL_ROLES.map((role) => [role, {
  type: role === 'default' ? 'string' : ['string', 'null'],
  minLength: 1,
}])), [...LOCAL_CLAUDE_MODEL_ROLES]);

export const providersSkill: PlatformSkillModule = {
  name: 'worklite-providers',
  description: 'Model providers, model discovery and the local Claude Code proxy',
  ruleTopics: [],
  tools: [
    ['scripts/create-provider.mjs', 'Create a model Provider draft. The protocol must be chosen explicitly and is never defaulted. System One model ids are entered manually because it has no discovery endpoint.', toolInput({
    name: toolString('Unique Provider name; it becomes the prefix of public model ids.'),
    protocol: { type: 'string', enum: ['openai/chat', 'openai/responses', 'anthropic/messages', 'typesafe/systemone'] },
    baseURL: toolString(),
    models: toolStrings('Model ids offered by the Provider.'),
  }, ['name', 'protocol', 'baseURL', 'models'])],
    ['scripts/discover-provider-models.mjs', 'Fetch upstream model ids for an already saved Provider using its stored credentials. Returns model ids only and does not reveal the API key. System One has no model-discovery endpoint.', toolInput({
    providerId: toolString('Saved Provider id returned by query_platform GET /gateway/providers.'),
  }, ['providerId'])],
    ['scripts/update-provider-models.mjs', 'Add one or more model ids to an existing Provider without replacing its current models. Returns the merged model list and Provider id only; credentials are never returned.', toolInput({
    providerId: toolString('Saved Provider id returned by query_platform GET /gateway/providers.'),
    addModels: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 240 }, description: 'Model ids to add. Existing ids are kept and duplicates are removed.' },
  }, ['providerId', 'addModels'])]
  ],
  runtimeTools: [
    ['__runtime__/inspect-local-claude-proxy', LOCAL_CLAUDE_PROXY_TOOLS.inspect,
      'Read the local Claude Code proxy status and current model mappings. Use this before applying or restoring the WorkLite Gateway connection for the local Claude Code CLI. Available from local WorkLite Chat.',
      toolInput()],
    ['__runtime__/apply-local-claude-proxy', LOCAL_CLAUDE_PROXY_TOOLS.apply,
      'Apply model mappings to the local Claude Code proxy. Use connected Anthropic Messages model IDs in provider/model format from query_platform /gateway/providers. Read the current state and copy active mappings the user did not ask to change. When enabling the proxy, ask for a default model if the intended model is ambiguous, and pass null for unrequested optional mappings. Null uses the default for Haiku, Sonnet and Opus and leaves Fable and the subagent unset. After success tell the user to restart Claude Code and keep WorkLite Gateway running.',
      toolInput({ models: localClaudeModels }, ['models'])],
    ['__runtime__/restore-local-claude-proxy', LOCAL_CLAUDE_PROXY_TOOLS.restore,
      'Restore the local Claude Code routing saved before switching to WorkLite. Inspect the proxy first. If it is already inactive, report that status. After restoring an active proxy, tell the user to restart Claude Code.',
      toolInput()],
  ],
  files: [
    ['scripts/discover-provider-models.mjs', [
    '#!/usr/bin/env node',
    "import { call, exactKeys, input, print, requiredString } from './lib.mjs';",
    "const raw = input(); exactKeys(raw, ['providerId']);",
    "const providerId = requiredString(raw.providerId, 'providerId', 240);",
    "const result = await call('/gateway/providers/' + encodeURIComponent(providerId) + '/discover-models', { method: 'POST' });",
    "if (!Array.isArray(result?.models) || result.models.some((model) => typeof model !== 'string' || !model.trim())) throw Object.assign(new Error('Invalid models response.'), { workliteCode: 'PLATFORM_API_RESPONSE_INVALID' });",
    "const models = result.models;",
    "print({ worklite: { type: 'provider_models', providerId }, data: { models } });",
  ].join('\n') + '\n'],
    ['scripts/update-provider-models.mjs', [
    '#!/usr/bin/env node',
    "import { call, exactKeys, input, print, requiredString, stringArray } from './lib.mjs';",
    "const raw = input(); exactKeys(raw, ['providerId', 'addModels']);",
    "const providerId = requiredString(raw.providerId, 'providerId', 240);",
    "const addModels = stringArray(raw.addModels, 'addModels', 100, 240);",
    "const result = await call('/gateway/providers/' + encodeURIComponent(providerId) + '/models', { method: 'PATCH', body: { addModels } });",
    "if (!Array.isArray(result?.models) || result.models.some((model) => typeof model !== 'string' || !model.trim()) || result.providerId !== providerId) throw Object.assign(new Error('Invalid provider models response.'), { workliteCode: 'PLATFORM_API_RESPONSE_INVALID' });",
    "const models = result.models;",
    "const resultProviderId = result.providerId;",
    "print({ worklite: { type: 'provider_models', providerId: resultProviderId }, data: { providerId: resultProviderId, models } });",
  ].join('\n') + '\n'],
    ['scripts/create-provider.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, oneOf, optionalString, print, requiredString, stringArray } from './lib.mjs';
const raw = input();
exactKeys(raw, ['name', 'protocol', 'baseURL', 'models']);
const body = { name: requiredString(raw.name, 'name', 120), protocol: oneOf(raw.protocol, 'protocol', ['openai/chat', 'openai/responses', 'anthropic/messages', 'typesafe/systemone']), baseURL: requiredString(raw.baseURL, 'baseURL', 2048), models: stringArray(raw.models, 'models', 100, 200) };
for (const [field, maxLength] of [['baseURL', 2048]]) {
  const value = optionalString(raw[field], field, maxLength);
  if (value !== undefined) body[field] = value;
}
const resource = await call('/gateway/providers', { method: 'POST', body });
print({ worklite: { type: 'resource', resourceType: 'provider', id: resource.id, route: '/model-providers' }, data: resource });
`]
  ],
};
