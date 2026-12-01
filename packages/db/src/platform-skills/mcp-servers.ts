import { toolInput, toolString } from './shared';
import type { PlatformSkillModule } from './types';

export const mcpServersSkill: PlatformSkillModule = {
  name: 'worklite-mcp-servers',
  description: 'Shared MCP server configuration',
  ruleTopics: [],
  tools: [
    ['scripts/create-mcp-server.mjs', 'Create a remote MCP server. The server connects and discovers its tools automatically on creation and when first referenced; without an explicit tool selection every discovered tool is allowed. The returned resource carries the connection state, a persisted failure reason when connection fails, and the discovered tool names.', toolInput({
    name: toolString(),
    endpoint: toolString('Remote MCP endpoint URL.'),
  }, ['name', 'endpoint'])],
    ['scripts/delete-mcp-server.mjs', 'Permanently delete a workspace MCP server. Set confirm to true. Deletion is reference-protected: a referenced server is rejected with every concrete location (Workflow drafts and published versions with node ids, Coder roles and captured versions, active Chat turns, legacy Agent assignments). force defaults to false; with force: true the same call removes the reference from every Workflow draft and every active Coder role in one transaction before deleting. Immutable published WorkflowVersions and capturedVersions keep their historical ids; re-running one then reports the server as unavailable. References from an active Chat turn or a legacy Agent assignment always block deletion, even with force.', toolInput({
    mcpServerId: toolString('MCP server id from query_platform /mcp-servers.'),
    confirm: { type: 'boolean', description: 'Set true to confirm permanent deletion.' },
    force: { type: 'boolean', description: 'Defaults to false. With true, references in Workflow drafts and active Coder roles are removed in place as part of the deletion.' },
  }, ['mcpServerId', 'confirm'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/create-mcp-server.mjs', `#!/usr/bin/env node
import { boundedString, call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input();
exactKeys(raw, ['name', 'endpoint']);
const body = { name: requiredString(raw.name, 'name', 120), endpoint: boundedString(raw.endpoint, 'endpoint', 2048) };
const resource = await call('/mcp-servers', { method: 'POST', body });
print({ worklite: { type: 'resource', resourceType: 'mcp-server', id: resource.id, route: '/mcp-servers/' + encodeURIComponent(resource.id) }, data: resource });
`],
    ['scripts/delete-mcp-server.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input();
exactKeys(raw, ['mcpServerId', 'confirm', 'force']);
const mcpServerId = requiredString(raw.mcpServerId, 'mcpServerId', 240);
if (raw.confirm !== true) throw new Error('confirm must be true after the user explicitly confirms permanent MCP server deletion.');
if (raw.force !== undefined && typeof raw.force !== 'boolean') throw new Error('force must be a boolean when provided.');
const force = raw.force === true;
const data = await call('/mcp-servers/' + encodeURIComponent(mcpServerId) + (force ? '?force=true' : ''), { method: 'DELETE' });
print({ worklite: { type: 'snapshot' }, data: data ?? { deleted: mcpServerId, force } });
`]
  ],
};
