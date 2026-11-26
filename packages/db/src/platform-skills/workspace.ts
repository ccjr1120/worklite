import { toolInput, toolString, readOnlyQueryScript } from './shared';
import type { PlatformSkillModule } from './types';

export const workspaceSkill: PlatformSkillModule = {
  name: 'worklite-workspace',
  description: 'Workspace inspection and bounded platform queries',
  ruleTopics: ["platform", "recovery", "usage"],
  tools: [
    ['scripts/inspect-workspace.mjs', 'Read the workspace snapshot: configured Providers and models, Skills, MCP servers, Workflows, Coders, runtime profiles, the WorkLite project root and capability metadata, including capabilities.workflow.supportedNodeTypes. Call it before answering about configured resources or Workflow capabilities.', toolInput()],
    ['scripts/query-platform.mjs', 'Read non-Agent platform facts through an allowed site-relative GET. Supports /artifacts, /skills, /mcp-servers, /portkey-gateway (Gateway status and Providers), /chat/conversations, /chat/memories, /chat/channels, /platform/snapshot, /settings and /local-projects. Gateway statistics and request logs, conversation records, audit logs and API request logs are read by investigate_chat. For /agents and /agent-actions use the query_agents Agent Skill. Responses redact secrets and bound large results.', toolInput({
    method: { type: 'string', enum: ['GET'], description: 'Only GET is allowed; omit it for GET.' },
    path: toolString('Site-relative path beginning with /, such as /artifacts. Pass query parameters through query.'),
    query: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] }, description: 'Optional flat scalar query parameters, such as limit.' },
    cursor: toolString('Pagination cursor from a previous page; sent as the cursor query parameter.'),
  }, ['path'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/inspect-workspace.mjs', `#!/usr/bin/env node
import { call, noInput, print } from './lib.mjs';
noInput();
// Snapshot includes credential-safe channel setup capabilities.
const data = await call('/platform/snapshot');
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/query-platform.mjs', readOnlyQueryScript('query_platform', ['/artifacts', '/skills', '/mcp-servers', '/portkey-gateway', '/chat/conversations', '/chat/memories', '/chat/channels', '/platform/snapshot', '/settings', '/local-projects'], [
      { pattern: '^/portkey-gateway/(stats|request-logs)(/|$)', reason: 'Gateway statistics and request logs are read by investigate_chat.' },
      { pattern: '^/chat/conversations/[^/]+/(records|background-tasks)(/|$)', reason: 'Use read_background_progress for task status and investigate_chat for records.' },
    ])]
  ],
};
