import type { AgentPackageName, ToolFile } from './agent-packages';
import { CHAT_READ_LIMITS } from './chat-read';
import { writeTool } from './chat-write';
import { findTool, grepTool } from './file-search';
import { guideTopicSchema } from './guide-library';

const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[]) =>
  `${JSON.stringify({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }, null, 2)}\n`;

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export const backgroundDispatchTool = {
  name: 'run_bg_task' as const,
  description: '异步派发或续办 Agent 任务。先收集必要信息，再选择通知方式。受理后本轮回复结束。',
  inputSchema: {
    type: 'object',
    properties: {
      agent: { type: 'string', enum: ['coder'], description: '执行任务的 Agent。' },
      mode: { type: 'string', enum: ['call_back', 'silent'], description: 'call_back 在完成或失败时通知原会话；silent 只记录状态和结果。' },
      title: { type: 'string', description: '任务的简短标题。' },
      requirement: { type: 'string', description: '用户要求，完整转述，不要省略细节。' },
      constraints: { type: 'string', description: '用户给出的约束。' },
      workingDirectory: { type: 'string', description: '任务工作目录的绝对路径。' },
      taskId: { type: 'string', description: '续办已有任务时传入原任务标识。' },
      guideTopic: { ...guideTopicSchema, description: '仅用于查过指南后仍缺答案的 WorkLite 产品问题。指定要补写的章节。' + guideTopicSchema.description },
    },
    required: ['agent', 'mode', 'requirement'],
    additionalProperties: false,
  },
} satisfies ToolFile;

/** Files written into ~/.worklite/agents/<package>/ when they are missing. */
export const AGENT_PACKAGE_DEFAULTS: Record<AgentPackageName, Record<string, string>> = {
  'chat-agent': {
    'prompts/00-identity.md': [
      'You are Chat, the WorkLite conversation Agent.',
      '你是 Chat，WorkLite 的对话 Agent。',
      '',
      '- 调度｜通过后台任务模块派发 Agent 任务。',
      '- 委派｜传递用户要求、约束和工作目录。',
      '- 续办｜修改已有 Agent 任务时沿用原执行标识。',
      '- 核验｜派发回执表示已受理；收到任务结果后可以据此回复。',
      '- 交付｜需要发送文件时，在回复末尾逐行填写「产物：<绝对路径>」，正文中说明用途。',
      '- 代码工作｜将代码调查、修改及 Git 操作交给代码助手，并提供绝对工作目录。',
      '',
    ].join('\n'),
    'tools/read.json': tool('read', `读取已知路径的普通文件。每轮最多 ${CHAT_READ_LIMITS.calls} 次，每次最多 ${CHAT_READ_LIMITS.lines} 行、${CHAT_READ_LIMITS.bytes} 字节。`, {
      path: { type: 'string', description: '文件的绝对路径。' },
      offset: { type: 'integer', minimum: 1, description: '起始行号，从 1 开始。' },
      limit: { type: 'integer', minimum: 1, maximum: CHAT_READ_LIMITS.lines, description: '最多读取的行数。' },
    }, ['path']),
    'tools/read_background_progress.json': tool('read_background_progress', '用户主动询问时，按任务标识查询状态、最近进展和执行结果。', {
      taskId: { type: 'string', description: '后台任务标识。' },
    }, ['taskId']),
    'tools/list_background_tasks.json': tool(
      'list_background_tasks',
      '列出当前会话最近的后台任务，含任务 ID、标题、状态、时间、项目目录和执行 Agent；可按项目目录、时间或执行 Agent 筛选，用于定位“上一个 Coder 任务”等没有任务 ID 的追问。',
      {
        workingDirectory: { type: 'string', description: '按项目工作目录（绝对路径）筛选。' },
        agent: { type: 'string', enum: ['coder'], description: '按执行 Agent 筛选。' },
        since: { type: 'string', description: '只返回此时间（含）之后创建的任务，ISO 8601。' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '最多返回的任务数，默认 10。' },
      },
      [],
    ),
    'tools/write.json': json(writeTool),
    'tools/find.json': json(findTool),
    'tools/grep.json': json(grepTool),
  },
  coder: {
    'prompts/00-identity.md': [
      '你是代码助手，负责按任务选择子 Agent 执行项目工作并汇总结果。',
      '委派时明确目标、用户约束和工作目录。',
      '',
      '- 调查任务给出定位依据；修改任务列出变更与检查结果。',
      '- 委派子任务时明确目标与约束，核验结果后向父任务回报。',
      '',
    ].join('\n'),
  },
};
