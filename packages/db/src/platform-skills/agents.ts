import { toolInput, toolString, readOnlyQueryScript } from './shared';
import type { PlatformSkillModule } from './types';

export const agentsSkill: PlatformSkillModule = {
  name: 'worklite-agents',
  description: 'Agent lifecycle, configuration, execution and authorization',
  ruleTopics: ["agents"],
  tools: [
    ['scripts/get-agent-model.mjs', 'Resolve an exact registered provider/model for an Agent. Returns the saved providerId and model, including any slash in the model id.', toolInput({ publicModel: toolString('Full provider/model identifier.') }, ['publicModel'])],
    ['scripts/create-agent.mjs', 'Create a persistent Agent requested by the user. Choose native, Codex or Claude Code execution; configure a saved provider/model or collaboration.publicModels for native execution. Collaboration is optional for a standalone Agent. Native Agents support collaboration.privateTools, persisted as tools/*.yaml in their own ~/.worklite/bg-tasks/agents package, never in the shared Skills catalog. Agent prompts and metadata persist in AGENT.md; child Agents persist in subagents/.', toolInput({ parentAgentId: toolString('Optional parent Agent id; the sub-Agent is created and assigned atomically.'), runtime: { type: 'object' }, providerId: { type: ['string', 'null'], description: 'Saved provider id from query_platform /gateway/providers; null clears the provider.' }, model: toolString('Model configured on the selected provider.'), name: toolString(), responsibility: toolString(), systemPrompt: toolString(), collaboration: { type: 'object' }, skillIds: { type: 'array', items: { type: 'string' } }, mcpServerIds: { type: 'array', items: { type: 'string' } } }, ['name', 'responsibility', 'systemPrompt'])],
    ['scripts/update-agent.mjs', 'Update Agent metadata, model or execution settings after reading the relevant configuration fields. Returns the Agent id, saved field names and, for model or provider changes, the saved model and providerId. Private children require parentAgentId. Omitted fields are preserved. To add or change private Skills or Tools, delegate to an execution Agent that writes the owning Agent package files; do not install new abilities through this API.', toolInput({ parentAgentId: toolString('Owning Agent id when updating a private sub-Agent.'), agentId: toolString(), runtime: { type: 'object' }, providerId: { type: ['string', 'null'], description: 'Saved provider id from query_platform /gateway/providers; null clears the provider.' }, model: toolString('Model configured on the selected provider.'), name: toolString(), responsibility: toolString(), systemPrompt: toolString(), collaboration: { type: ['object', 'null'] }, skillIds: { type: 'array', items: { type: 'string' } }, mcpServerIds: { type: 'array', items: { type: 'string' } } }, ['agentId'])],
    ['scripts/cancel-agent-execution.mjs', 'Stop an entire user Agent execution when explicitly requested. Supply the exact owning agentId and aex_ executionId from its launch receipt or background progress. Existing evidence is retained and interrupted work is not automatically replayed. To pause, resume or cancel a child, tell its owning Agent using run_bg_task mode=message with the original executionId; that Agent controls its own children.', toolInput({ agentId: toolString('Owning Agent id.'), executionId: toolString('Exact aex_ execution id.') }, ['agentId', 'executionId'])],
    ['scripts/delete-agent.mjs', 'Delete an Agent definition when explicitly requested. For a private child provide parentAgentId; all owned descendants are deleted in the same operation. Active executions must be cancelled first. Execution history is retained.', toolInput({ parentAgentId: toolString('Owning Agent id for a private sub-Agent.'), agentId: toolString() }, ['agentId'])],
    ['scripts/query-agents.mjs', 'Read Agent configuration, owner-scoped sub-Agents and authorization state through GET /agents or /agent-actions. Execution records, run history, token usage and event streams are not readable here: use read_background_progress for task status and investigate_chat for execution evidence. Agent configuration defaults to id, name, responsibility, model and providerId. Request specific top-level fields such as systemPrompt or subAgents when needed. Supports flat query parameters and cursor pagination. Responses redact secrets and bound large results.', toolInput({
    fields: { type: 'array', minItems: 1, maxItems: 40, items: { type: 'string', minLength: 1 }, description: 'Top-level response fields to return per record.' },
    method: { type: 'string', enum: ['GET'], description: 'Only GET is allowed; omit it for GET.' },
    path: toolString('Site-relative path beginning with /, such as /agents, /agents/:agentId, /agents/:parentId/sub-agents/:childId or /agent-actions/:actionId. Pass query parameters through query.'),
    query: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] }, description: 'Optional flat scalar query parameters, such as limit.' },
    cursor: toolString('Pagination cursor from a previous page; sent as the cursor query parameter.'),
  }, ['path'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/get-agent-model.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input();
exactKeys(raw, ['publicModel']);
const publicModel = requiredString(raw.publicModel, 'publicModel', 1000);
const slash = publicModel.indexOf('/');
if (slash < 1 || slash === publicModel.length - 1) throw new Error('Expected provider/model.');
const name = publicModel.slice(0, slash);
const model = publicModel.slice(slash + 1);
const providers = await call('/gateway/providers');
const provider = providers.find((item) => item.name === name);
const data = provider?.models.includes(model) ? { found: true, providerId: provider.id, model } : { found: false, publicModel };
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/create-agent.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print } from './lib.mjs';
const raw = input(); exactKeys(raw, ['parentAgentId', 'name', 'responsibility', 'systemPrompt', 'runtime', 'providerId', 'model', 'collaboration', 'skillIds', 'mcpServerIds']);
const data = await call('/agents', { method: 'POST', body: { providerId: null, model: '', skillIds: [], mcpServerIds: [], ...raw } });
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/update-agent.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['parentAgentId', 'agentId', 'runtime', 'providerId', 'model', 'name', 'responsibility', 'systemPrompt', 'collaboration', 'skillIds', 'mcpServerIds']);
const { agentId, parentAgentId, ...body } = raw;
const path = parentAgentId ? '/agents/' + encodeURIComponent(requiredString(parentAgentId, 'parentAgentId', 240)) + '/sub-agents/' + encodeURIComponent(requiredString(agentId, 'agentId', 240)) : '/agents/' + encodeURIComponent(requiredString(agentId, 'agentId', 240));
const updated = await call(path, { method: 'PATCH', body });
const modelSettings = 'model' in body || 'providerId' in body
  ? { model: updated.model, providerId: updated.providerId }
  : {};
print({ worklite: { type: 'snapshot' }, data: { agentId, saved: true, savedFields: Object.keys(body), ...modelSettings, ...('runtime' in body ? { runtime: updated.runtime } : {}) } });
`],
    ['scripts/delete-agent.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['parentAgentId', 'agentId']);
const path = raw.parentAgentId ? '/agents/' + encodeURIComponent(requiredString(raw.parentAgentId, 'parentAgentId', 240)) + '/sub-agents/' + encodeURIComponent(requiredString(raw.agentId, 'agentId', 240)) : '/agents/' + encodeURIComponent(requiredString(raw.agentId, 'agentId', 240));
await call(path, { method: 'DELETE' });
print({ worklite: { type: 'snapshot' }, data: { deleted: true } });
`],
    ['scripts/query-agents.mjs', readOnlyQueryScript('query_agents', ['/agents', '/agent-actions'], [
      { pattern: '^/agents/.+/(executions|history)(/|$)', reason: 'Execution records and run history are read by investigate_chat; use read_background_progress for task status.' },
    ])],
    ['scripts/cancel-agent-execution.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input();
exactKeys(raw, ['agentId', 'executionId']);
const agentId = requiredString(raw.agentId, 'agentId', 240);
const executionId = requiredString(raw.executionId, 'executionId', 240);
const path = '/agents/' + encodeURIComponent(agentId) + '/executions/' + encodeURIComponent(executionId) + '/cancel';
const data = await call(path, { method: 'POST', body: {} });
print({ worklite: { type: 'snapshot' }, data });
`]
  ],
};
