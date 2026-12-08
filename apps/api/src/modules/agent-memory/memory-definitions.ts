import type { ToolDefinition } from '@worklite/agent-runtime';

/** The two tool definitions every Agent package can expose for its own memory. */
export const REMEMBER_MEMORY_TOOL: ToolDefinition = {
  name: 'remember_memory',
  description: [
    '把值得长期保留的信息写入当前 Agent 的独立记忆。',
    '仅在获得可复用的偏好、项目路径、常用命令、账号或结论时调用；一次性信息和临时任务细节不要写入。',
    'key 是稳定的短标识，用于去重和更新，同一事实重复写入会更新原条目。',
    '小程序等平台的查询结果需要缓存时，source 填写数据来源，staleAfterHours 填写可接受的最长缓存时效。',
  ].join(''),
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', maxLength: 120, description: '稳定短标识，用于去重和更新，例如 preferred-language 或 project:/path。' },
      value: { type: 'string', maxLength: 4000, description: '需要长期保留的内容。' },
      confidence: { type: 'string', enum: ['confirmed', 'tentative'], description: 'confirmed 表示已确认；tentative 表示推断或待核实。默认 confirmed。' },
      source: { type: 'string', description: '信息来源，例如“小程序平台”。平台查询缓存应填写。' },
      staleAfterHours: { type: 'number', exclusiveMinimum: 0, description: '缓存有效期（小时）。超过后注入时标注已过期。' },
    },
    required: ['key', 'value'],
    additionalProperties: false,
  },
};

export const FORGET_MEMORY_TOOL: ToolDefinition = {
  name: 'forget_memory',
  description: '按 key 删除当前 Agent 记忆中的条目。用户明确要求忘掉某条信息，或该信息已确认不再适用时调用。',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', maxLength: 120, description: '要删除的记忆 key。' },
    },
    required: ['key'],
    additionalProperties: false,
  },
};
