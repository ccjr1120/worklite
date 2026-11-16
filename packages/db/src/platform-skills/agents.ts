import { toolInput, toolString, readOnlyQueryScript } from './shared';
import type { PlatformSkillModule } from './types';

export const agentsSkill: PlatformSkillModule = {
  name: 'worklite-agents',
  description: 'Agent lifecycle, configuration, execution and authorization',
  ruleTopics: ["agents"],
  tools: [
    ['scripts/create-agent.mjs', 'Create a persistent Agent requested by the user. Choose native, Codex or Claude Code execution; configure a saved provider/model or collaboration.publicModels for native execution. Collaboration is optional for a standalone Agent. Native Agents support collaboration.privateTools, persisted as tools/*.yaml in their own ~/.worklite/agents package, never in the shared Skills catalog. Agent prompts and metadata persist in AGENT.md; child Agents persist in subagents/.', toolInput({ parentAgentId: toolString('Optional parent Agent id; the sub-Agent is created and assigned atomically.'), runtime: { type: 'object' }, providerId: { type: ['string', 'null'], description: 'Saved provider id from inspect_workspace; null clears the provider.' }, model: toolString('Model configured on the selected provider.'), name: toolString(), responsibility: toolString(), systemPrompt: toolString(), collaboration: { type: 'object' }, skillIds: { type: 'array', items: { type: 'string' } }, mcpServerIds: { type: 'array', items: { type: 'string' } } }, ['name', 'responsibility', 'systemPrompt'])],
    ['scripts/update-agent.mjs', 'Update Agent metadata, model or execution settings after reading current configuration. Private children require parentAgentId. Omitted fields are preserved. To add or change private Skills or Tools, use run_host_command to write the owning Agent package files directly; do not install new abilities through this API.', toolInput({ parentAgentId: toolString('Owning Agent id when updating a private sub-Agent.'), agentId: toolString(), runtime: { type: 'object' }, providerId: { type: ['string', 'null'], description: 'Saved provider id from inspect_workspace; null clears the provider.' }, model: toolString('Model configured on the selected provider.'), name: toolString(), responsibility: toolString(), systemPrompt: toolString(), collaboration: { type: ['object', 'null'] }, skillIds: { type: 'array', items: { type: 'string' } }, mcpServerIds: { type: 'array', items: { type: 'string' } } }, ['agentId'])],
    ['scripts/cancel-agent-execution.mjs', 'Stop an entire user Agent execution when explicitly requested. Supply the exact owning agentId and aex_ executionId from its launch receipt or saved records. Existing evidence is retained and interrupted work is not automatically replayed. To pause, resume or cancel a child, tell its owning Agent using run_agent mode=message with the original executionId; that Agent controls its own children.', toolInput({ agentId: toolString('Owning Agent id.'), executionId: toolString('Exact aex_ execution id.') }, ['agentId', 'executionId'])],
    ['scripts/delete-agent.mjs', 'Delete an Agent definition when explicitly requested. For a private child provide parentAgentId; all owned descendants are deleted in the same operation. Active executions must be cancelled first. Execution history is retained.', toolInput({ parentAgentId: toolString('Owning Agent id for a private sub-Agent.'), agentId: toolString() }, ['agentId'])],
    ['scripts/query-agents.mjs', 'Read Agent configuration, owner-scoped sub-Agents, history, execution detail and authorization state through GET /agents or /agent-actions. Use inspect_agents to select top-level Agents and inspect_agent_run for token usage. Supports flat query parameters and cursor pagination; event streams are excluded. Responses redact secrets and bound large results.', toolInput({
    method: { type: 'string', enum: ['GET'], description: 'Only GET is allowed; omit it for GET.' },
    path: toolString('Site-relative path beginning with /, such as /agents/:agentId, /agents/:parentId/sub-agents/:childId, /agents/:agentId/history/:runId, /agents/:agentId/executions/:executionId or /agent-actions/:actionId. Pass query parameters through query.'),
    query: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] }, description: 'Optional flat scalar query parameters, such as limit.' },
    cursor: toolString('Pagination cursor from a previous page; sent as the cursor query parameter.'),
  }, ['path'])],
    ['scripts/inspect-agent-run.mjs', 'Read token usage by recorded air_ runId or owning aex_ executionId; no agentId is needed. Includes its invocation tree, saved runtime token usage (input includes cache), and separate overlapping Gateway-only summary/groups split by invocation and executor. Historical missing attribution is unknown, not zero; never add Gateway totals to runtime usage.', toolInput({ runId: toolString() }, ['runId'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/refresh-agent-action.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['actionId']);
const data = await call('/agent-actions/' + encodeURIComponent(requiredString(raw.actionId, 'actionId', 240)) + '/refresh', { method: 'POST', body: {} });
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
const data = await call(path, { method: 'PATCH', body });
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/delete-agent.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['parentAgentId', 'agentId']);
const path = raw.parentAgentId ? '/agents/' + encodeURIComponent(requiredString(raw.parentAgentId, 'parentAgentId', 240)) + '/sub-agents/' + encodeURIComponent(requiredString(raw.agentId, 'agentId', 240)) : '/agents/' + encodeURIComponent(requiredString(raw.agentId, 'agentId', 240));
await call(path, { method: 'DELETE' });
print({ worklite: { type: 'snapshot' }, data: { deleted: true } });
`],
    ['scripts/query-agents.mjs', readOnlyQueryScript('query_agents', ['/agents', '/agent-actions'])],
    ['scripts/inspect-agent-run.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, stringValue } from './lib.mjs';
const raw = input(); exactKeys(raw, ['runId']);
const runId = stringValue(raw.runId, 'runId');
if (!runId) throw new Error('runId is required.');
const data = await call('/agents/run-usage/' + encodeURIComponent(runId));
const usage = (run) => ({ runId: run.id, executionId: run.executionId, agentId: run.agentId, agentName: run.agentName, parentRunId: run.parentRunId, status: run.status, runtime: run.runtime, usage: run.usage, commandExecutionId: run.commandExecutionId });
print({ worklite: { type: 'snapshot' }, data: { run: usage(data.run), invocations: data.invocations.map(usage), gatewayUsage: data.gatewayUsage } });
`],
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
