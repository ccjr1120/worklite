import { toolInput, toolString, ABSOLUTE_INSTANT, GATEWAY_STATS_GROUP_BYS, GATEWAY_ATTRIBUTION_TOOL_FILTERS } from './shared';
import type { PlatformSkillModule } from './types';

export const diagnosticsSkill: PlatformSkillModule = {
  name: 'worklite-diagnostics',
  description: 'Gateway usage, logs and failure diagnostics',
  ruleTopics: ["recovery","usage"],
  tools: [
    ['scripts/inspect-gateway-stats.mjs', 'Read Gateway request statistics for an absolute time range (GATEWAY_STATS_RETENTION_DAYS, default 90 days; 0 retains indefinitely). Use agentRunId for exact invocations, agentExecutionId for an execution tree, and groupBy agent_run to separate model loops and executors. Only Gateway traffic is counted; direct-provider traffic is runtime-only. Historical missing attribution cannot be recovered by time overlap.', toolInput({
    from: toolString(ABSOLUTE_INSTANT),
    to: toolString(ABSOLUTE_INSTANT),
    groupBy: { type: 'string', enum: [...GATEWAY_STATS_GROUP_BYS], description: 'Group by surface (default), conversation, executor, coder, workflow, team_run, node_run or agent_run. agent_run carries agentRunId, agentExecutionId and executor; a null executor means the Agent model/capability loop.' },
    ...GATEWAY_ATTRIBUTION_TOOL_FILTERS,
  }, ['from', 'to'])],
    ['scripts/inspect-gateway-request-logs.mjs', 'List captured Gateway request logs for an absolute time range. Request details expire after GATEWAY_REQUEST_LOG_RETENTION_HOURS (default 12 hours), so the result reports retainedFrom and retentionHours; read them before concluding that no failure occurred. Each item carries its attribution surface and identifiers. Keep the same range and filters when following nextCursor. For usage beyond the retention window use inspect_gateway_stats instead.', toolInput({
    from: toolString(ABSOLUTE_INSTANT),
    to: toolString(ABSOLUTE_INSTANT),
    provider: toolString('Provider name.'),
    model: toolString('Public model id.'),
    statusClass: { type: 'string', enum: ['success', 'client_error', 'server_error'] },
    ...GATEWAY_ATTRIBUTION_TOOL_FILTERS,
    limit: { type: 'integer', minimum: 1 },
    cursor: toolString('nextCursor from the previous page.'),
  }, ['from', 'to'])],
    ['scripts/inspect-gateway-request-log.mjs', 'Read one captured Gateway request with its complete request and response, streaming events, or the reason it is unavailable.', toolInput({
    requestLogId: toolString(),
  }, ['requestLogId'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/inspect-gateway-stats.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, stringValue } from './lib.mjs';
const ATTRIBUTION = ['surface', 'conversationId', 'agentRunId', 'agentExecutionId', 'projectTaskId', 'executor', 'coderId', 'teamRunId', 'workflowId', 'workflowRunId', 'nodeRunId'];
const raw = input(); exactKeys(raw, ['from', 'to', 'groupBy', ...ATTRIBUTION]);
const query = new URLSearchParams();
for (const key of ['from', 'to']) {
  const value = stringValue(raw[key], key);
  if (!value) throw new Error(key + ' must be an absolute ISO-8601 instant.');
  query.set(key, value);
}
for (const key of ['groupBy', ...ATTRIBUTION]) {
  if (raw[key] !== undefined) query.set(key, stringValue(raw[key], key));
}
const data = await call('/portkey-gateway/stats?' + query.toString());
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/inspect-gateway-request-logs.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, stringValue } from './lib.mjs';
const ATTRIBUTION = ['surface', 'conversationId', 'agentRunId', 'agentExecutionId', 'projectTaskId', 'executor', 'coderId', 'teamRunId', 'workflowId', 'workflowRunId', 'nodeRunId'];
const raw = input(); exactKeys(raw, ['from', 'to', 'provider', 'model', 'statusClass', ...ATTRIBUTION, 'limit', 'cursor']);
const query = new URLSearchParams();
for (const key of ['from', 'to']) {
  const value = stringValue(raw[key], key);
  if (!value) throw new Error(key + ' must be an absolute ISO-8601 instant.');
  query.set(key, value);
}
for (const key of ['provider', 'model', 'statusClass', ...ATTRIBUTION, 'cursor']) {
  if (raw[key] !== undefined) query.set(key, stringValue(raw[key], key));
}
if (raw.limit !== undefined) query.set('limit', String(raw.limit));
const data = await call('/portkey-gateway/request-logs?' + query.toString());
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/inspect-gateway-request-log.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, stringValue } from './lib.mjs';
const raw = input(); exactKeys(raw, ['requestLogId']);
const id = stringValue(raw.requestLogId, 'requestLogId');
if (!id) throw new Error('requestLogId is required.');
const data = await call('/portkey-gateway/request-logs/' + encodeURIComponent(id));
print({ worklite: { type: 'snapshot' }, data });
`]
  ],
};
