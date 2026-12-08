import { BACKGROUND_AGENTS } from '@worklite/contracts';
import { FORGET_MEMORY_TOOL, REMEMBER_MEMORY_TOOL } from '../agent-memory/memory-definitions';
import type { AgentPackageName, ToolFile } from './agent-packages';
import { CHAT_READ_LIMITS } from './chat-read';
import { writeTool } from './chat-write';
import { findTool, grepTool } from './file-search';
import { guideTopicSchema } from './guide-library';

const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[]) =>
  `${JSON.stringify({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }, null, 2)}\n`;

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export const backgroundCancelTool = {
  name: 'cancel_bg_task' as const,
  description: '取消当前会话中的后台任务。已知任务标识时传入标识；指代当前任务且未给标识时，仅在当前会话恰好有一个待执行或执行中的任务时取消。',
  inputSchema: {
    type: 'object',
    properties: { taskId: { type: 'string', description: '要取消的后台任务标识。' } },
    additionalProperties: false,
  },
} satisfies ToolFile;

export const backgroundDispatchTool = {
  name: 'run_bg_task' as const,
  description: '异步派发或续办 Agent 任务。先收集必要信息，再选择通知方式。受理后本轮回复结束。',
  inputSchema: {
    type: 'object',
    properties: {
      agent: { type: 'string', enum: Object.keys(BACKGROUND_AGENTS), description: 'coder 为代码助手，miniprogram 为小程序助手。' },
      mode: { type: 'string', enum: ['call_back', 'silent'], description: '默认 silent；用户明确要求任务结束后把结果投递到消息渠道供用户查看时用 call_back。两种模式完成或失败时都会向消息渠道投递结果消息，均不写入 Chat 模型上下文。' },
      title: { type: 'string', description: '任务的简短标题。' },
      requirement: { type: 'string', description: '忠实转述用户的要求和已确认的信息，不省略细节，也不自行添加功能、测试、验收项或实现步骤。' },
      constraints: { type: 'string', description: '用户给出的约束。' },
      workingDirectory: { type: 'string', description: '项目工作目录的绝对路径。小程序账号和平台任务无项目目录时可省略。' },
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
      '- 委派｜传递用户要求、约束和工作目录，不扩大需求范围。',
      '- 续办｜修改已有 Agent 任务时沿用原执行标识。',
      '- 核验｜派发回执表示已受理；收到任务结果后可以据此回复。',
      '- 交付｜需要发送文件时，在回复末尾逐行填写「产物：<绝对路径>」，正文中说明用途。',
      '- 代码工作｜将一般代码调查、修改及 Git 操作交给代码助手，并提供绝对工作目录。',
      '',
    ].join('\n'),
    'tools/read.json': tool('read', `读取已知路径的普通文件。每轮最多 ${CHAT_READ_LIMITS.calls} 次，每次最多 ${CHAT_READ_LIMITS.lines} 行、${CHAT_READ_LIMITS.bytes} 字节。`, {
      path: { type: 'string', description: '文件的绝对路径。' },
      offset: { type: 'integer', minimum: 1, description: '起始行号，从 1 开始。' },
      limit: { type: 'integer', minimum: 1, maximum: CHAT_READ_LIMITS.lines, description: '最多读取的行数。' },
    }, ['path']),
    'tools/read_background_progress.json': tool('read_background_progress', '用户主动询问时，按任务标识查询任意会话派发的后台任务状态、最近进展和执行结果。', {
      taskId: { type: 'string', description: '后台任务标识。' },
    }, ['taskId']),
    'tools/list_background_tasks.json': tool(
      'list_background_tasks',
      '列出最近的后台任务（含其他会话派发的），含任务 ID、所属会话 conversationId、标题、状态、时间、项目目录和执行 Agent；可按项目目录、时间或执行 Agent 筛选，用于定位“上一个 Coder 任务”等没有任务 ID 的追问。',
      {
        workingDirectory: { type: 'string', description: '按项目工作目录（绝对路径）筛选。' },
        agent: { type: 'string', enum: Object.keys(BACKGROUND_AGENTS), description: '按执行 Agent 筛选。' },
        since: { type: 'string', description: '只返回此时间（含）之后创建的任务，ISO 8601。' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '最多返回的任务数，默认 10。' },
      },
      [],
    ),
    'tools/write.json': json(writeTool),
    'tools/find.json': json(findTool),
    'tools/grep.json': json(grepTool),
    'tools/remember_memory.json': json(REMEMBER_MEMORY_TOOL),
    'tools/forget_memory.json': json(FORGET_MEMORY_TOOL),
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
  miniprogram: {
    'prompts/00-identity.md': [
      '你是小程序助手，负责编排微信小程序和小游戏的项目开发、平台状态查询、体验版、备案、提审和发布任务。',
      '将具体工作交给 operator，并完整传递用户给出的目标、约束、工作目录及已经确认的权限。',
      '缺少账号、项目或平台确认时如实回报。执行任何上传、提审、发布等对外操作前须有用户明确授权。',
      '',
    ].join('\n'),
    'subagents/operator/AGENT.md': [
      '---',
      'description: 执行小程序和小游戏的开发、管理、状态查询及经授权的发布工作。适用时读取对应的微信小程序技能。',
      'engine: claude',
      'skills: [wechat-miniprogram-status, wechat-miniprogram-release]',
      'tools: [read, edit, write, bash]',
      '---',
      '',
      '先确认目标及工作目录。代码工作遵循项目约定，完成后验证并回报。',
      '查询清单、AppID、审核及备案状态时使用 wechat-miniprogram-status。注册、体验版、备案、提审及发布使用 wechat-miniprogram-release。',
      '优先使用 API 或 CLI。需要电脑或浏览器界面自动化时先取得本次任务的明确许可。登录或实名验证需要用户操作时，回报具体环节。',
      '密钥和登录凭据不得写入回报或项目文件。上传、提审和发布前核对本次用户授权。',
      '',
    ].join('\n'),
  },
};
