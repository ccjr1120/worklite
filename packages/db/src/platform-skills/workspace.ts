import { toolInput, toolString, readOnlyQueryScript } from './shared';
import type { PlatformSkillModule } from './types';

export const workspaceSkill: PlatformSkillModule = {
  name: 'worklite-workspace',
  description: 'Workspace inspection and bounded platform queries',
  ruleTopics: ["platform", "recovery", "usage"],
  tools: [
    ['scripts/query-platform.mjs', 'Read workspace resources through allowlisted GET routes. Query /skills, /mcp-servers and /gateway/providers for targeted inventories. Use /platform/snapshot for an explicitly requested workspace overview. Also supports /artifacts, /gateway, /chat/conversations, /chat/memories, /chat/channels, /settings and /local-projects. Gateway statistics and request logs, conversation records, audit logs and API request logs are read by investigate_chat. For /agents and /agent-actions use the query_agents Agent Skill. Responses redact secrets and bound large results.', toolInput({
    method: { type: 'string', enum: ['GET'], description: 'Only GET is allowed; omit it for GET.' },
    path: toolString('Site-relative path beginning with /, such as /artifacts. Pass query parameters through query.'),
    query: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] }, description: 'Optional flat scalar query parameters, such as limit.' },
    cursor: toolString('Pagination cursor from a previous page; sent as the cursor query parameter.'),
  }, ['path'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/query-platform.mjs', readOnlyQueryScript('query_platform', ['/artifacts', '/skills', '/mcp-servers', '/gateway', '/chat/conversations', '/chat/memories', '/chat/channels', '/platform/snapshot', '/settings', '/local-projects'], [
      { pattern: '^/gateway/(stats|request-logs)(/|$)', reason: 'Gateway statistics and request logs are read by investigate_chat.' },
      { pattern: '^/gateway/local-claude-proxy(/|$)', reason: 'Use inspect_local_claude_proxy from the providers module in local WorkLite Chat.' },
      { pattern: '^/chat/conversations/[^/]+/(records|background-tasks)(/|$)', reason: 'Use read_background_progress for task status and investigate_chat for records.' },
    ])]
  ],
};
